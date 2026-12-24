// Chart data and live prices for `ALPACA:<TICKER>`: US stocks and ETFs (ALPACA:AAPL, ALPACA:SPY)
// from Alpaca Market Data Basic (feed IEX), always through the local server (server/alpaca.ts),
// which is the only place that holds the key.
//
// - Bars (1 minute to 1 month) come from Alpaca's history; 3-day bars are built from the daily
//   ones. Intraday bars include pre-market and after-hours (IEX trades them from 8:00 to 17:00
//   New York; the symbol declares 4:00-20:00) unless the chart asks for the regular session
//   (RTH, 9:30-16:00). Daily bars are Alpaca's: the regular session, opening at 00:00 New York.
// - Live prices arrive from the server's relay (Server-Sent Events on /api/alpaca/stream): the
//   latest trade of each symbol at once (so a price shows with the market closed), then every
//   IEX trade, batched every half second. One stream serves every chart and list; Alpaca Basic
//   streams 30 symbols at most.
// - Without a key on the server, ALPACA: symbols explain how to configure it and nothing else
//   is asked of the server.
import { DataUnavailableError, type BarRange, type DataProvider, type OHLCV, type ProviderInfo, type SymbolInfo } from '@luxalgo/vela';
import { workspace } from '../app/app';
import { gridOf } from './macro';

export const ALPACA_MISSING_KEY = 'Configurá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env (ver README) para ver acciones de EE. UU.';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const TZ = 'America/New_York';
const MAX_LIMIT = 10_000;
const DEFAULT_LIMIT = 1000;
/** The earliest date asked: the server decides where each ticker's history starts (Alpaca's,
 *  extended back with Tiingo's daily history when configured: AAPL 1980, KO 1962). */
const HISTORY_START = Date.UTC(1950, 0, 1);

/** `ALPACA:AAPL` → `AAPL`; null for any other symbol or a malformed ticker. */
export function alpacaTicker(symbol: string): string | null {
    const m = /^ALPACA:(.+)$/i.exec(symbol.trim());
    return m ? validTicker(m[1]!) : null;
}

function validTicker(raw: string): string | null {
    const t = raw.trim().toUpperCase();
    return t.length <= 12 && /^[A-Z][A-Z0-9]{0,9}(?:\.[A-Z]{1,2})?$/.test(t) ? t : null;
}

const unavailable = (ticker: string, why: string): DataUnavailableError =>
    new DataUnavailableError({ reason: 'symbol', symbol: `ALPACA:${ticker}` }, `ALPACA:${ticker} no está disponible (${why})`);

// ── Server configuration ────────────────────────────────────────────────────────────────

let configured: boolean | null = null;
let statusJob: Promise<boolean> | null = null;
const configListeners = new Set<(ok: boolean) => void>();

/** Whether the local server has an Alpaca key (asked once; null until known). */
export const alpacaConfigured = (): boolean | null => configured;

export function onAlpacaConfig(fn: (ok: boolean) => void): () => void {
    configListeners.add(fn);
    return () => configListeners.delete(fn);
}

export function alpacaStatus(): Promise<boolean> {
    if (configured !== null) return Promise.resolve(configured);
    statusJob ??= fetch('/api/alpaca/status')
        .then((res) => (res.ok ? (res.json() as Promise<{ configured?: unknown }>) : Promise.reject(new Error(`HTTP ${res.status}`))))
        .then((body) => {
            configured = body.configured === true;
            for (const fn of [...configListeners]) fn(configured);
            return configured;
        })
        .finally(() => {
            statusJob = null;
        });
    return statusJob;
}

let toldKey = false;
function tellMissingKey(): void {
    if (toldKey) return;
    toldKey = true;
    window.setTimeout(() => workspace()?.toast(ALPACA_MISSING_KEY, 'error', 12_000), 300);
}

const told = new Set<string>();
function tellMissing(ticker: string, err: DataUnavailableError): void {
    if (told.has(ticker)) return;
    told.add(ticker);
    window.setTimeout(() => workspace()?.toast(`${err.message}. Se sirven acciones y ETF de EE. UU., por ejemplo ALPACA:AAPL o ALPACA:SPY.`, 'error', 12_000), 300);
}

// ── Timeframes and market hours ─────────────────────────────────────────────────────────

interface Plan {
    /** Alpaca's timeframe asked to the server. */
    tf: string;
    /** Bar length in ms for intraday timeframes; 0 for daily and coarser. */
    step: number;
    /** Built from daily bars on this app grid (3D). */
    aggregate?: string;
}

const MINUTES = new Set([1, 3, 5, 15, 30]);
const HOURS = new Set([1, 2, 4, 6, 8, 12]);

function planOf(timeframe: string): Plan | null {
    const tf = timeframe.trim().toUpperCase();
    if (/^\d+$/.test(tf)) {
        const n = Number(tf);
        if (MINUTES.has(n)) return { tf: `${n}Min`, step: n * MIN };
        if (n % 60 === 0 && HOURS.has(n / 60)) return { tf: `${n / 60}Hour`, step: n * MIN };
        return null;
    }
    if (tf === 'D' || tf === '1D') return { tf: '1Day', step: 0 };
    if (tf === '3D') return { tf: '1Day', step: 0, aggregate: '3D' };
    if (tf === 'W' || tf === '1W') return { tf: '1Week', step: 0 };
    if (tf === 'M' || tf === '1M') return { tf: '1Month', step: 0 };
    return null;
}

const nyParts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Wall-clock time in New York: the day's 00:00 (as epoch ms) and the minute of the day. */
function newYork(t: number): { midnight: number; minute: number } {
    const p: Record<string, number> = {};
    for (const x of nyParts.formatToParts(t)) if (x.type !== 'literal') p[x.type] = Number(x.value);
    const wall = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
    const offset = wall - Math.floor(t / MIN) * MIN; // New York minus UTC
    return { midnight: Date.UTC(p.year!, p.month! - 1, p.day!) - offset, minute: p.hour! * 60 + p.minute! };
}

const OPEN = 9 * 60 + 30;
const CLOSE = 16 * 60;

/** Whether the instant `t` (span 0) or the bar `[t, t + span)` falls in the regular session,
 *  9:30-16:00 New York. A bar overlapping it counts: the 9:00 hourly bar holds the open. */
const regular = (t: number, span = 0): boolean => {
    const m = newYork(t).minute;
    return span ? m < CLOSE && m + span / MIN > OPEN : m >= OPEN && m < CLOSE;
};

// ── Bars ────────────────────────────────────────────────────────────────────────────────

async function loadBars(ticker: string, plan: Plan, range: BarRange): Promise<OHLCV[]> {
    const params = new URLSearchParams({ tf: plan.tf });
    if (range.from !== undefined && Number.isFinite(range.from)) params.set('start', String(Math.max(HISTORY_START, Math.floor(range.from))));
    if (range.to !== undefined && Number.isFinite(range.to) && range.to < Date.now()) params.set('end', String(Math.max(HISTORY_START, Math.floor(range.to))));
    // Room for the 3-day grouping, which turns three daily bars into one.
    const wanted = range.limit !== undefined ? range.limit * (plan.aggregate ? 3 : 1) : DEFAULT_LIMIT;
    params.set('limit', String(Math.min(MAX_LIMIT, Math.max(1, Math.ceil(wanted)))));
    if (params.has('start') && params.has('end') && Number(params.get('start')) > Number(params.get('end'))) return [];
    const res = await fetch(`/api/alpaca/bars/${encodeURIComponent(ticker)}?${params.toString()}`);
    const body = (await res.json().catch(() => ({}))) as { bars?: unknown; error?: string };
    if (res.status === 404) throw unavailable(ticker, 'Alpaca no tiene ese ticker');
    if (res.status === 503) {
        configured = false;
        throw new DataUnavailableError({ reason: 'symbol', symbol: `ALPACA:${ticker}` }, ALPACA_MISSING_KEY);
    }
    if (!res.ok || !Array.isArray(body.bars)) throw new Error(body.error ?? `el servidor local respondió ${res.status}`);
    const bars: OHLCV[] = [];
    for (const b of body.bars as unknown[]) {
        if (!Array.isArray(b) || b.length < 6 || !b.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
        const [time, open, high, low, close, volume] = b as number[];
        if (bars.length && time! <= bars[bars.length - 1]!.time) continue;
        bars.push({ time: time!, open: open!, high: high!, low: low!, close: close!, volume: volume! });
    }
    return bars;
}

function aggregate(daily: readonly OHLCV[], timeframe: string): OHLCV[] {
    const grid = gridOf(timeframe);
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

// ── Live relay (one EventSource for every chart and list) ───────────────────────────────

export interface AlpacaQuote {
    symbol: string;
    price: number;
    changePct: number | null;
    time: number;
    /** Shares traded since the previous quote (0 for the latest-trade snapshot). */
    size: number;
    snapshot: boolean;
}

export type AlpacaState = 'idle' | 'connecting' | 'live' | 'error';

const quoteListeners = new Map<number, { symbols: Set<string>; fn: (q: AlpacaQuote) => void }>();
const stateListeners = new Set<(state: AlpacaState, message: string) => void>();
const lastQuote = new Map<string, AlpacaQuote>();
let nextId = 1;
let source: EventSource | null = null;
let sourceKey = '';
let reopen = 0;
let liveState: AlpacaState = 'idle';
let toldLimit = false;
const toldErrors = new Set<string>();

function setLiveState(state: AlpacaState, message = ''): void {
    if (state === liveState && !message) return;
    liveState = state;
    for (const fn of [...stateListeners]) fn(state, message);
}

/** Follow the relay's state (for the watchlist's source dots). */
export function onAlpacaState(fn: (state: AlpacaState, message: string) => void): () => void {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
}

function wantedSymbols(): string[] {
    const all = new Set<string>();
    for (const l of quoteListeners.values()) for (const s of l.symbols) all.add(s);
    return [...all].sort();
}

function syncStream(): void {
    window.clearTimeout(reopen);
    reopen = window.setTimeout(() => {
        void alpacaStatus().then(
            (ok) => {
                const symbols = ok ? wantedSymbols().slice(0, 30) : [];
                const key = symbols.join(',');
                if (key === sourceKey && (source || !key)) return;
                source?.close();
                source = null;
                sourceKey = key;
                if (!key) return setLiveState('idle');
                setLiveState('connecting');
                const es = new EventSource(`/api/alpaca/stream?symbols=${encodeURIComponent(key)}`);
                source = es;
                es.addEventListener('quote', (e) => {
                    const q = parseQuote((e as MessageEvent<string>).data);
                    if (!q) return;
                    lastQuote.set(q.symbol, q);
                    for (const l of [...quoteListeners.values()]) if (l.symbols.has(q.symbol)) l.fn(q);
                });
                es.addEventListener('state', (e) => {
                    try {
                        const s = JSON.parse((e as MessageEvent<string>).data) as { state?: string; message?: string };
                        const state = s.state === 'live' || s.state === 'error' ? s.state : 'connecting';
                        const message = typeof s.message === 'string' ? s.message.slice(0, 200) : '';
                        setLiveState(state, message);
                        // Say once why live prices stopped (key refused, another live connection…).
                        if (state === 'error' && message && !toldErrors.has(message)) {
                            toldErrors.add(message);
                            workspace()?.toast(`Alpaca en vivo: ${message}.`, 'error', 10_000);
                        }
                    } catch {
                        /* ignore malformed frames */
                    }
                });
                es.addEventListener('limit', () => {
                    if (toldLimit) return;
                    toldLimit = true;
                    workspace()?.toast('Alpaca Basic transmite 30 símbolos en vivo como máximo; los demás no reciben precio en vivo.', 'info', 10_000);
                });
                es.onerror = () => {
                    if (source === es) setLiveState('error'); // EventSource retries on its own
                };
            },
            () => setLiveState('error'),
        );
    }, 50);
}

function parseQuote(data: string): AlpacaQuote | null {
    try {
        const q = JSON.parse(data) as Partial<AlpacaQuote>;
        if (typeof q.symbol !== 'string' || typeof q.price !== 'number' || !Number.isFinite(q.price) || q.price <= 0) return null;
        return {
            symbol: q.symbol,
            price: q.price,
            changePct: typeof q.changePct === 'number' && Number.isFinite(q.changePct) ? q.changePct : null,
            time: typeof q.time === 'number' && Number.isFinite(q.time) ? q.time : Date.now(),
            size: typeof q.size === 'number' && q.size > 0 ? q.size : 0,
            snapshot: q.snapshot === true,
        };
    } catch {
        return null;
    }
}

/** Receive the live quotes of `tickers` while subscribed. */
export function watchQuotes(tickers: Iterable<string>, fn: (q: AlpacaQuote) => void): () => void {
    const id = nextId++;
    const symbols = new Set(tickers);
    quoteListeners.set(id, { symbols, fn });
    for (const s of symbols) {
        const q = lastQuote.get(s);
        if (q) queueMicrotask(() => quoteListeners.has(id) && fn(q));
    }
    syncStream();
    return () => {
        if (quoteListeners.delete(id)) syncStream();
    };
}

// ── Provider ────────────────────────────────────────────────────────────────────────────

export class AlpacaProvider implements DataProvider {
    /** The newest bar served per ticker and timeframe: the start point of the live updates. */
    private readonly newest = new Map<string, OHLCV>();

    info(): ProviderInfo {
        return { name: 'alpaca', displayName: 'Alpaca (EE. UU., IEX)', capabilities: { enumerate: false, stream: true, symbolInfo: true } };
    }

    async getSymbolInfo(raw: string): Promise<SymbolInfo | undefined> {
        const ticker = validTicker(raw) ?? raw;
        return {
            ticker,
            description: `${ticker} · EE. UU. (Alpaca, feed IEX)`,
            type: 'stock',
            timezone: TZ,
            session: '0930-1600',
            session_extended: '0400-2000',
            mintick: 0.01,
            currency_code: 'USD',
            timeframes: { finest: '1', default: 'D' },
        };
    }

    async getBars(raw: string, timeframe: string, range: BarRange): Promise<OHLCV[]> {
        const ticker = validTicker(raw);
        if (!ticker) throw unavailable(raw, 'ticker no válido');
        const plan = planOf(timeframe);
        if (!plan) throw new DataUnavailableError({ reason: 'timeframe', symbol: `ALPACA:${ticker}`, timeframe, finest: '1', default: 'D' });
        try {
            if (!(await alpacaStatus())) throw new DataUnavailableError({ reason: 'symbol', symbol: `ALPACA:${ticker}` }, ALPACA_MISSING_KEY);
            // Extended hours unless the chart asks for the regular session (the RTH toggle).
            const rth = range.session === 'regular';
            let bars = await loadBars(ticker, plan, range);
            if (plan.step && rth) bars = bars.filter((b) => regular(b.time, plan.step));
            if (plan.aggregate) bars = aggregate(bars, plan.aggregate);
            if (range.limit !== undefined && bars.length > range.limit) bars = bars.slice(-range.limit);
            const last = bars[bars.length - 1];
            const id = `${ticker}|${timeframe}|${rth ? 'regular' : 'extended'}`;
            if (last && (range.to === undefined || range.to >= Date.now() - DAY) && last.time >= (this.newest.get(id)?.time ?? -Infinity)) this.newest.set(id, { ...last });
            return bars;
        } catch (err) {
            if (err instanceof DataUnavailableError) {
                if (err.message === ALPACA_MISSING_KEY) tellMissingKey();
                else tellMissing(ticker, err);
            }
            throw err;
        }
    }

    subscribe(raw: string, timeframe: string, onBar: (bar: OHLCV) => void, opts?: { session?: string }): () => void {
        const ticker = validTicker(raw);
        const plan = planOf(timeframe);
        if (!ticker || !plan) return () => undefined;
        const rth = opts?.session === 'regular';
        const id = `${ticker}|${timeframe}|${rth ? 'regular' : 'extended'}`;
        const grid = plan.aggregate ? gridOf(plan.aggregate) : null;
        return watchQuotes([ticker], (q) => {
            // Pre/after-market trades move the forming intraday bar, except in the regular
            // session (RTH). Daily and coarser bars are Alpaca's regular-session ones.
            if ((rth || !plan.step) && !regular(q.time)) return;
            const last = this.newest.get(id);
            if (!last || q.time < last.time) return;
            let bar: OHLCV;
            const start = plan.step
                ? last.time + Math.floor((q.time - last.time) / plan.step) * plan.step
                : plan.tf === '1Day'
                  ? grid
                      ? grid.start(newYork(q.time).midnight)
                      : newYork(q.time).midnight
                  : last.time; // weekly and monthly: the forming bar only
            if (start <= last.time) {
                bar = { ...last, high: Math.max(last.high, q.price), low: Math.min(last.low, q.price), close: q.price, volume: (last.volume ?? 0) + q.size };
            } else {
                bar = { time: start, open: q.price, high: q.price, low: q.price, close: q.price, volume: q.size };
            }
            if (bar.time === last.time && bar.close === last.close && bar.high === last.high && bar.low === last.low && bar.volume === last.volume) return;
            this.newest.set(id, bar);
            onBar({ ...bar });
        });
    }
}
