// Chart data and live prices for `BYMA:<TICKER>`: Argentine stocks (BYMA:GGAL) and CEDEARs
// (BYMA:AAPL), from data912 through the local server (server/byma.ts).
//
// - Daily bars come from data912's history; weekly, monthly and 3-day bars are built from them
//   on the same grid as the macro data (src/market/macro.ts). Bars open at 00:00 UTC of the
//   trading day, like the crypto daily bars.
// - data912's live panels are snapshots refreshed about every 20 s, not a realtime tape. They
//   are polled every 20 s while a chart or a list needs them; the price updates the forming
//   daily bar (its high and low also follow the prices seen since the app opened).
// - data912 has no intraday history, so the provider serves daily bars and coarser only: an
//   intraday timeframe (1 minute to 12 hours) is refused with the daily one as the fallback,
//   the chart switches to 1D by itself and a notice says why (once per ticker and session).
// - Whether a ticker is a stock or a CEDEAR is read from the live panels.
import { DataUnavailableError, type BarRange, type DataProvider, type OHLCV, type ProviderInfo, type SymbolInfo } from '@luxalgo/vela';
import { workspace } from '../app/app';
import { gridOf, type Grid } from './macro';

export type BymaKind = 'stocks' | 'cedears';

export interface BymaRow {
    symbol: string;
    kind: BymaKind;
    price: number | null;
    changePct: number | null;
    volume: number | null;
}

export interface BymaSnapshot {
    /** When the browser received it (epoch ms). */
    at: number;
    rows: ReadonlyMap<string, BymaRow>;
}

export type BymaState = 'idle' | 'connecting' | 'live' | 'error';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const POLL_EVERY = 20_000;
const LIVE_TTL = 15_000;
const HISTORY_TTL = 10 * MIN;
const MAX_TICKS = 20_000;
const TZ = 'America/Argentina/Buenos_Aires';

/** `BYMA:GGAL` → `GGAL`; null for any other symbol or a malformed ticker. */
export function bymaTicker(symbol: string): string | null {
    const m = /^BYMA:(.+)$/i.exec(symbol.trim());
    return m ? validTicker(m[1]!) : null;
}

function validTicker(raw: string): string | null {
    const t = raw.trim().toUpperCase();
    return t.length <= 10 && /^[A-Z0-9]+(?:\.[A-Z0-9]+)*$/.test(t) ? t : null;
}

const unavailable = (ticker: string, why: string): DataUnavailableError =>
    new DataUnavailableError({ reason: 'symbol', symbol: `BYMA:${ticker}` }, `BYMA:${ticker} no está disponible (${why})`);

// ── Live panels ─────────────────────────────────────────────────────────────────────────

let latest: BymaSnapshot | null = null;
let liveJob: Promise<BymaSnapshot> | null = null;

/** The current live panels (one request every 15 s at most, shared by every caller). */
export function fetchLive(): Promise<BymaSnapshot> {
    if (latest && Date.now() - latest.at < LIVE_TTL) return Promise.resolve(latest);
    liveJob ??= (async () => {
        try {
            const res = await fetch('/api/byma/live');
            const body = (await res.json().catch(() => ({}))) as { rows?: unknown; error?: string };
            if (!res.ok || !Array.isArray(body.rows)) throw new Error(body.error ?? `el servidor local respondió ${res.status}`);
            const rows = new Map<string, BymaRow>();
            for (const r of body.rows as Array<Partial<BymaRow>>) {
                if (typeof r.symbol !== 'string' || (r.kind !== 'stocks' && r.kind !== 'cedears')) continue;
                const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
                const price = num(r.price);
                rows.set(r.symbol, { symbol: r.symbol, kind: r.kind, price: price !== null && price > 0 ? price : null, changePct: num(r.changePct), volume: num(r.volume) });
            }
            const snap: BymaSnapshot = { at: Date.now(), rows };
            latest = snap;
            record(snap);
            return snap;
        } finally {
            liveJob = null;
        }
    })();
    return liveJob;
}

const listeners = new Set<(snap: BymaSnapshot) => void>();
const stateListeners = new Set<(state: BymaState) => void>();
let state: BymaState = 'idle';
let timer = 0;
let failures = 0;

function setState(next: BymaState): void {
    if (state === next) return;
    state = next;
    for (const fn of stateListeners) fn(next);
}

/** Follow the state of the live polling (for the watchlist's source dots). */
export function onBymaState(fn: (state: BymaState) => void): () => void {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
}

async function poll(): Promise<void> {
    if (!listeners.size) return;
    try {
        const snap = await fetchLive();
        failures = 0;
        setState('live');
        for (const fn of [...listeners]) fn(snap);
    } catch {
        failures++;
        setState('error');
    }
    if (!listeners.size) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void poll(), failures ? Math.min(2 * MIN, POLL_EVERY * 2 ** failures) : POLL_EVERY);
}

/** Receive every live snapshot while subscribed; the polling runs while anyone listens. */
export function watchLive(fn: (snap: BymaSnapshot) => void): () => void {
    const first = !listeners.size;
    listeners.add(fn);
    if (first) {
        setState('connecting');
        void poll();
    } else if (latest) {
        const snap = latest;
        queueMicrotask(() => listeners.has(fn) && fn(snap));
    }
    return () => {
        listeners.delete(fn);
        if (!listeners.size) {
            window.clearTimeout(timer);
            setState('idle');
        }
    };
}

// ── Prices seen since the app opened (the forming day's high and low) ────────────────────────────────────

interface Tick {
    time: number;
    price: number;
    /** data912's volume of the day so far. */
    volume: number | null;
}

const ticks = new Map<string, Tick[]>();

function track(ticker: string): void {
    if (!ticks.has(ticker)) ticks.set(ticker, []);
    const row = latest?.rows.get(ticker);
    if (row && latest) addTick(ticker, row, latest.at);
}

function addTick(ticker: string, row: BymaRow, at: number): void {
    const list = ticks.get(ticker);
    if (!list || row.price === null) return;
    const last = list[list.length - 1];
    // An unchanged snapshot (market closed, or no trade since) adds nothing.
    if (last && last.price === row.price && last.volume === row.volume) return;
    list.push({ time: at, price: row.price, volume: row.volume });
    if (list.length > MAX_TICKS) list.splice(0, list.length - MAX_TICKS);
}

function record(snap: BymaSnapshot): void {
    for (const ticker of ticks.keys()) {
        const row = snap.rows.get(ticker);
        if (row) addTick(ticker, row, snap.at);
    }
}

// ── Daily history ───────────────────────────────────────────────────────────────────────

const histories = new Map<string, { until: number; promise: Promise<OHLCV[]> }>();

function loadHistory(kind: BymaKind, ticker: string): Promise<OHLCV[]> {
    const id = `${kind}/${ticker}`;
    const hit = histories.get(id);
    if (hit && Date.now() < hit.until) return hit.promise;
    const entry = { until: Date.now() + HISTORY_TTL, promise: Promise.resolve<OHLCV[]>([]) };
    entry.promise = (async () => {
        const res = await fetch(`/api/byma/history/${kind}/${encodeURIComponent(ticker)}`);
        const body = (await res.json().catch(() => ({}))) as { bars?: unknown; error?: string };
        if (res.status === 404) throw unavailable(ticker, 'data912 no tiene ese ticker');
        if (!res.ok || !Array.isArray(body.bars)) throw new Error(body.error ?? `el servidor local respondió ${res.status}`);
        const bars: OHLCV[] = [];
        for (const b of body.bars as unknown[]) {
            if (!Array.isArray(b) || b.length < 6 || !b.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
            const [time, open, high, low, close, volume] = b as number[];
            if (bars.length && time! <= bars[bars.length - 1]!.time) continue;
            bars.push({ time: time!, open: open!, high: high!, low: low!, close: close!, volume: volume! });
        }
        return bars;
    })();
    entry.promise.catch(() => {
        entry.until = Date.now() + MIN; // a failed load is asked again soon
    });
    histories.set(id, entry);
    return entry.promise;
}

/** Today's date in Buenos Aires, as the 00:00 UTC time the daily bars use. */
function tradingDay(now = Date.now()): { time: number; weekday: boolean } {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(now);
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    const time = Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day')));
    return { time, weekday: !['Sat', 'Sun'].includes(get('weekday')) };
}

/** The daily history with the live price applied to the forming day. */
function withLiveDay(history: readonly OHLCV[], ticker: string): OHLCV[] {
    const bars = history.slice();
    const row = latest?.rows.get(ticker);
    const last = bars[bars.length - 1];
    if (!row || row.price === null || !last) return bars;
    const day = tradingDay();
    const todays = (ticks.get(ticker) ?? []).filter((t) => t.time >= day.time + 3 * 60 * MIN); // since 00:00 in Buenos Aires
    const high = Math.max(row.price, ...todays.map((t) => t.price));
    const low = Math.min(row.price, ...todays.map((t) => t.price));
    if (last.time === day.time) {
        bars[bars.length - 1] = { ...last, high: Math.max(last.high, high), low: Math.min(last.low, low), close: row.price, volume: row.volume ?? last.volume };
    } else if (last.time < day.time && day.weekday) {
        // The panel keeps showing the last session until the next one trades: no new bar then.
        if (row.price === last.close && (row.volume === null || row.volume === last.volume)) return bars;
        bars.push({ time: day.time, open: todays[0]?.price ?? row.price, high, low, close: row.price, volume: row.volume ?? 0 });
    }
    return bars;
}

/** Daily bars merged into the timeframe's grid (weekly, monthly, 3-day…). */
function aggregate(daily: readonly OHLCV[], grid: Grid): OHLCV[] {
    const out: OHLCV[] = [];
    for (const d of daily) {
        const slot = grid.start(d.time);
        const bar = out[out.length - 1];
        if (bar && bar.time === slot) {
            bar.high = Math.max(bar.high, d.high);
            bar.low = Math.min(bar.low, d.low);
            bar.close = d.close;
            bar.volume = (bar.volume ?? 0) + (d.volume ?? 0);
        } else out.push({ ...d, time: slot });
    }
    return out;
}

function inRange(bars: OHLCV[], range: BarRange): OHLCV[] {
    const from = range.from ?? -Infinity;
    const to = range.to ?? Infinity;
    const kept = bars.filter((b) => b.time >= from && b.time <= to);
    return range.limit !== undefined && kept.length > range.limit ? kept.slice(-range.limit) : kept;
}

// ── Provider ────────────────────────────────────────────────────────────────────────────

const told = new Set<string>();

/** Say once per session that a ticker does not exist, after the chart's own notice. */
function tellMissing(ticker: string, err: DataUnavailableError): void {
    if (told.has(ticker)) return;
    told.add(ticker);
    window.setTimeout(() => workspace()?.toast(`${err.message}. Se sirven las acciones y los CEDEARs de BYMA, por ejemplo BYMA:GGAL o BYMA:AAPL.`, 'error', 12_000), 300);
}

const toldDaily = new Set<string>();

/** Refuse an intraday timeframe with 1D as the fallback, and say why once per ticker and
 *  session (after the chart's own short notice, which it shows on every switch). */
function dailyOnly(ticker: string, timeframe: string): DataUnavailableError {
    if (!toldDaily.has(ticker)) {
        toldDaily.add(ticker);
        window.setTimeout(
            () => workspace()?.toast(`BYMA:${ticker}: data912 solo tiene historial diario, así que el gráfico pasó a 1D. Las temporalidades intradía no están disponibles para BYMA.`, 'info', 10_000),
            300,
        );
    }
    return new DataUnavailableError({ reason: 'timeframe', symbol: `BYMA:${ticker}`, timeframe, finest: 'D', default: 'D' });
}

export class BymaProvider implements DataProvider {
    info(): ProviderInfo {
        return { name: 'byma', displayName: 'BYMA (data912)', capabilities: { enumerate: false, stream: true, symbolInfo: true } };
    }

    /** Stock or CEDEAR, from the live panels. */
    private async kindOf(ticker: string): Promise<BymaKind> {
        const row = (await fetchLive()).rows.get(ticker);
        if (!row) throw unavailable(ticker, 'data912 no tiene ese ticker');
        return row.kind;
    }

    private ticker(raw: string): string {
        const t = validTicker(raw);
        if (!t) throw unavailable(raw, 'ticker no válido');
        return t;
    }

    async getSymbolInfo(raw: string): Promise<SymbolInfo | undefined> {
        const ticker = validTicker(raw) ?? raw;
        const row = await fetchLive().then((s) => s.rows.get(ticker), () => undefined);
        const price = row?.price ?? 0;
        return {
            ticker,
            description: row ? `${ticker} · ${row.kind === 'cedears' ? 'CEDEAR' : 'Acción'} en BYMA (pesos)` : `${ticker} · BYMA`,
            type: row?.kind === 'cedears' ? 'dr' : 'stock',
            timezone: 'Etc/UTC',
            session: '24x7',
            mintick: price && price < 10 ? 0.001 : 0.01,
            currency_code: 'ARS',
            timeframes: { finest: 'D', default: 'D' },
        };
    }

    async getBars(raw: string, timeframe: string, range: BarRange): Promise<OHLCV[]> {
        const ticker = this.ticker(raw);
        let grid: Grid;
        try {
            grid = gridOf(timeframe);
        } catch {
            throw new DataUnavailableError({ reason: 'timeframe', symbol: `BYMA:${ticker}`, timeframe, finest: 'D', default: 'D' });
        }
        try {
            // An unknown ticker is reported as such first, at any timeframe.
            const kind = await this.kindOf(ticker);
            if (grid.approx < DAY) throw dailyOnly(ticker, timeframe);
            track(ticker);
            const daily = withLiveDay(await loadHistory(kind, ticker), ticker);
            return inRange(grid.approx === DAY ? daily : aggregate(daily, grid), range);
        } catch (err) {
            if (err instanceof DataUnavailableError && err.reason !== 'timeframe') tellMissing(ticker, err);
            throw err;
        }
    }

    subscribe(raw: string, timeframe: string, onBar: (bar: OHLCV) => void): () => void {
        const ticker = validTicker(raw);
        let grid: Grid;
        try {
            grid = gridOf(timeframe);
        } catch {
            return () => undefined;
        }
        if (!ticker || grid.approx < DAY) return () => undefined;
        track(ticker);
        let last: OHLCV | undefined;
        const emit = (bar: OHLCV | undefined): void => {
            if (!bar || (last && bar.time === last.time && bar.close === last.close && bar.high === last.high && bar.low === last.low && bar.volume === last.volume)) return;
            last = bar;
            onBar({ ...bar });
        };
        return watchLive((snap) => {
            const row = snap.rows.get(ticker);
            if (!row) return;
            loadHistory(row.kind, ticker)
                .then((history) => {
                    const daily = withLiveDay(history, ticker);
                    emit((grid.approx === DAY ? daily : aggregate(daily, grid)).at(-1));
                })
                .catch(() => undefined);
        });
    }
}
