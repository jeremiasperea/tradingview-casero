// Chart data for macro-economic symbols, as TradingView writes them:
//   ECONOMICS:USM2                    M2 money supply of an economy, in its own currency
//   FX:EURUSD, FX_IDC:CADUSD          daily exchange rate (US dollars per euro, per Canadian dollar…)
//   ECONOMICS:EUM2*FX:EURUSD          any operation between them: + - * / and parentheses
// The values come from official sources through the local server (server/macro.ts); this
// provider turns them into bars on the requested timeframe's grid. A monthly or daily value
// holds until the next one is published (no gaps, like TradingView's `gaps_off`), and
// open = high = low = close, since there is one value per period.
import type { BarRange, DataProvider, OHLCV, ProviderInfo, SymbolDescriptor, SymbolInfo } from '@luxalgo/vela';
import { workspace } from '../app/app';
import { FX_CURRENCIES, M2_BY_CODE, M2_SERIES, MACRO_PREFIXES, parseFxPair } from './macro-catalog';
import { bucketOf } from './three-day';

type Point = [time: number, value: number];
type Kind = 'm2' | 'fx';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONDAY = 4 * DAY; // 1970-01-05, the first Monday after the epoch
const MAX_BARS = 20_000;
const CLIENT_TTL = 30 * MIN;
const RETRY_AFTER = MIN;
const REFRESH_EVERY = 15 * MIN;

// ── Series from the local server ────────────────────────────────────────────────────────

const loaded = new Map<string, { until: number; promise: Promise<Point[]> }>();
const told = new Set<string>();

function tell(key: string, text: string, kind: 'info' | 'error'): void {
    if (told.has(key)) return;
    told.add(key);
    workspace()?.toast(text, kind, 12_000);
}

// Problems with series are told once per series and session, gathered into one message: a
// script asks for dozens of series at once, and without a network they all fail together.
const problems = { failed: new Map<string, string>(), stale: new Set<string>() };
let flushTimer = 0;
const listOf = (xs: string[]): string => (xs.length > 5 ? `${xs.slice(0, 5).join(', ')} y ${xs.length - 5} más` : xs.join(', '));

function flushProblems(): void {
    flushTimer = 0;
    // One message: the shell shows one toast at a time, and a second would hide the first.
    const parts: string[] = [];
    if (problems.failed.size) {
        const [reason] = problems.failed.values();
        parts.push(`No se pudieron cargar ${listOf([...problems.failed.keys()])}: ${reason}.`);
    }
    if (problems.stale.size) parts.push(`La fuente oficial no respondió: se muestra la última copia guardada de ${listOf([...problems.stale])}.`);
    if (parts.length) workspace()?.toast(parts.join(' '), problems.failed.size ? 'error' : 'info', 12_000);
    problems.failed.clear();
    problems.stale.clear();
}

function report(kind: 'failed' | 'stale', series: string, reason = ''): void {
    if (told.has(`${kind}:${series}`)) return;
    told.add(`${kind}:${series}`);
    if (kind === 'failed') problems.failed.set(series, reason);
    else problems.stale.add(series);
    flushTimer ||= window.setTimeout(flushProblems, 1500);
}

const seriesLabel = (kind: Kind, code: string): string => (kind === 'm2' ? `ECONOMICS:${code}` : `${code}/USD`);

function loadSeries(kind: Kind, code: string): Promise<Point[]> {
    const id = `${kind}-${code}`;
    const hit = loaded.get(id);
    if (hit && Date.now() < hit.until) return hit.promise;
    const entry = { until: Date.now() + CLIENT_TTL, promise: Promise.resolve<Point[]>([]) };
    entry.promise = (async () => {
        const res = await fetch(`/api/macro/${kind}/${code}`);
        const body = (await res.json().catch(() => ({}))) as { points?: Point[]; stale?: boolean; source?: string; error?: string };
        if (!res.ok || !Array.isArray(body.points)) throw new Error(body.error ?? `el servidor local respondió ${res.status}`);
        if (body.stale) report('stale', seriesLabel(kind, code));
        return body.points;
    })();
    entry.promise.catch((err: unknown) => {
        entry.until = Date.now() + RETRY_AFTER; // a failed load is asked again soon
        report('failed', seriesLabel(kind, code), err instanceof Error ? err.message : String(err));
    });
    loaded.set(id, entry);
    return entry.promise;
}

// ── Expressions ─────────────────────────────────────────────────────────────────────────

type Node =
    | { k: 'num'; v: number }
    | { k: 'series'; kind: Kind; code: string }
    | { k: 'neg'; a: Node }
    | { k: 'op'; op: '+' | '-' | '*' | '/'; a: Node; b: Node };

const TOKEN = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z0-9_.!]+)?)|([-+*/()]))/y;

/** One symbol of an expression, `PREFIX:TICKER` or a bare ticker of the provider's own prefix. */
function symbolNode(text: string, ownPrefix: string): Node {
    const colon = text.indexOf(':');
    const prefix = (colon < 0 ? ownPrefix : text.slice(0, colon)).toUpperCase();
    const ticker = (colon < 0 ? text : text.slice(colon + 1)).toUpperCase();
    if (!MACRO_PREFIXES.includes(prefix)) {
        throw new Error(`«${text}» no es un dato macro: en una operación solo se pueden combinar símbolos ECONOMICS:, FX: y FX_IDC:`);
    }
    if (prefix === 'ECONOMICS') {
        if (!M2_BY_CODE.has(ticker)) throw new Error(`ECONOMICS:${ticker} no está disponible (hay M2 de: ${M2_SERIES.map((s) => s.code).join(', ')})`);
        return { k: 'series', kind: 'm2', code: ticker };
    }
    const pair = parseFxPair(ticker);
    if (!pair) throw new Error(`${prefix}:${ticker} no está disponible (monedas: ${Object.keys(FX_CURRENCIES).join(', ')})`);
    // US dollars per BASE divided by US dollars per QUOTE = QUOTE per BASE.
    const leg = (cur: string): Node => (cur === 'USD' ? { k: 'num', v: 1 } : { k: 'series', kind: 'fx', code: cur });
    return { k: 'op', op: '/', a: leg(pair[0]), b: leg(pair[1]) };
}

function parse(ticker: string, ownPrefix: string): Node {
    const tokens: string[] = [];
    TOKEN.lastIndex = 0;
    let pos = 0;
    const text = ticker.trim();
    while (pos < text.length) {
        TOKEN.lastIndex = pos;
        const m = TOKEN.exec(text);
        if (!m) throw new Error(`No se entiende «${text}» desde «${text.slice(pos)}»`);
        tokens.push(m[1] ?? m[2] ?? m[3]!);
        pos = TOKEN.lastIndex;
    }
    let i = 0;
    const peek = (): string | undefined => tokens[i];
    const expr = (): Node => {
        let node = term();
        while (peek() === '+' || peek() === '-') {
            const op = tokens[i++] as '+' | '-';
            node = { k: 'op', op, a: node, b: term() };
        }
        return node;
    };
    const term = (): Node => {
        let node = factor();
        while (peek() === '*' || peek() === '/') {
            const op = tokens[i++] as '*' | '/';
            node = { k: 'op', op, a: node, b: factor() };
        }
        return node;
    };
    const factor = (): Node => {
        const t = tokens[i++];
        if (t === undefined) throw new Error(`Falta un término al final de «${text}»`);
        if (t === '-') return { k: 'neg', a: factor() };
        if (t === '+') return factor();
        if (t === '(') {
            const node = expr();
            if (tokens[i++] !== ')') throw new Error(`Falta «)» en «${text}»`);
            return node;
        }
        if (/^\d/.test(t)) return { k: 'num', v: Number(t) };
        if (/^[A-Za-z_]/.test(t)) return symbolNode(t, ownPrefix);
        throw new Error(`«${t}» fuera de lugar en «${text}»`);
    };
    const node = expr();
    if (i < tokens.length) throw new Error(`«${tokens[i]}» fuera de lugar en «${text}»`);
    return node;
}

function leaves(node: Node, out: Array<{ kind: Kind; code: string }> = []): Array<{ kind: Kind; code: string }> {
    if (node.k === 'series' && !out.some((s) => s.kind === node.kind && s.code === node.code)) out.push(node);
    else if (node.k === 'neg') leaves(node.a, out);
    else if (node.k === 'op') leaves(node.b, leaves(node.a, out));
    return out;
}

function evaluate(node: Node, value: (kind: Kind, code: string) => number): number {
    switch (node.k) {
        case 'num':
            return node.v;
        case 'series':
            return value(node.kind, node.code);
        case 'neg':
            return -evaluate(node.a, value);
        case 'op': {
            const a = evaluate(node.a, value);
            const b = evaluate(node.b, value);
            return node.op === '+' ? a + b : node.op === '-' ? a - b : node.op === '*' ? a * b : a / b;
        }
    }
}

// ── Timeframe grid ──────────────────────────────────────────────────────────────────────

export interface Grid {
    /** Open time of the bar that contains `t`. */
    start(t: number): number;
    /** Open time of the bar after the one opening at `slot`. */
    next(slot: number): number;
    /** A rough bar length, to size a window. */
    approx: number;
}

const fixed = (step: number): Grid => ({ start: (t) => Math.floor(t / step) * step, next: (s) => s + step, approx: step });

/** The bar grid of a timeframe (also used by src/market/byma.ts, so both align the same way). */
export function gridOf(timeframe: string): Grid {
    const m = /^(\d*)([a-zA-Z]?)$/.exec(timeframe.trim());
    const n = m && m[1] ? Number(m[1]) : 1;
    if (!m || !(n >= 1)) throw new Error(`Temporalidad no reconocida: ${timeframe}`);
    switch (m[2]) {
        case '':
        case 'm':
            return fixed(n * MIN);
        case 'S':
        case 's':
            return fixed(n * 1000);
        case 'H':
        case 'h':
            return fixed(n * HOUR);
        case 'D':
        case 'd':
            // 3D uses the same buckets as the crypto charts (src/market/three-day.ts).
            return n === 3 ? { start: bucketOf, next: (s) => s + 3 * DAY, approx: 3 * DAY } : fixed(n * DAY);
        case 'W':
        case 'w': {
            const step = 7 * DAY * n;
            return { start: (t) => Math.floor((t - MONDAY) / step) * step + MONDAY, next: (s) => s + step, approx: step };
        }
        case 'M': {
            const start = (t: number): number => {
                const d = new Date(t);
                return Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / n) * n, 1);
            };
            const next = (s: number): number => {
                const d = new Date(s);
                return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1);
            };
            return { start, next, approx: 31 * DAY * n };
        }
        default:
            throw new Error(`Temporalidad no disponible para datos macro: ${timeframe}`);
    }
}

/** The bar open times a request covers, oldest first, capped at MAX_BARS. */
function slots(grid: Grid, range: BarRange): number[] {
    const now = Date.now();
    const to = Math.min(range.to ?? now, now);
    const limit = Math.min(range.limit ?? MAX_BARS, MAX_BARS);
    let from = range.from ?? to - limit * grid.approx * 1.1;
    from = Math.max(from, to - MAX_BARS * grid.approx);
    const out: number[] = [];
    for (let s = grid.start(from); s <= to && out.length < MAX_BARS * 2; s = grid.next(s)) out.push(s);
    return out.length > limit ? out.slice(-limit) : out;
}

/** Reads a series forward in time: the last value published before `end`. */
function sampler(points: readonly Point[]): (end: number) => number {
    let i = -1;
    return (end) => {
        while (i + 1 < points.length && points[i + 1]![0] < end) i++;
        return i >= 0 ? points[i]![1] : NaN;
    };
}

// ── Provider ────────────────────────────────────────────────────────────────────────────

const DISPLAY: Record<string, string> = { economics: 'Datos macro', fx: 'Divisas', fx_idc: 'Divisas' };

/** Whether a provider name belongs to this module (for the status bar). */
export const isMacroProvider = (name: string | undefined): boolean => !!name && name in DISPLAY;

export class MacroProvider implements DataProvider {
    private readonly parsed = new Map<string, Node>();

    constructor(private readonly name: 'economics' | 'fx' | 'fx_idc') {}

    private expression(ticker: string): Node {
        let node = this.parsed.get(ticker);
        if (!node) {
            node = parse(ticker, this.name.toUpperCase());
            this.parsed.set(ticker, node);
        }
        return node;
    }

    info(): ProviderInfo {
        return { name: this.name, displayName: DISPLAY[this.name], capabilities: { enumerate: this.name !== 'fx_idc', stream: true, symbolInfo: true } };
    }

    async listSymbols(): Promise<SymbolDescriptor[]> {
        if (this.name === 'economics') {
            return M2_SERIES.map((s) => ({ ticker: s.code, description: `Oferta monetaria M2 · ${s.country} (${s.currency})`, type: 'economic' }));
        }
        if (this.name === 'fx') {
            return Object.keys(FX_CURRENCIES)
                .filter((c) => c !== 'USD' && c !== 'FIM')
                .map((c) => ({ ticker: `${c}USD`, description: `${c} / USD · diario`, type: 'forex' }));
        }
        return [];
    }

    async getSymbolInfo(ticker: string): Promise<SymbolInfo | undefined> {
        const node = this.expression(ticker);
        const parts = leaves(node);
        const monthly = parts.some((p) => p.kind === 'm2');
        const single = node.k === 'series' ? M2_BY_CODE.get(node.code) : undefined;
        return {
            ticker,
            description: single ? `Oferta monetaria M2 · ${single.country} (${single.currency})` : ticker,
            type: monthly ? 'economic' : 'forex',
            timezone: 'Etc/UTC',
            session: '24x7',
            ohlc: false,
            volume: false,
            mintick: monthly ? 0.01 : 0.00001,
            currency_code: single?.currency ?? (monthly ? undefined : parseFxPair(ticker)?.[1]),
            timeframes: { finest: '1', default: monthly ? 'M' : 'D' },
        };
    }

    async getBars(ticker: string, timeframe: string, range: BarRange): Promise<OHLCV[]> {
        const node = this.expression(ticker);
        const grid = gridOf(timeframe);
        const parts = leaves(node);
        const slow = window.setTimeout(
            () => tell('first-download', 'Descargando datos oficiales de M2 y tipos de cambio. La primera vez puede tardar hasta un minuto; después quedan guardados.', 'info'),
            2500,
        );
        let series: Point[][];
        try {
            series = await Promise.all(parts.map((p) => loadSeries(p.kind, p.code)));
        } finally {
            window.clearTimeout(slow);
        }
        const readers = new Map(parts.map((p, i) => [`${p.kind}-${p.code}`, sampler(series[i]!)] as const));
        const bars: OHLCV[] = [];
        for (const slot of slots(grid, range)) {
            const end = grid.next(slot);
            const current = new Map<string, number>();
            for (const [key, read] of readers) current.set(key, read(end));
            const v = evaluate(node, (kind, code) => current.get(`${kind}-${code}`) ?? NaN);
            if (Number.isFinite(v)) bars.push({ time: slot, open: v, high: v, low: v, close: v });
        }
        return bars;
    }

    subscribe(ticker: string, timeframe: string, onBar: (bar: OHLCV) => void): () => void {
        // Official figures change once a day at most: look again every 15 minutes, which also
        // starts the new bar when the period rolls over.
        let last: OHLCV | undefined;
        const timer = window.setInterval(() => {
            this.getBars(ticker, timeframe, { limit: 2 })
                .then((bars) => {
                    const bar = bars[bars.length - 1];
                    if (bar && (bar.time !== last?.time || bar.close !== last.close)) {
                        last = bar;
                        onBar(bar);
                    }
                })
                .catch(() => undefined);
        }, REFRESH_EVERY);
        return () => window.clearInterval(timer);
    }
}
