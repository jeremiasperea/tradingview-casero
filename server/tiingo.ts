// Daily pre-history for `ALPACA:` symbols from Tiingo (https://www.tiingo.com, free Starter
// account: daily end-of-day prices back to the 1960s for active US tickers; personal use only).
//
// Alpaca's IEX feed starts in mid-2020 for most tickers. Once a symbol's Alpaca daily backfill is
// complete (server/history.ts), this module asks Tiingo ONCE for the ticker's whole daily history
// and stores the days strictly before Alpaca's first daily bar in the same SQLite cache, so daily,
// weekly and monthly charts reach back decades. 1-minute bars are not touched.
//
//   - Adjustment: the charts show Alpaca's `adjustment=split`. Tiingo's `adj*` fields also remove
//     dividends, so they are NOT used: prices are Tiingo's raw open/high/low/close divided by the
//     product of every later `splitFactor` (volume multiplied by it). The request runs up to today
//     so the splits after Alpaca's first bar (AAPL's 4:1 of 2020-08-31) are applied too, and the
//     same answer gives the overlap window.
//   - Overlap check: the first 20 Alpaca daily closes are compared with Tiingo's adjusted ones; a
//     median relative difference above 1 % means the adjustments disagree and nothing is stored
//     (state 'mismatch', with the reason).
//   - Limits (Starter: 50 requests/hour, 1,000/day, 500 distinct symbols/month): every request is
//     counted in the database before it is sent and refused when a limit would be exceeded; the
//     ticker is then 'limited' and retried when the window frees up (also after a restart).
//   - The key (`TIINGO_API_KEY` in the git-ignored .env) is read by vite.config.ts and handed to
//     this module only (configureTiingo). It travels only in the `Authorization: Token` header,
//     never in a URL, and is scrubbed from every message. Without it Tiingo is skipped.
import { HOUR_MS, type Bar, type HistoryDb, type Prehistory, type PrehistoryRow, nyMidnightOf } from './history.ts';
import { readCapped, withHostSlot } from './macro.ts';

const BASE = 'https://api.tiingo.com';
const TIMEOUT = 30_000;
/** Rows accepted from one answer (about 64 years of trading days, with margin). */
const MAX_ROWS = 20_000;
/** Alpaca daily bars compared with Tiingo before storing anything. */
const OVERLAP_DAYS = 20;
const MIN_OVERLAP = 5;
const MAX_OVERLAP_DIFF = 0.01;
const RETRY_AFTER_FAILURE = 30 * 60_000;
/** Tiingo may publish a split later than Alpaca: its answer is compared again the next day. */
const RETRY_AFTER_MISMATCH = 24 * HOUR_MS;
/** The daily bars it extends are being downloaded again. */
const RETRY_AFTER_CHANGE = 60_000;
/** How long a request in flight keeps other servers off its ticker (longer than TIMEOUT). */
const CLAIM_MS = 2 * 60_000;

export interface TiingoLimits {
    hour: number;
    day: number;
    month: number;
}
/** Tiingo Starter (free) limits. */
export const TIINGO_LIMITS: TiingoLimits = { hour: 50, day: 1000, month: 500 };

/** One raw daily row: unadjusted prices plus the split factor of that day. */
export interface TiingoRow {
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    splitFactor: number;
}

/** `GET /tiingo/daily/<ticker>/prices` for one validated Tiingo ticker: `{ status, body }`. */
export type FetchDaily = (ticker: string) => Promise<{ status: number; body: unknown }>;

/** Alpaca writes share classes with a dot (BRK.B), Tiingo with a dash (BRK-B). Null when invalid. */
export function tiingoTicker(alpaca: string): string | null {
    const t = alpaca.replace('.', '-');
    return /^[A-Z][A-Z0-9]{0,9}(?:-[A-Z]{1,2})?$/.test(t) ? t : null;
}

/** The fixed request for a ticker's whole daily history; the key only goes in a header. */
export function tiingoRequest(ticker: string, apiKey: string): { url: string; headers: Record<string, string> } {
    return {
        url: `${BASE}/tiingo/daily/${encodeURIComponent(ticker)}/prices?startDate=1900-01-01&resampleFreq=daily`,
        headers: { Authorization: `Token ${apiKey}`, Accept: 'application/json' },
    };
}

const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** Valid rows of a Tiingo daily answer, oldest first, one per date. */
export function parseTiingoDaily(body: unknown): TiingoRow[] {
    const byDate = new Map<string, TiingoRow>();
    for (const r of Array.isArray(body) ? (body as Array<Record<string, unknown>>).slice(0, MAX_ROWS) : []) {
        const date = typeof r?.date === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(r.date)?.[1] : undefined;
        const [open, high, low, close] = [positive(r?.open), positive(r?.high), positive(r?.low), positive(r?.close)];
        if (!date || open === null || high === null || low === null || close === null) continue;
        const volume = typeof r.volume === 'number' && Number.isFinite(r.volume) && r.volume >= 0 ? r.volume : 0;
        byDate.set(date, { date, open, high: Math.max(high, open, close), low: Math.min(low, open, close), close, volume, splitFactor: positive(r.splitFactor) ?? 1 });
    }
    return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Split-only adjusted daily bars (00:00 New York, like Alpaca's): each day's prices divided by
 * the product of the split factors of every LATER day, its volume multiplied by it. Dividends
 * are ignored, as in Alpaca's `adjustment=split`.
 */
export function splitAdjust(rows: readonly TiingoRow[]): Bar[] {
    const out: Bar[] = new Array(rows.length);
    let factor = 1;
    for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        const [y, m, d] = r.date.split('-').map(Number) as [number, number, number];
        out[i] = [nyMidnightOf(y, m, d), r.open / factor, r.high / factor, r.low / factor, r.close / factor, r.volume * factor];
        factor *= r.splitFactor;
    }
    return out;
}

/** Median relative close difference of `ours` against `reference` on their common days. */
export function overlapDiff(reference: readonly Bar[], ours: readonly Bar[]): { diff: number; days: number } {
    const byTime = new Map(ours.map((b) => [b[0], b[4]]));
    const diffs: number[] = [];
    for (const b of reference) {
        const c = byTime.get(b[0]);
        if (c !== undefined) diffs.push(Math.abs(c - b[4]) / b[4]);
    }
    if (!diffs.length) return { diff: NaN, days: 0 };
    diffs.sort((a, b) => a - b);
    const mid = diffs.length >> 1;
    return { diff: diffs.length % 2 ? diffs[mid]! : (diffs[mid - 1]! + diffs[mid]!) / 2, days: diffs.length };
}

export interface TiingoOptions {
    apiKey: string;
    /** The upstream call (tests pass a fake); defaults to the real HTTPS request. */
    fetchDaily?: FetchDaily;
    now?: () => number;
    limits?: TiingoLimits;
}

const pct = (x: number): string => `${(x * 100).toFixed(2)} %`;
const nextMonth = (now: number): number => {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

export class TiingoFiller implements Prehistory {
    private readonly apiKey: string;
    private readonly fetchDaily: FetchDaily;
    private readonly now: () => number;
    private readonly limits: TiingoLimits;

    constructor(opts: TiingoOptions) {
        this.apiKey = opts.apiKey.trim();
        this.now = opts.now ?? Date.now;
        this.limits = opts.limits ?? TIINGO_LIMITS;
        this.fetchDaily = opts.fetchDaily ?? this.request;
    }

    get configured(): boolean {
        return !!this.apiKey;
    }

    /** Never let the key reach a message, whatever an upstream error contains. */
    scrub(text: string): string {
        return (this.apiKey ? text.split(this.apiKey).join('***') : text).slice(0, 200);
    }

    private readonly request: FetchDaily = async (ticker) => {
        const { url, headers } = tiingoRequest(ticker, this.apiKey);
        return withHostSlot(url, async () => {
            const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) });
            const text = await readCapped(res, url);
            let body: unknown = null;
            try {
                body = text ? JSON.parse(text) : null;
            } catch {
                body = null;
            }
            return { status: res.status, body };
        });
    };

    private warn(message: string): void {
        console.warn(`[tiingo] ${this.scrub(message)}`);
    }

    /** When the next request fits every limit, or null when one may go now. */
    private deferral(db: HistoryDb, ticker: string, now: number): { until: number; why: string } | null {
        const u = db.tiingoUsage(ticker, now);
        const l = this.limits;
        if (u.hour >= l.hour) return { until: (u.hourOldest ?? now) + HOUR_MS + 1000, why: `Tiingo free limit reached: ${l.hour} requests per hour` };
        if (u.day >= l.day) return { until: (u.dayOldest ?? now) + 24 * HOUR_MS + 1000, why: `Tiingo free limit reached: ${l.day} requests per day` };
        if (!u.known && u.monthSymbols >= l.month) return { until: nextMonth(now), why: `Tiingo free limit reached: ${l.month} symbols per month` };
        return null;
    }

    async fill(db: HistoryDb, ticker: string, sym: number, current: () => boolean): Promise<number | null> {
        if (!this.configured) return null;
        const row = (state: PrehistoryRow['state'], extra: Partial<PrehistoryRow> = {}): PrehistoryRow => ({
            state,
            earliest: null,
            bars: 0,
            overlap: null,
            reason: null,
            retryAt: 0,
            updatedAt: this.now(),
            ...extra,
        });
        const settle = (state: PrehistoryRow['state'], reason: string, retryAt = 0): number | null => {
            db.setPrehistoryState(sym, row(state, { reason: this.scrub(reason), retryAt }));
            return retryAt || null;
        };

        // Checked, counted and marked as in progress in one step, so two servers sharing the
        // database neither pass a limit together nor ask for the same ticker twice.
        const claim = db.exclusive((): { ticker: string; alpacaFirst: number; until: number } | { retryAt: number | null } => {
            const now = this.now();
            const prev = db.prehistoryState(sym);
            if (prev && (prev.state === 'done' || prev.state === 'unavailable')) return { retryAt: null };
            if (prev && prev.retryAt > now) return { retryAt: prev.retryAt };
            // Kept apart from the state: a split invalidation drops the state, not the claim.
            const claimed = db.tiingoClaim(sym);
            if (claimed !== null && claimed > now) return { retryAt: claimed };
            const tt = tiingoTicker(ticker);
            if (!tt) return { retryAt: settle('unavailable', `${ticker} has no Tiingo ticker`) };
            const first = db.stats(sym, '1Day').earliest;
            if (first === null) return { retryAt: settle('unavailable', `no Alpaca daily bars to extend for ${ticker}`) };
            const wait = this.deferral(db, tt, now);
            if (wait) return { retryAt: settle('limited', wait.why, wait.until) };
            // Counted before it is sent: a crash or a timeout still spent the request.
            db.tiingoRecord(tt, now);
            settle('pending', `asking Tiingo for ${tt}`, now + CLAIM_MS);
            db.setTiingoClaim(sym, now + CLAIM_MS);
            return { ticker: tt, alpacaFirst: first, until: now + CLAIM_MS };
        });
        if ('retryAt' in claim) return claim.retryAt;
        const { ticker: tt, alpacaFirst, until } = claim;
        const mine = (): boolean => current() && db.tiingoClaim(sym) === until;

        try {
            let res: { status: number; body: unknown };
            try {
                res = await this.fetchDaily(tt);
            } catch (err) {
                const why = `could not reach Tiingo for ${tt}: ${err instanceof Error ? err.message : String(err)}`;
                this.warn(why);
                return mine() ? settle('pending', why, this.now() + RETRY_AFTER_FAILURE) : null;
            }
            if (!mine()) return null;
            if (res.status === 404) return settle('unavailable', `Tiingo has no daily history for ${tt}`);
            if (res.status === 429) return settle('limited', 'Tiingo refused the request (HTTP 429, rate limit)', this.now() + HOUR_MS);
            if (res.status === 401 || res.status === 403) {
                const why = `Tiingo rejected the key (HTTP ${res.status}); check TIINGO_API_KEY in .env`;
                this.warn(why);
                return settle('pending', why, this.now() + HOUR_MS);
            }
            if (res.status !== 200) {
                const detail = res.body && typeof res.body === 'object' && typeof (res.body as { detail?: unknown }).detail === 'string' ? `: ${(res.body as { detail: string }).detail}` : '';
                const why = `HTTP ${res.status} from Tiingo for ${tt}${detail}`;
                this.warn(why);
                return settle('pending', why, this.now() + RETRY_AFTER_FAILURE);
            }
            const bars = splitAdjust(parseTiingoDaily(res.body));
            if (!bars.length) return settle('unavailable', `Tiingo returned no daily rows for ${tt}`);

            // Another server dropped the daily bars (a split): this answer has nothing to extend.
            if (db.stats(sym, '1Day').earliest !== alpacaFirst) return settle('pending', `the stored history of ${ticker} changed meanwhile`, this.now() + RETRY_AFTER_CHANGE);
            const { diff, days } = overlapDiff(db.rowsAsc(sym, '1Day', alpacaFirst, OVERLAP_DAYS), bars);
            if (days < MIN_OVERLAP || !(diff <= MAX_OVERLAP_DIFF)) {
                const why =
                    days < MIN_OVERLAP
                        ? `overlap with Alpaca too short (${days} common days of ${OVERLAP_DAYS}); Tiingo data not stored`
                        : `overlap with Alpaca differs by ${pct(diff)} (median of ${days} closes, limit ${pct(MAX_OVERLAP_DIFF)}); Tiingo data not stored`;
                this.warn(`ALPACA:${ticker} ${why}`);
                const retryAt = this.now() + RETRY_AFTER_MISMATCH;
                db.setPrehistoryState(sym, row('mismatch', { overlap: Number.isFinite(diff) ? diff : null, reason: why, retryAt }));
                return retryAt;
            }
            const pre = bars.filter((b) => b[0] < alpacaFirst);
            const stored = db.storePrehistory(sym, pre, row('done', { earliest: pre[0]?.[0] ?? null, bars: pre.length, overlap: diff }));
            if (stored) console.info(`[tiingo] ALPACA:${ticker}: ${pre.length} daily bars before ${new Date(alpacaFirst).toISOString().slice(0, 10)} (overlap ${pct(diff)})`);
            return null;
        } finally {
            try {
                db.releaseTiingoClaim(sym, until);
            } catch (err) {
                // It expires by itself; the result of the request matters more.
                this.warn(`could not release the claim on ${tt}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }
}

// ── The server's instance ───────────────────────────────────────────────────────────────

let apiKey = '';
let shared: TiingoFiller | null = null;

/** Sets the key (from vite.config.ts, server side only). Empty: Tiingo is skipped. */
export function configureTiingo(config: { apiKey: string }): void {
    apiKey = config.apiKey.trim();
    shared = null;
}

/** The filler of this server, with the configured key. */
export function tiingoFiller(): TiingoFiller {
    shared ??= new TiingoFiller({ apiKey });
    return shared;
}
