// Local proxy for `BYMA:` symbols (Argentine stocks and CEDEARs) backed by data912
// (https://data912.com: free, no key, community-run, about 120 requests per minute).
//
// Runs inside the Vite server (dev and preview), like server/macro.ts. The browser asks
//   GET /api/byma/live                              → both live panels in one answer
//   GET /api/byma/history/{stocks|cedears}/<TICKER> → daily OHLCV of one ticker
// and nothing else: the ticker is validated strictly and every upstream URL is built from a
// fixed template, so the browser can never make this server fetch an arbitrary address.
// data912 sends no CORS headers, which is why the browser cannot ask it directly.
//
// Limits: the live panels are snapshots that data912 refreshes about every 20 s, so they are
// cached here for 20 s and every open chart and watchlist shares one copy; histories are cached
// for 10 minutes (an unknown ticker too). A sliding one-minute budget keeps this server under
// data912's limit whatever the browser asks; when it is spent, the last good copy is served.
//
// Histories are also kept in the local history cache (server/history.ts, SQLite): the closed days
// are stored (only the new ones each time), a history refreshed less than 10 minutes ago is served
// from it even after a restart, and when data912 fails the stored copy is served as `stale`.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { BymaCache, countUpstream, historyDb, validBymaTicker } from './history.ts';
import { readCapped, withHostSlot } from './macro.ts';

const BASE = 'https://data912.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OutlinersCharts/1.0 (uso personal)';
const LIVE_TTL = 20_000;
const HISTORY_TTL = 10 * 60_000;
/** Upstream requests allowed per rolling minute (data912 allows about 120). */
const BUDGET_PER_MINUTE = 100;
const MAX_HISTORIES = 200;
const TIMEOUT = 20_000;

export type BymaKind = 'stocks' | 'cedears';

export interface LiveRow {
    symbol: string;
    kind: BymaKind;
    /** Last price in pesos, null when the panel has none. */
    price: number | null;
    changePct: number | null;
    /** Volume traded today (data912 field `v`). */
    volume: number | null;
    bid: number | null;
    ask: number | null;
}
interface LivePayload {
    updatedAt: string;
    stale?: boolean;
    rows: LiveRow[];
}
/** `[openTimeUtcMs, open, high, low, close, volume]`, one per trading day, ascending. */
type Bar = [number, number, number, number, number, number];
interface HistoryPayload {
    ticker: string;
    kind: BymaKind;
    updatedAt: string;
    stale?: boolean;
    bars: Bar[];
}

/** One BYMA ticker as data912 writes it: GGAL, YPFD, BMA.D, BRK.B… */
export const validTicker = validBymaTicker;

class Unavailable extends Error {}

// ── Upstream ────────────────────────────────────────────────────────────────────────────

const spent: number[] = [];

function takeBudget(): boolean {
    const now = Date.now();
    while (spent.length && now - spent[0]! > 60_000) spent.shift();
    if (spent.length >= BUDGET_PER_MINUTE) return false;
    spent.push(now);
    return true;
}

async function fetchJson(path: string): Promise<unknown> {
    const url = BASE + path;
    if (!takeBudget()) throw new Error('se alcanzó el límite de consultas a data912 por minuto');
    return withHostSlot(url, async () => {
        const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) });
        if (!res.ok) {
            await res.body?.cancel();
            throw new Error(`HTTP ${res.status} de data912.com`);
        }
        return JSON.parse(await readCapped(res, url)) as unknown;
    });
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const positive = (v: unknown): number | null => {
    const n = finite(v);
    return n !== null && n > 0 ? n : null;
};

function parsePanel(body: unknown, kind: BymaKind): LiveRow[] {
    if (!Array.isArray(body)) throw new Error('data912 devolvió un panel con formato inesperado');
    const rows: LiveRow[] = [];
    for (const r of body as Array<Record<string, unknown>>) {
        const symbol = typeof r?.symbol === 'string' ? validTicker(r.symbol) : null;
        if (!symbol) continue;
        const volume = finite(r.v);
        rows.push({
            symbol,
            kind,
            price: positive(r.c),
            changePct: finite(r.pct_change),
            volume: volume !== null && volume >= 0 ? volume : null,
            bid: positive(r.px_bid),
            ask: positive(r.px_ask),
        });
    }
    return rows;
}

function parseHistory(body: unknown, ticker: string): Bar[] {
    if (body && typeof body === 'object' && !Array.isArray(body) && 'Error' in body) throw new Unavailable(`BYMA:${ticker} no está disponible (data912 no tiene ese ticker)`);
    if (!Array.isArray(body)) throw new Error('data912 devolvió una historia con formato inesperado');
    const byTime = new Map<number, Bar>();
    for (const r of body as Array<Record<string, unknown>>) {
        const m = typeof r?.date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(r.date) : null;
        if (!m) continue;
        const time = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
        const [o, h, l, c] = [positive(r.o), positive(r.h), positive(r.l), positive(r.c)];
        if (!Number.isFinite(time) || o === null || h === null || l === null || c === null) continue;
        const v = finite(r.v);
        byTime.set(time, [time, o, Math.max(h, o, c), Math.min(l, o, c), c, v !== null && v >= 0 ? v : 0]);
    }
    const bars = [...byTime.values()].sort((a, b) => a[0] - b[0]);
    if (!bars.length) throw new Unavailable(`BYMA:${ticker} no está disponible (data912 no devolvió datos)`);
    return bars;
}

// ── Cache ───────────────────────────────────────────────────────────────────────────────

let live: { payload: LivePayload; at: number } | null = null;
let liveJob: Promise<LivePayload> | null = null;

export async function getLive(): Promise<LivePayload> {
    if (live && Date.now() - live.at < LIVE_TTL) return live.payload;
    liveJob ??= (async () => {
        try {
            const [stocks, cedears] = await Promise.all([fetchJson('/live/arg_stocks'), fetchJson('/live/arg_cedears')]);
            const payload: LivePayload = { updatedAt: new Date().toISOString(), rows: [...parsePanel(stocks, 'stocks'), ...parsePanel(cedears, 'cedears')] };
            live = { payload, at: Date.now() };
            return payload;
        } finally {
            liveJob = null;
        }
    })();
    try {
        return await liveJob;
    } catch (err) {
        if (live) return { ...live.payload, stale: true };
        throw err;
    }
}

const histories = new Map<string, { at: number; payload?: HistoryPayload; missing?: string }>();
const historyJobs = new Map<string, Promise<HistoryPayload>>();
const stored = new BymaCache({ db: historyDb });

export async function getHistory(kind: BymaKind, ticker: string): Promise<HistoryPayload> {
    const id = `${kind}/${ticker}`;
    const saved = histories.get(id);
    if (saved && Date.now() - saved.at < HISTORY_TTL) {
        if (saved.missing) throw new Unavailable(saved.missing);
        return saved.payload!;
    }
    if (!saved) {
        // A history refreshed recently (before a restart too) is served from the local cache.
        const local = stored.load(kind, ticker);
        if (local && Date.now() - local.refreshedAt < HISTORY_TTL) {
            const payload: HistoryPayload = { ticker, kind, updatedAt: new Date(local.refreshedAt).toISOString(), bars: local.bars };
            remember(id, { at: local.refreshedAt, payload });
            return payload;
        }
    }
    let job = historyJobs.get(id);
    if (!job) {
        job = (async () => {
            try {
                countUpstream(`BYMA:${ticker}`, false);
                const bars = parseHistory(await fetchJson(`/historical/${kind}/${encodeURIComponent(ticker)}`), ticker);
                stored.save(kind, ticker, bars);
                const payload: HistoryPayload = { ticker, kind, updatedAt: new Date().toISOString(), bars };
                remember(id, { at: Date.now(), payload });
                return payload;
            } catch (err) {
                if (err instanceof Unavailable) remember(id, { at: Date.now(), missing: err.message });
                throw err;
            } finally {
                historyJobs.delete(id);
            }
        })();
        historyJobs.set(id, job);
    }
    try {
        return await job;
    } catch (err) {
        if (!(err instanceof Unavailable) && saved?.payload) return { ...saved.payload, stale: true };
        const local = err instanceof Unavailable ? null : stored.load(kind, ticker);
        if (local) return { ticker, kind, updatedAt: new Date(local.refreshedAt).toISOString(), stale: true, bars: local.bars };
        throw err;
    }
}

function remember(id: string, entry: { at: number; payload?: HistoryPayload; missing?: string }): void {
    histories.delete(id);
    histories.set(id, entry);
    while (histories.size > MAX_HISTORIES) histories.delete(histories.keys().next().value!);
}

// ── Vite plugin ─────────────────────────────────────────────────────────────────────────

function handler(req: IncomingMessage, res: ServerResponse): void {
    const send = (status: number, body: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(body));
    };
    const fail = (err: unknown): void => {
        if (err instanceof Unavailable) send(404, { error: err.message });
        else send(502, { error: `No se pudo consultar data912: ${err instanceof Error ? err.message : String(err)}` });
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'Método no permitido' });
    const path = (req.url ?? '').replace(/[?#].*$/, '');
    if (path === '/live') {
        getLive().then((payload) => send(200, payload), fail);
        return;
    }
    const m = /^\/history\/(stocks|cedears)\/([^/]+)$/.exec(path);
    const ticker = m ? validTicker(m[2]!) : null;
    if (!m) return send(404, { error: 'Ruta desconocida' });
    if (!ticker) return send(400, { error: 'Ticker no válido' });
    getHistory(m[1] as BymaKind, ticker).then((payload) => send(200, payload), fail);
}

/** Serves /api/byma/* from the dev server and from `vite preview`. */
export function bymaData(): Plugin {
    return {
        name: 'oc-byma-data',
        configureServer(server) {
            server.middlewares.use('/api/byma', handler);
        },
        configurePreviewServer(server) {
            server.middlewares.use('/api/byma', handler);
        },
    };
}
