// Content-Security-Policy for the app page (audit M1). Injected as the first <meta> of
// index.html by a Vite plugin, in dev (`npm run dev`) and in the build (`npm run build` /
// `npm run preview`). Only index.html gets it: public/oc-sandbox.html (the Pine sandbox) is
// served untouched and carries its own, stricter policy.
//
// connect-src lists exactly the hosts the browser talks to; macro, BYMA and Alpaca data go
// through this server (`'self'`, /api/...).
import type { Plugin } from 'vite';

/** External hosts the browser connects to (REST + WebSocket), and who needs each one. */
export const CONNECT_HOSTS: readonly string[] = [
    // Binance spot: src/market/feed.ts (snapshots + streams, with .vision and .us fallbacks) and
    // Vela's BinanceProvider (node_modules/@luxalgo/vela/dist/providers/binance.js).
    'https://api.binance.com',
    'https://data-api.binance.vision',
    'https://api.binance.us',
    'wss://stream.binance.com:9443',
    'wss://data-stream.binance.vision',
    'wss://stream.binance.us:9443',
    // Binance USDⓈ-M futures: src/market/feed.ts, src/market/binance-futures.ts, Vela's BinanceProvider.
    'https://fapi.binance.com',
    'wss://fstream.binance.com',
    // Coinbase: Vela's CoinbaseProvider (REST candles + WS) and src/market/feed.ts (WS ticker).
    'https://api.exchange.coinbase.com',
    'wss://ws-feed.exchange.coinbase.com',
    // Hyperliquid: Vela's HyperliquidProvider (REST /info + WS) and src/market/feed.ts (REST /info).
    'https://api.hyperliquid.xyz',
    'wss://api.hyperliquid.xyz',
];

/** Coin logos shown by Vela's symbol lists (node_modules/@luxalgo/vela/dist/chunk-W4EJWLEO.js). */
const IMAGE_HOSTS: readonly string[] = ['https://crypto-icons.ledger.com'];

/**
 * The policy for index.html. `devSocket` (dev only) is the origin of Vite's HMR WebSocket.
 * `style-src 'unsafe-inline'` is kept on purpose: Monaco, Vela and Vite's CSS injection create
 * <style> elements and style attributes at runtime. Scripts never get 'unsafe-inline'/'unsafe-eval'.
 */
export function buildCsp(devSocket?: string): string {
    const connect = ["'self'", ...(devSocket ? [devSocket] : []), ...CONNECT_HOSTS];
    return [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        `img-src 'self' data: blob: ${IMAGE_HOSTS.join(' ')}`,
        `connect-src ${connect.join(' ')}`,
        "worker-src 'self'",
        "frame-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'none'",
    ].join('; ');
}

export function contentSecurityPolicy(): Plugin {
    let devSocket: string | undefined;
    return {
        name: 'oc-content-security-policy',
        configResolved(config) {
            if (config.command !== 'serve') return;
            const hmr = typeof config.server.hmr === 'object' ? config.server.hmr : {};
            const host = hmr.host ?? (typeof config.server.host === 'string' ? config.server.host : 'localhost');
            const port = hmr.clientPort ?? hmr.port ?? config.server.port ?? 5173;
            devSocket = `${hmr.protocol ?? 'ws'}://${host}:${port}`;
        },
        transformIndexHtml: {
            order: 'pre',
            handler: () => [
                {
                    tag: 'meta',
                    attrs: { 'http-equiv': 'Content-Security-Policy', content: buildCsp(devSocket) },
                    injectTo: 'head-prepend',
                },
            ],
        },
    };
}
