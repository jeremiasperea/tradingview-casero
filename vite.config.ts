import { defineConfig, loadEnv, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { alpacaData } from './server/alpaca.ts';
import { bymaData } from './server/byma.ts';
import { contentSecurityPolicy } from './server/csp.ts';
import { historyData } from './server/history.ts';
import { macroData } from './server/macro.ts';
import { configureTiingo } from './server/tiingo.ts';

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };

/**
 * Decodes the body of a JavaScript string literal without executing it. Template literals with
 * `${` interpolation and malformed escapes are rejected.
 */
function decodeStringLiteral(body: string, quote: string): string {
    if (quote === '`' && body.includes('${')) throw new Error('worker_default template literal has interpolation');
    let out = '';
    for (let i = 0; i < body.length; i++) {
        const ch = body[i]!;
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        const next = body[++i];
        if (next === undefined) throw new Error('worker_default literal ends with a backslash');
        if (next in SIMPLE_ESCAPES && !(next === '0' && /[0-9]/.test(body[i + 1] ?? ''))) out += SIMPLE_ESCAPES[next];
        else if (next === 'x') {
            const hex = body.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('bad \\x escape in worker_default');
            out += String.fromCharCode(parseInt(hex, 16));
            i += 2;
        } else if (next === 'u') {
            const braced = body[i + 1] === '{' ? /^\{([0-9a-fA-F]{1,6})\}/.exec(body.slice(i + 1)) : null;
            const hex = braced ? braced[1]! : body.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]+$/.test(hex) || (!braced && hex.length !== 4)) throw new Error('bad \\u escape in worker_default');
            out += String.fromCodePoint(parseInt(hex, 16));
            i += braced ? braced[0].length : 4;
        } else if (next === '\r') {
            if (body[i + 1] === '\n') i++;
        } else if (next === '\n' || next === '\u2028' || next === '\u2029') {
            // line continuation: contributes nothing
        } else if (/[0-9]/.test(next)) throw new Error('legacy octal escape in worker_default');
        else out += next;
    }
    return out;
}

// Versions are read from the INSTALLED packages, so the UI (and the "Adaptar con IA"
// prompt) always reports what really runs, never a hard-coded guess.
const readVersion = (relPath: string): string =>
    JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8')).version as string;
const versionOf = (pkg: string): string => readVersion(`./node_modules/${pkg}/package.json`);

/**
 * `virtual:vela-pinets-worker` — the OFFICIAL @luxalgo/vela-pinets worker script, unmodified.
 * PineWorkerEngine keeps it as a private string constant (`worker_default`) that it would
 * start as a same-origin Blob worker; the app starts that same code inside a sandboxed
 * iframe instead (see src/pine/sandbox.ts), through the engine's `createWorker` option.
 * The string literal is read from the installed dist file and decoded (never evaluated) by
 * decodeStringLiteral, so the bytes are exactly the ones the package ships.
 */
function velaPinetsWorker(): Plugin {
    const VIRTUAL = 'virtual:vela-pinets-worker';
    const RESOLVED = '\0' + VIRTUAL;
    const dist = fileURLToPath(new URL('./node_modules/@luxalgo/vela-pinets/dist/index.js', import.meta.url));
    const extract = (): string => {
        const src = readFileSync(dist, 'utf8');
        const marker = 'var worker_default = ';
        const at = src.indexOf(marker);
        if (at < 0) throw new Error(`worker_default not found in ${dist}`);
        const start = at + marker.length;
        const quote = src[start];
        if (quote !== "'" && quote !== '"' && quote !== '`') throw new Error('worker_default is not a string literal');
        let i = start + 1;
        while (i < src.length && src[i] !== quote) i += src[i] === '\\' ? 2 : 1;
        const code = decodeStringLiteral(src.slice(start + 1, i), quote);
        if (typeof code !== 'string' || code.length < 10_000) throw new Error('worker_default literal looks wrong');
        return code;
    };
    let cached: string | null = null;
    return {
        name: 'oc-vela-pinets-worker',
        resolveId(id) {
            return id === VIRTUAL ? RESOLVED : undefined;
        },
        load(id) {
            if (id !== RESOLVED) return undefined;
            cached ??= extract();
            return `export default ${JSON.stringify(cached)};`;
        },
    };
}

export default defineConfig(({ mode }) => {
    // Alpaca's key and secret: read here, on the server, from the git-ignored .env (a variable
    // already set in the process environment wins, even when empty). Only the ALPACA_ prefix is
    // loaded and only these two values reach server/alpaca.ts; without the VITE_ prefix Vite
    // never exposes them to the browser bundle (import.meta.env).
    // Tiingo's token (TIINGO_API_KEY, optional) follows the same rule: loaded here and handed only to
    // server/tiingo.ts, which sends it in a request header and never writes it anywhere else.
    const env = loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), ['ALPACA_', 'TIINGO_']);
    const alpaca = { keyId: env.ALPACA_KEY_ID?.trim() ?? '', secretKey: env.ALPACA_SECRET_KEY?.trim() ?? '' };
    configureTiingo({ apiKey: env.TIINGO_API_KEY?.trim() ?? '' });
    return {
        // macroData: M2 and exchange rates for ECONOMICS:/FX:/FX_IDC: symbols (server/macro.ts).
        // bymaData: Argentine stocks and CEDEARs for BYMA: symbols, via data912 (server/byma.ts).
        // alpacaData: US stocks and ETFs for ALPACA: symbols, via Alpaca Basic (server/alpaca.ts);
        //   daily history before Alpaca's first bar comes from Tiingo when its key is set (server/tiingo.ts).
        // historyData: local SQLite price-history cache (.cache/history.sqlite) and its status route
        //   /api/history/status, used by the BYMA and ALPACA proxies (server/history.ts).
        // contentSecurityPolicy: strict CSP <meta> for index.html, dev and build (server/csp.ts).
        plugins: [velaPinetsWorker(), historyData(), macroData(), bymaData(), alpacaData(alpaca), contentSecurityPolicy()],
        define: {
            __APP_VERSION__: JSON.stringify(readVersion('./package.json')),
            __PINETS_VERSION__: JSON.stringify(versionOf('pinets')),
            __VELA_VERSION__: JSON.stringify(versionOf('@luxalgo/vela')),
            __VELA_PINETS_VERSION__: JSON.stringify(versionOf('@luxalgo/vela-pinets')),
            __MONACO_VERSION__: JSON.stringify(versionOf('monaco-editor')),
        },
        server: { port: 5173, strictPort: true, host: '127.0.0.1' },
        preview: { port: 5173, strictPort: true, host: '127.0.0.1' },
        worker: { format: 'es' },
        build: { target: 'es2022', chunkSizeWarningLimit: 12000, sourcemap: false },
    };
});
