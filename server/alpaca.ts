// Local proxy for `ALPACA:` symbols (US stocks and ETFs) backed by Alpaca Market Data Basic
// (https://alpaca.markets: free account, IEX feed, 200 REST requests per minute, one realtime
// WebSocket connection with at most 30 symbols).
//
// Runs inside the Vite server (dev and preview), like server/byma.ts. The browser asks
//   GET /api/alpaca/status                          → { configured: boolean } and nothing else
//   GET /api/alpaca/bars/<TICKER>?tf=&start=&end=&limit= → bars `[openMs, o, h, l, c, v]`, ascending
//   GET /api/alpaca/stream?symbols=AAPL,MSFT        → Server-Sent Events: the latest trade of each
//                                                     symbol at once, then live trades
// and nothing else: tickers and parameters are validated strictly and every upstream URL is
// built from a fixed template, so the browser can never make this server fetch an arbitrary
// address or reach the account endpoints.
//
// The key and the secret are read from the git-ignored `.env` by vite.config.ts and handed to
// this module only. They travel only in the request headers / auth message sent to Alpaca and
// are never written to a response, a log line or an error message (see `scrub`).
//
// Every request uses `feed=iex`: Basic only restricts SIP data in the latest 15 minutes, while
// IEX is served in real time. IEX is a single exchange, so its volume is a fraction of the total.
//
// Bars go through the local history cache (server/history.ts): 1-minute and daily bars of every
// ticker the user opens are stored in SQLite, other timeframes are aggregated from them, only
// newer bars are asked upstream, and a background backfill walks each ticker back to the
// earliest bar Alpaca returns, with the lower priority of the request budget below. Daily history
// before Alpaca's first bar (IEX starts in 2020 for most tickers) comes from Tiingo when its key
// is set (server/tiingo.ts); dates back to 1950 are accepted for it.
//
// Live prices: the browser cannot hold the key, so this server keeps ONE upstream WebSocket
// (Basic allows one connection) only while some browser listens, reference-counts the symbols
// of every listener (30 at most, Alpaca's Basic limit), reconnects with backoff and closes the
// upstream when nobody listens. The relay to the browser is Server-Sent Events on the same
// origin, so the Content-Security-Policy (`connect-src 'self'`) needs no change.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { AnswerCache } from './answer-cache.ts';
import { AlpacaCache, Busy, HISTORY_EARLY, registerAlpacaCache, historyDb, validAlpacaTicker, type Bar, type FetchPage } from './history.ts';
import { readCapped, withHostSlot } from './macro.ts';
import { tiingoFiller } from './tiingo.ts';

const REST = 'https://data.alpaca.markets';
const STREAM = 'wss://stream.data.alpaca.markets/v2/iex';
/** Upstream REST requests allowed per rolling minute (Basic allows 200). */
const BUDGET_PER_MINUTE = 150;
/** Part of that budget the background history backfill never takes (interactive priority). */
const INTERACTIVE_RESERVE = 40;
const TIMEOUT = 20_000;
const MAX_SYMBOLS = 30;
const MAX_LIMIT = 10_000;
const DEFAULT_LIMIT = 1000;
const RECENT_INTRADAY_TTL = 30_000;
const RECENT_DAILY_TTL = 5 * 60_000;
const PAST_TTL = 10 * 60_000;
const SNAPSHOT_TTL = 15_000;
const MISSING_TTL = 10 * 60_000;
const MAX_CACHED = 300;
/** Bars kept in memory over all cached answers: 300 of the default size, 30 of the largest. */
const MAX_CACHED_BARS = 300_000;
const FLUSH_EVERY = 500;
const HEARTBEAT_EVERY = 25_000;
/** The earliest `start`/`end` accepted from the browser (Tiingo's daily history reaches the 1960s). */
const EARLIEST_QUERY = Date.UTC(1950, 0, 1);

export const MISSING_KEY = 'Configurá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env (ver README) para ver acciones de EE. UU.';

/** Alpaca timeframes this proxy serves. */
const TIMEFRAMES = new Set(['1Min', '3Min', '5Min', '15Min', '30Min', '1Hour', '2Hour', '4Hour', '6Hour', '8Hour', '12Hour', '1Day', '1Week', '1Month']);

export interface AlpacaConfig {
    keyId: string;
    secretKey: string;
}

/** One US ticker as Alpaca writes it: AAPL, BRK.B, SPY… Upper case only. */
export const validTicker = validAlpacaTicker;

interface BarsPayload {
    ticker: string;
    timeframe: string;
    updatedAt: string;
    stale?: boolean;
    bars: Bar[];
}
interface Snapshot {
    price: number;
    /** Previous session's close, for the day's change. */
    prevClose: number | null;
    time: number;
}

class Unavailable extends Error {}
class NotConfigured extends Error {}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const positive = (v: unknown): number | null => {
    const n = finite(v);
    return n !== null && n > 0 ? n : null;
};

// ── The service: one per configuration ─────────────────────────────────────────────────

class AlpacaService {
    private readonly spent: number[] = [];
    private readonly bars = new AnswerCache<{ at: number; ttl: number; payload?: BarsPayload; missing?: string }>(MAX_CACHED, MAX_CACHED_BARS);
    private readonly barJobs = new Map<string, Promise<BarsPayload>>();
    private readonly snapshots = new Map<string, { at: number; snap: Snapshot | null }>();
    private readonly relay: Relay;
    /** Price history: the local SQLite cache in front of the bars endpoint (server/history.ts). */
    private readonly history: AlpacaCache;

    constructor(private readonly config: AlpacaConfig) {
        this.relay = new Relay(this);
        this.history = new AlpacaCache({
            db: historyDb,
            fetchPage: this.fetchPage,
            prehistory: tiingoFiller(),
            onInvalidate: (ticker) => {
                for (const id of [...this.bars.keys()]) if (id.startsWith(`${ticker}|`)) this.bars.delete(id);
            },
        });
        if (this.configured) {
            registerAlpacaCache(this.history);
            // Backfills left unfinished by a previous run continue shortly after start.
            setTimeout(() => this.history.resume(), 5000).unref?.();
        }
    }

    get configured(): boolean {
        return !!this.config.keyId && !!this.config.secretKey;
    }

    /** Never let the credentials reach a message, whatever an upstream error contains. */
    scrub(text: string): string {
        let out = text;
        for (const secret of [this.config.keyId, this.config.secretKey]) if (secret) out = out.split(secret).join('***');
        return out.slice(0, 200);
    }

    authMessage(): string {
        return JSON.stringify({ action: 'auth', key: this.config.keyId, secret: this.config.secretKey });
    }

    private takeBudget(background: boolean): boolean {
        const now = Date.now();
        while (this.spent.length && now - this.spent[0]! > 60_000) this.spent.shift();
        if (this.spent.length >= BUDGET_PER_MINUTE - (background ? INTERACTIVE_RESERVE : 0)) return false;
        this.spent.push(now);
        return true;
    }

    private async fetchJson(path: string, params: Record<string, string>, background = false): Promise<{ status: number; body: unknown }> {
        if (!this.configured) throw new NotConfigured(MISSING_KEY);
        const url = `${REST}${path}?${new URLSearchParams(params).toString()}`;
        if (!this.takeBudget(background)) {
            if (background) throw new Busy('budget reserved for interactive requests');
            throw new Error('se alcanzó el límite de consultas a Alpaca por minuto');
        }
        return withHostSlot(url, async () => {
            const res = await fetch(url, {
                headers: { 'APCA-API-KEY-ID': this.config.keyId, 'APCA-API-SECRET-KEY': this.config.secretKey, Accept: 'application/json' },
                signal: AbortSignal.timeout(TIMEOUT),
            });
            const text = await readCapped(res, url);
            let body: unknown = null;
            try {
                body = text ? JSON.parse(text) : null;
            } catch {
                body = null;
            }
            return { status: res.status, body };
        });
    }

    private upstreamError(status: number, body: unknown): Error {
        const msg = body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string' ? `: ${(body as { message: string }).message}` : '';
        if (status === 401 || status === 403) return new Error(`Alpaca rechazó la clave (HTTP ${status}); revisá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env`);
        return new Error(this.scrub(`HTTP ${status} de Alpaca${msg}`));
    }

    // ── Snapshots (latest trade + previous close) ──

    async getSnapshots(tickers: string[]): Promise<Map<string, Snapshot | null>> {
        const out = new Map<string, Snapshot | null>();
        const ask: string[] = [];
        for (const t of tickers) {
            const hit = this.snapshots.get(t);
            if (hit && Date.now() - hit.at < (hit.snap ? SNAPSHOT_TTL : MISSING_TTL)) out.set(t, hit.snap);
            else ask.push(t);
        }
        if (!ask.length) return out;
        const { status, body } = await this.fetchJson('/v2/stocks/snapshots', { symbols: ask.join(','), feed: 'iex' });
        if (status !== 200 || !body || typeof body !== 'object') throw this.upstreamError(status, body);
        for (const t of ask) {
            const s = (body as Record<string, { latestTrade?: { p?: unknown; t?: unknown }; prevDailyBar?: { c?: unknown }; dailyBar?: { c?: unknown } } | null>)[t];
            const price = positive(s?.latestTrade?.p) ?? positive(s?.dailyBar?.c);
            const time = typeof s?.latestTrade?.t === 'string' ? Date.parse(s.latestTrade.t) : NaN;
            const snap: Snapshot | null = price === null ? null : { price, prevClose: positive(s?.prevDailyBar?.c), time: Number.isFinite(time) ? time : Date.now() };
            this.snapshots.set(t, { at: Date.now(), snap });
            out.set(t, snap);
        }
        while (this.snapshots.size > MAX_CACHED) this.snapshots.delete(this.snapshots.keys().next().value!);
        return out;
    }

    prevClose(ticker: string): number | null {
        return this.snapshots.get(ticker)?.snap?.prevClose ?? null;
    }

    // ── Bars ──

    /** One page of `/v2/stocks/{ticker}/bars` (split-adjusted, IEX), for the history cache. */
    private readonly fetchPage: FetchPage = async (ticker, timeframe, q, background) => {
        // Alpaca has nothing before 1990 (older days come from Tiingo): never ask it for them.
        if (q.end < HISTORY_EARLY) return { bars: [], next: null };
        const params: Record<string, string> = {
            timeframe,
            start: new Date(Math.max(q.start, HISTORY_EARLY)).toISOString(),
            end: new Date(q.end).toISOString(),
            limit: String(q.limit),
            feed: 'iex',
            adjustment: 'split',
            sort: q.sort,
        };
        if (q.pageToken) params.page_token = q.pageToken;
        const { status, body } = await this.fetchJson(`/v2/stocks/${encodeURIComponent(ticker)}/bars`, params, background);
        if (status === 404 || status === 422) throw new Unavailable(`ALPACA:${ticker} no está disponible (Alpaca no tiene ese ticker)`);
        if (status !== 200 || !body || typeof body !== 'object') throw this.upstreamError(status, body);
        const { bars, next_page_token } = body as { bars?: unknown; next_page_token?: unknown };
        const out: Bar[] = [];
        for (const r of Array.isArray(bars) ? (bars as Array<Record<string, unknown>>) : []) {
            const time = typeof r?.t === 'string' ? Date.parse(r.t) : NaN;
            const [o, h, l, c] = [positive(r.o), positive(r.h), positive(r.l), positive(r.c)];
            if (!Number.isFinite(time) || o === null || h === null || l === null || c === null) continue;
            const v = finite(r.v);
            out.push([time, o, Math.max(h, o, c), Math.min(l, o, c), c, v !== null && v >= 0 ? v : 0]);
        }
        const next = typeof next_page_token === 'string' && /^[A-Za-z0-9+/=_-]{1,512}$/.test(next_page_token) ? next_page_token : null;
        return { bars: out, next };
    };

    async getBars(ticker: string, timeframe: string, start: number | null, end: number | null, limit: number): Promise<BarsPayload> {
        if (!this.configured) throw new NotConfigured(MISSING_KEY);
        const id = `${ticker}|${timeframe}|${start ?? ''}|${end ?? ''}|${limit}`;
        const saved = this.bars.get(id);
        if (saved && Date.now() - saved.at < saved.ttl) {
            if (saved.missing) throw new Unavailable(saved.missing);
            return saved.payload!;
        }
        let job = this.barJobs.get(id);
        if (!job) {
            job = (async () => {
                try {
                    const bars = await this.history.bars(ticker, timeframe, start, end, limit);
                    // No bar at all over the whole history: ask whether the ticker exists.
                    if (!bars.length && start === null) {
                        const snap = (await this.getSnapshots([ticker])).get(ticker);
                        if (!snap) throw new Unavailable(`ALPACA:${ticker} no está disponible (Alpaca no tiene ese ticker)`);
                    }
                    const payload: BarsPayload = { ticker, timeframe, updatedAt: new Date().toISOString(), bars };
                    const ttl = end !== null && end < Date.now() - 60 * 60_000 ? PAST_TTL : /Min|Hour/.test(timeframe) ? RECENT_INTRADAY_TTL : RECENT_DAILY_TTL;
                    this.remember(id, { at: Date.now(), ttl, payload });
                    return payload;
                } catch (err) {
                    if (err instanceof Unavailable) this.remember(id, { at: Date.now(), ttl: MISSING_TTL, missing: err.message });
                    throw err;
                } finally {
                    this.barJobs.delete(id);
                }
            })();
            this.barJobs.set(id, job);
        }
        try {
            return await job;
        } catch (err) {
            if (!(err instanceof Unavailable) && saved?.payload) return { ...saved.payload, stale: true };
            throw err;
        }
    }

    private remember(id: string, entry: { at: number; ttl: number; payload?: BarsPayload; missing?: string }): void {
        this.bars.set(id, entry, entry.payload?.bars.length ?? 0);
    }

    // ── HTTP ──

    handle(req: IncomingMessage, res: ServerResponse): void {
        const send = (status: number, body: unknown): void => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(JSON.stringify(body));
        };
        const fail = (err: unknown): void => {
            if (err instanceof Unavailable) send(404, { error: err.message });
            else if (err instanceof NotConfigured) send(503, { error: MISSING_KEY });
            else send(502, { error: `No se pudo consultar Alpaca: ${this.scrub(err instanceof Error ? err.message : String(err))}` });
        };
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'Método no permitido' });
        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = url.pathname;
        const q = url.searchParams;
        if (path === '/status') return send(200, { configured: this.configured });
        const m = /^\/bars\/([^/]+)$/.exec(path);
        if (!m && path !== '/stream') return send(404, { error: 'Ruta desconocida' });
        if (!this.configured) return send(503, { error: MISSING_KEY });

        if (path === '/stream') {
            // A stream only makes sense for GET: HEAD would open an SSE relay that never ends.
            if (req.method !== 'GET') return send(405, { error: 'Método no permitido' });
            const raw = q.get('symbols') ?? '';
            const symbols = raw ? raw.split(',') : [];
            if (!symbols.length || symbols.length > MAX_SYMBOLS || symbols.some((s) => !validTicker(s))) {
                return send(400, { error: `Símbolos no válidos (entre 1 y ${MAX_SYMBOLS} tickers en mayúsculas, separados por comas)` });
            }
            this.relay.attach(req, res, [...new Set(symbols)]);
            return;
        }

        let ticker: string | null = null;
        try {
            ticker = validTicker(decodeURIComponent(m![1]!));
        } catch {
            ticker = null;
        }
        if (!ticker) return send(400, { error: 'Ticker no válido' });
        const tf = q.get('tf') ?? '';
        if (!TIMEFRAMES.has(tf)) return send(400, { error: 'Temporalidad no válida' });
        const time = (name: string): number | null | undefined => {
            const v = q.get(name);
            if (v === null || v === '') return null;
            if (!/^-?\d{1,13}$/.test(v)) return undefined;
            const n = Number(v);
            return n >= EARLIEST_QUERY && n <= Date.now() + 24 * 60 * 60_000 ? n : undefined;
        };
        const start = time('start');
        const end = time('end');
        if (start === undefined || end === undefined || (start !== null && end !== null && start > end)) return send(400, { error: 'Rango de fechas no válido' });
        const rawLimit = q.get('limit');
        const limit = rawLimit === null ? DEFAULT_LIMIT : /^\d{1,5}$/.test(rawLimit) ? Number(rawLimit) : NaN;
        if (!(limit >= 1 && limit <= MAX_LIMIT)) return send(400, { error: `Límite no válido (1 a ${MAX_LIMIT})` });
        this.getBars(ticker, tf, start, end, limit).then((payload) => send(200, payload), fail);
    }
}

// ── Live relay: one upstream WebSocket, Server-Sent Events to the browsers ─────────────

interface Listener {
    res: ServerResponse;
    symbols: Set<string>;
}

type RelayState = 'connecting' | 'live' | 'error';

class Relay {
    private ws: WebSocket | null = null;
    private authed = false;
    private retry = 0;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private flushTimer: ReturnType<typeof setInterval> | null = null;
    private heartbeat: ReturnType<typeof setInterval> | null = null;
    private readonly listeners = new Set<Listener>();
    /** symbol → number of listeners that want it. */
    private readonly counts = new Map<string, number>();
    /** Trades received since the last flush: symbol → last price, time and summed size. */
    private readonly pending = new Map<string, { price: number; time: number; size: number }>();
    private state: RelayState = 'connecting';
    private message = '';

    constructor(private readonly service: AlpacaService) {}

    attach(req: IncomingMessage, res: ServerResponse, wanted: string[]): void {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 5000\n\n');
        // Alpaca Basic streams 30 symbols at most: what does not fit is refused and reported.
        const accepted: string[] = [];
        const refused: string[] = [];
        for (const s of wanted) {
            if (this.counts.has(s) || this.counts.size + accepted.filter((a) => !this.counts.has(a)).length < MAX_SYMBOLS) accepted.push(s);
            else refused.push(s);
        }
        const listener: Listener = { res, symbols: new Set(accepted) };
        this.listeners.add(listener);
        const added: string[] = [];
        for (const s of accepted) {
            const n = this.counts.get(s) ?? 0;
            this.counts.set(s, n + 1);
            if (!n) added.push(s);
        }
        if (refused.length) this.write(listener, 'limit', { refused, max: MAX_SYMBOLS });
        this.write(listener, 'state', { state: this.state, message: this.message });
        req.on('close', () => this.detach(listener));
        this.ensureTimers();
        // While a reconnect is waiting, a new browser must not bypass the backoff.
        if (!this.ws && !this.retryTimer) this.connect();
        else if (this.authed && added.length) this.sendUpstream({ action: 'subscribe', trades: added });
        void this.sendSnapshots(listener, accepted);
    }

    private detach(listener: Listener): void {
        if (!this.listeners.delete(listener)) return;
        const removed: string[] = [];
        for (const s of listener.symbols) {
            const n = (this.counts.get(s) ?? 1) - 1;
            if (n > 0) this.counts.set(s, n);
            else {
                this.counts.delete(s);
                this.pending.delete(s);
                removed.push(s);
            }
        }
        if (!this.listeners.size) return this.shutdown();
        if (this.authed && removed.length) this.sendUpstream({ action: 'unsubscribe', trades: removed });
    }

    /** The latest trade of each new symbol, so a price shows even with the market closed. */
    private async sendSnapshots(listener: Listener, symbols: string[]): Promise<void> {
        try {
            const snaps = await this.service.getSnapshots(symbols);
            for (const [symbol, snap] of snaps) {
                if (!snap || !this.listeners.has(listener)) continue;
                this.write(listener, 'quote', { symbol, price: snap.price, changePct: snap.prevClose ? ((snap.price - snap.prevClose) / snap.prevClose) * 100 : null, time: snap.time, size: 0, snapshot: true });
            }
        } catch {
            /* live trades still arrive; the snapshot was only a head start */
        }
    }

    private write(listener: Listener, event: string, data: unknown): void {
        listener.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }

    private broadcast(event: string, data: unknown): void {
        for (const l of this.listeners) this.write(l, event, data);
    }

    private setState(state: RelayState, message = ''): void {
        if (this.state === state && this.message === message) return;
        this.state = state;
        this.message = message;
        this.broadcast('state', { state, message });
    }

    private ensureTimers(): void {
        this.flushTimer ??= setInterval(() => this.flush(), FLUSH_EVERY);
        this.heartbeat ??= setInterval(() => {
            for (const l of this.listeners) l.res.write(': ping\n\n');
        }, HEARTBEAT_EVERY);
    }

    private flush(): void {
        if (!this.pending.size) return;
        const batch = [...this.pending];
        this.pending.clear();
        for (const [symbol, t] of batch) {
            const prev = this.service.prevClose(symbol);
            const data = { symbol, price: t.price, changePct: prev ? ((t.price - prev) / prev) * 100 : null, time: t.time, size: t.size };
            for (const l of this.listeners) if (l.symbols.has(symbol)) this.write(l, 'quote', data);
        }
    }

    private sendUpstream(msg: unknown): void {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    }

    private connect(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.authed = false;
        this.setState('connecting');
        let ws: WebSocket;
        try {
            ws = new WebSocket(STREAM);
        } catch (err) {
            this.setState('error', this.service.scrub(err instanceof Error ? err.message : String(err)));
            return this.scheduleReconnect();
        }
        this.ws = ws;
        ws.onmessage = (e) => {
            if (this.ws !== ws || typeof e.data !== 'string') return;
            let msgs: unknown;
            try {
                msgs = JSON.parse(e.data);
            } catch {
                return;
            }
            for (const m of Array.isArray(msgs) ? (msgs as Array<Record<string, unknown>>) : []) this.onUpstream(ws, m);
        };
        ws.onclose = () => {
            if (this.ws !== ws) return;
            this.ws = null;
            this.authed = false;
            if (!this.listeners.size) return;
            if (this.state !== 'error') this.setState('error', 'Conexión con Alpaca cerrada; reconectando');
            this.scheduleReconnect();
        };
        ws.onerror = () => undefined; // onclose follows and handles the retry
    }

    private onUpstream(ws: WebSocket, m: Record<string, unknown>): void {
        if (m.T === 'success' && m.msg === 'connected') ws.send(this.service.authMessage());
        else if (m.T === 'success' && m.msg === 'authenticated') {
            this.authed = true;
            this.retry = 0;
            this.setState('live');
            if (this.counts.size) this.sendUpstream({ action: 'subscribe', trades: [...this.counts.keys()] });
        } else if (m.T === 'error') {
            const code = finite(m.code);
            const why =
                code === 402 || code === 401
                    ? 'Alpaca rechazó la clave; revisá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env'
                    : code === 406
                      ? 'Alpaca Basic permite una sola conexión en vivo por cuenta y ya hay otra abierta'
                      : code === 405
                        ? `Alpaca Basic permite ${MAX_SYMBOLS} símbolos en vivo como máximo`
                        : this.service.scrub(`Alpaca respondió un error${typeof m.msg === 'string' ? `: ${m.msg}` : ''}`);
            this.setState('error', why);
            if (code !== 405) ws.close();
        } else if (m.T === 't' && typeof m.S === 'string') {
            const price = positive(m.p);
            if (price === null || !this.counts.has(m.S)) return;
            const time = typeof m.t === 'string' ? Date.parse(m.t) : NaN;
            const size = finite(m.s) ?? 0;
            const prev = this.pending.get(m.S);
            this.pending.set(m.S, { price, time: Number.isFinite(time) ? time : Date.now(), size: (prev?.size ?? 0) + Math.max(0, size) });
        }
    }

    private scheduleReconnect(): void {
        if (this.retryTimer || !this.listeners.size) return;
        const delay = Math.min(60_000, 1000 * 2 ** this.retry++);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (this.listeners.size && !this.ws) this.connect();
        }, delay);
    }

    /** Nobody listens: close the upstream and stop every timer. */
    private shutdown(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        if (this.flushTimer) clearInterval(this.flushTimer);
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.retryTimer = this.flushTimer = this.heartbeat = null;
        this.pending.clear();
        this.counts.clear();
        this.retry = 0;
        const ws = this.ws;
        this.ws = null;
        this.authed = false;
        this.state = 'connecting';
        this.message = '';
        ws?.close();
    }
}

// ── Vite plugin ─────────────────────────────────────────────────────────────────────────

/** The request handler for /api/alpaca/* (paths relative to that mount point). */
export function alpacaHandler(config: AlpacaConfig): (req: IncomingMessage, res: ServerResponse) => void {
    const service = new AlpacaService(config);
    return (req, res) => service.handle(req, res);
}

/** Serves /api/alpaca/* from the dev server and from `vite preview`. */
export function alpacaData(config: AlpacaConfig): Plugin {
    const handler = alpacaHandler(config);
    return {
        name: 'oc-alpaca-data',
        configureServer(server) {
            server.middlewares.use('/api/alpaca', handler);
        },
        configurePreviewServer(server) {
            server.middlewares.use('/api/alpaca', handler);
        },
    };
}
