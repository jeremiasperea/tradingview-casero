// Real-time quotes for the watchlist and the price alerts, straight from the exchanges' public
// endpoints (no API keys): Binance spot and USDⓈ-M futures (WebSocket miniTicker streams),
// Coinbase Exchange (WebSocket ticker channel) and Hyperliquid (REST `metaAndAssetCtxs`
// polling, one request per dex in use), BYMA (data912's live panels through the local server,
// src/market/byma.ts) and Alpaca (US stocks: the local server's relay of Alpaca's IEX stream,
// src/market/alpaca.ts). Each source reconnects with exponential backoff.
import { Emitter } from '../app/storage';
import { alpacaStatus, alpacaTicker, onAlpacaConfig, onAlpacaState, watchQuotes } from './alpaca';
import { bymaTicker, onBymaState, watchLive } from './byma';

export interface Quote {
    symbol: string;
    price: number;
    /** 24 h change in percent (exchange's rolling 24 h; Hyperliquid: vs previous day price). */
    changePct: number | null;
    time: number;
}

export type SourceId = 'binance' | 'binance-futures' | 'coinbase' | 'hyperliquid' | 'byma' | 'alpaca';
export type SourceState = 'idle' | 'connecting' | 'live' | 'error';

export const quotes = new Map<string, Quote>();
export const quoteChanged = new Emitter<Quote>();
export const sourceChanged = new Emitter<void>();
const states: Record<SourceId, SourceState> = { binance: 'idle', 'binance-futures': 'idle', coinbase: 'idle', hyperliquid: 'idle', byma: 'idle', alpaca: 'idle' };
export const sourceStates = (): Readonly<Record<SourceId, SourceState>> => states;

function setState(id: SourceId, s: SourceState): void {
    if (states[id] === s) return;
    states[id] = s;
    sourceChanged.emit();
}

interface Parsed {
    source: SourceId;
    /** Exchange-side id: btcusdt / BTC-USD / HYPE / xyz:GOLD */
    key: string;
    dex?: string;
}

/** One spelling per symbol: upper-case provider prefix, ticker as the provider writes it. */
export function normalizeSymbol(symbol: string): string {
    const m = /^([A-Za-z]+):(.+)$/.exec(symbol.trim());
    if (!m) return symbol.trim();
    const provider = m[1]!.toUpperCase();
    const ticker = provider === 'HYPERLIQUID' ? m[2]! : m[2]!.toUpperCase();
    return `${provider}:${ticker}`;
}

/** `BINANCE:BTCUSDT`, `BINANCE:BTCUSDT.P`, `COINBASE:BTC-USD`, `HYPERLIQUID:HYPE`, `HYPERLIQUID:xyz:GOLD`. */
export function parseSymbol(symbol: string): Parsed | null {
    const m = /^([A-Za-z]+):(.+)$/.exec(symbol.trim());
    if (!m) return null;
    const provider = m[1]!.toLowerCase();
    const ticker = m[2]!;
    if (provider === 'binance') {
        return ticker.toUpperCase().endsWith('.P') ? { source: 'binance-futures', key: ticker.slice(0, -2).toLowerCase() } : { source: 'binance', key: ticker.toLowerCase() };
    }
    if (provider === 'coinbase') return { source: 'coinbase', key: ticker.toUpperCase() };
    if (provider === 'hyperliquid') {
        if (ticker.includes('/')) return null; // spot pairs: not polled
        const dex = ticker.includes(':') ? ticker.split(':')[0]! : '';
        return { source: 'hyperliquid', key: ticker, dex };
    }
    return null;
}

function publish(symbol: string, price: number, changePct: number | null): void {
    if (!Number.isFinite(price)) return;
    const q: Quote = { symbol, price, changePct: changePct !== null && Number.isFinite(changePct) ? changePct : null, time: Date.now() };
    quotes.set(symbol, q);
    quoteChanged.emit(q);
}

// ── WebSocket sources (Binance spot/futures, Coinbase) ────────────────────────────────

abstract class SocketSource {
    protected ws: WebSocket | null = null;
    protected wanted = new Map<string, Set<string>>(); // exchange key → app symbols
    private retry = 0;
    private timer = 0;
    private urlIndex = 0;
    constructor(protected readonly id: SourceId, private readonly urls: string[]) {}

    setSymbols(entries: Array<[string, string]>): void {
        const next = new Map<string, Set<string>>();
        for (const [key, symbol] of entries) {
            if (!next.has(key)) next.set(key, new Set());
            next.get(key)!.add(symbol);
        }
        const before = new Set(this.wanted.keys());
        this.wanted = next;
        const after = new Set(next.keys());
        if (after.size === 0) {
            this.close();
            setState(this.id, 'idle');
            return;
        }
        if (!this.ws) return this.connect();
        if (this.ws.readyState !== WebSocket.OPEN) return;
        const added = [...after].filter((k) => !before.has(k));
        const removed = [...before].filter((k) => !after.has(k));
        if (added.length) this.subscribe(added);
        if (removed.length) this.unsubscribe(removed);
    }

    private connect(): void {
        window.clearTimeout(this.timer);
        setState(this.id, 'connecting');
        const ws = new WebSocket(this.urls[this.urlIndex % this.urls.length]!);
        this.ws = ws;
        ws.onopen = () => {
            this.retry = 0;
            setState(this.id, 'live');
            this.subscribe([...this.wanted.keys()]);
        };
        ws.onmessage = (e) => {
            try {
                this.onMessage(JSON.parse(String(e.data)));
            } catch {
                /* ignore malformed frames */
            }
        };
        ws.onerror = () => setState(this.id, 'error');
        ws.onclose = () => {
            if (this.ws !== ws) return;
            this.ws = null;
            if (this.wanted.size === 0) return;
            setState(this.id, 'error');
            this.urlIndex++; // alternate endpoints (e.g. binance.us when binance.com is blocked)
            const delay = Math.min(30_000, 1000 * 2 ** this.retry++);
            this.timer = window.setTimeout(() => this.connect(), delay);
        };
    }

    private close(): void {
        const ws = this.ws;
        this.ws = null;
        ws?.close();
    }

    protected send(msg: unknown): void {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    }

    protected symbolsOf(key: string): string[] {
        return [...(this.wanted.get(key) ?? [])];
    }

    protected abstract subscribe(keys: string[]): void;
    protected abstract unsubscribe(keys: string[]): void;
    protected abstract onMessage(msg: unknown): void;
}

class BinanceSource extends SocketSource {
    private reqId = 1;
    constructor(id: SourceId, urls: string[], private readonly snapshotUrls: (keys: string[]) => string[]) {
        super(id, urls);
    }
    protected subscribe(keys: string[]): void {
        for (let i = 0; i < keys.length; i += 100) {
            const chunk = keys.slice(i, i + 100);
            this.send({ method: 'SUBSCRIBE', params: chunk.map((k) => `${k}@miniTicker`), id: this.reqId++ });
            void this.snapshot(chunk);
        }
    }
    /** miniTicker only pushes when a pair trades, so a quiet one would show no price until its next
     *  trade: read the current 24 h ticker once over REST when it is subscribed. */
    private async snapshot(keys: string[]): Promise<void> {
        const asked = Date.now();
        for (const url of this.snapshotUrls(keys)) {
            try {
                const res = await fetch(url);
                if (!res.ok) continue;
                const rows = (await res.json()) as Array<{ symbol?: string; lastPrice?: string; openPrice?: string }>;
                for (const r of rows) {
                    for (const sym of r.symbol ? this.symbolsOf(r.symbol.toLowerCase()) : []) {
                        if ((quotes.get(sym)?.time ?? 0) >= asked) continue; // a live update already arrived
                        const price = Number(r.lastPrice);
                        const open = Number(r.openPrice);
                        publish(sym, price, open ? ((price - open) / open) * 100 : null);
                    }
                }
                return;
            } catch {
                /* try the next endpoint */
            }
        }
    }
    protected unsubscribe(keys: string[]): void {
        this.send({ method: 'UNSUBSCRIBE', params: keys.map((k) => `${k}@miniTicker`), id: this.reqId++ });
    }
    protected onMessage(msg: unknown): void {
        const m = msg as { e?: string; s?: string; c?: string; o?: string };
        if (m.e !== '24hrMiniTicker' || !m.s) return;
        const price = Number(m.c);
        const open = Number(m.o);
        for (const sym of this.symbolsOf(m.s.toLowerCase())) publish(sym, price, open ? ((price - open) / open) * 100 : null);
    }
}

class CoinbaseSource extends SocketSource {
    protected subscribe(keys: string[]): void {
        this.send({ type: 'subscribe', product_ids: keys, channels: ['ticker'] });
    }
    protected unsubscribe(keys: string[]): void {
        this.send({ type: 'unsubscribe', product_ids: keys, channels: ['ticker'] });
    }
    protected onMessage(msg: unknown): void {
        const m = msg as { type?: string; product_id?: string; price?: string; open_24h?: string };
        if (m.type !== 'ticker' || !m.product_id) return;
        const price = Number(m.price);
        const open = Number(m.open_24h);
        for (const sym of this.symbolsOf(m.product_id)) publish(sym, price, open ? ((price - open) / open) * 100 : null);
    }
}

// ── Hyperliquid (REST polling) ──────────────────────────────────────────────────────────

class HyperliquidSource {
    private wanted = new Map<string, Map<string, Set<string>>>(); // dex → coin → symbols
    private timer = 0;
    private failures = 0;
    private running = false;

    setSymbols(entries: Array<[string, string, string]>): void {
        const next = new Map<string, Map<string, Set<string>>>();
        for (const [dex, coin, symbol] of entries) {
            if (!next.has(dex)) next.set(dex, new Map());
            const coins = next.get(dex)!;
            if (!coins.has(coin)) coins.set(coin, new Set());
            coins.get(coin)!.add(symbol);
        }
        this.wanted = next;
        if (next.size === 0) {
            window.clearTimeout(this.timer);
            this.running = false;
            setState('hyperliquid', 'idle');
        } else if (!this.running) {
            this.running = true;
            setState('hyperliquid', 'connecting');
            void this.poll();
        }
    }

    private async poll(): Promise<void> {
        if (!this.running) return;
        try {
            for (const [dex, coins] of this.wanted) {
                const res = await fetch('https://api.hyperliquid.xyz/info', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' }),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const [meta, ctxs] = (await res.json()) as [{ universe: Array<{ name: string }> }, Array<{ markPx?: string; midPx?: string | null; prevDayPx?: string }>];
                meta.universe.forEach((u, i) => {
                    const symbols = coins.get(u.name);
                    const c = ctxs[i];
                    if (!symbols || !c) return;
                    const price = Number(c.midPx ?? c.markPx);
                    const prev = Number(c.prevDayPx);
                    for (const s of symbols) publish(s, price, prev ? ((price - prev) / prev) * 100 : null);
                });
            }
            this.failures = 0;
            setState('hyperliquid', 'live');
        } catch {
            this.failures++;
            setState('hyperliquid', 'error');
        }
        const delay = this.failures ? Math.min(60_000, 5000 * 2 ** this.failures) : 5000;
        this.timer = window.setTimeout(() => void this.poll(), delay);
    }
}

const spotSnapshot = (keys: string[]): string[] => {
    const query = `ticker/24hr?type=MINI&symbols=${encodeURIComponent(JSON.stringify(keys.map((k) => k.toUpperCase())))}`;
    return ['https://api.binance.com/api/v3/', 'https://data-api.binance.vision/api/v3/', 'https://api.binance.us/api/v3/'].map((base) => base + query);
};
const binance = new BinanceSource('binance', ['wss://stream.binance.com:9443/ws', 'wss://data-stream.binance.vision/ws', 'wss://stream.binance.us:9443/ws'], spotSnapshot);
// Binance serves futures market streams under /market/ws; the legacy /ws path connects but stays silent.
// Its REST ticker has no multi-symbol filter: one request returns every perpetual.
const binanceFutures = new BinanceSource('binance-futures', ['wss://fstream.binance.com/market/ws'], () => ['https://fapi.binance.com/fapi/v1/ticker/24hr']);
const coinbase = new CoinbaseSource('coinbase', ['wss://ws-feed.exchange.coinbase.com']);
const hyperliquid = new HyperliquidSource();

// ── BYMA (data912 snapshots, polled by src/market/byma.ts) ──────────────────────────────

onBymaState((s) => setState('byma', s));
let bymaWanted = new Map<string, string[]>(); // ticker → app symbols
let stopByma: (() => void) | null = null;

function setByma(entries: Array<[string, string]>): void {
    const next = new Map<string, string[]>();
    for (const [ticker, symbol] of entries) next.set(ticker, [...(next.get(ticker) ?? []), symbol]);
    bymaWanted = next;
    if (!next.size) {
        stopByma?.();
        stopByma = null;
    } else {
        stopByma ??= watchLive((snap) => {
            for (const [ticker, symbols] of bymaWanted) {
                const row = snap.rows.get(ticker);
                if (row?.price != null) for (const s of symbols) publish(s, row.price, row.changePct);
            }
        });
    }
}

// ── Alpaca (US stocks: IEX trades relayed by the local server, src/market/alpaca.ts) ──────

onAlpacaState((s) => setState('alpaca', s));
// Without a key the source stays idle; listeners (the watchlist's note) learn it here.
onAlpacaConfig(() => sourceChanged.emit());
let alpacaKey = '';
let stopAlpaca: (() => void) | null = null;

function setAlpaca(entries: Array<[string, string]>): void {
    const symbols = new Map<string, string[]>(); // ticker → app symbols
    for (const [ticker, symbol] of entries) symbols.set(ticker, [...(symbols.get(ticker) ?? []), symbol]);
    const key = [...symbols.keys()].sort().join(',');
    if (key === alpacaKey) return;
    alpacaKey = key;
    stopAlpaca?.();
    stopAlpaca = null;
    if (!symbols.size) return;
    void alpacaStatus().catch(() => undefined);
    stopAlpaca = watchQuotes(symbols.keys(), (q) => {
        for (const s of symbols.get(q.symbol) ?? []) publish(s, q.price, q.changePct);
    });
}

const demands = new Map<string, Set<string>>(); // consumer → symbols

/** Declare which symbols a consumer (watchlist, alerts…) needs; the union is streamed. */
export function demand(consumer: string, symbols: Iterable<string>): void {
    demands.set(consumer, new Set(symbols));
    const all = new Set<string>();
    for (const set of demands.values()) for (const s of set) all.add(s);
    const b: Array<[string, string]> = [];
    const bf: Array<[string, string]> = [];
    const cb: Array<[string, string]> = [];
    const hl: Array<[string, string, string]> = [];
    const by: Array<[string, string]> = [];
    const al: Array<[string, string]> = [];
    for (const sym of all) {
        const ticker = bymaTicker(sym);
        if (ticker) {
            by.push([ticker, sym]);
            continue;
        }
        const us = alpacaTicker(sym);
        if (us) {
            al.push([us, sym]);
            continue;
        }
        const p = parseSymbol(sym);
        if (!p) continue;
        if (p.source === 'binance') b.push([p.key, sym]);
        else if (p.source === 'binance-futures') bf.push([p.key, sym]);
        else if (p.source === 'coinbase') cb.push([p.key, sym]);
        else if (p.source === 'hyperliquid') hl.push([p.dex ?? '', p.key, sym]);
    }
    setByma(by);
    setAlpaca(al);
    binance.setSymbols(b);
    binanceFutures.setSymbols(bf);
    coinbase.setSymbols(cb);
    hyperliquid.setSymbols(hl);
}

/** Feed a quote from the chart's own live bars (the chart symbol is always fresh). */
export function publishFromChart(symbol: string, price: number): void {
    const prev = quotes.get(symbol);
    publish(symbol, price, prev?.changePct ?? null);
}
