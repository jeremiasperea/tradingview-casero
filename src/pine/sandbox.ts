// Isolated execution unit for every user script (Pine Script and PineTS JavaScript).
//
// The official, unmodified @luxalgo/vela-pinets worker code (extracted at build time by the
// `virtual:vela-pinets-worker` Vite plugin) runs as a Web Worker started INSIDE a sandboxed
// iframe. What a script can reach from there:
//   - no app storage, cookies or DOM: the iframe has an opaque origin (sandbox without
//     `allow-same-origin`) and the worker inherits it;
//   - no network: the iframe's CSP is `connect-src 'none'` (inherited by the blob worker), and
//     PRELUDE also removes fetch/XHR/WebSocket/storage APIs inside the worker;
//   - only the vela-pinets worker protocol to the main thread (bars in, models out);
//     `request.security` data is fetched by the main thread's data providers, as usual.
// A heartbeat detects a script stuck in a loop and kills the unit; `stopScripts()` does it on
// demand (the editor's «Detener» button). Passed to PineWorkerEngine through its documented
// `createWorker` option, so the engine itself is untouched. Macro symbols cross the relay in a
// form PineTS does not cut (src/pine/macro-alias.ts).
import { fromWorkerMessage, toWorkerMessage } from './macro-alias';

export type SandboxLanguage = 'pine' | 'pinets-js';

interface WorkerLike {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    terminate(): void;
}

type Msg = { kind?: string; reqId?: number; sessionId?: number };

/** A run that blocks the worker longer than this is considered stuck. */
export const HUNG_MS = 25_000;
const BOOT_MS = 30_000;
/** A worker sending more messages than this within one second is flooding the app and is killed. */
export const MAX_MSGS_PER_SEC = 2_000;

const CSP = [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' blob:",
    'worker-src blob:',
    "connect-src 'none'",
    "img-src 'none'",
    "style-src 'none'",
    "font-src 'none'",
    "form-action 'none'",
].join('; ');

// Runs first inside the worker: strips network/storage/nested-worker capabilities and answers
// the relay's heartbeat (consumed here, never seen by the vela-pinets worker code).
const PRELUDE = `(() => {
  'use strict';
  const scope = self;
  const names = ['fetch','XMLHttpRequest','WebSocket','EventSource','WebTransport','importScripts','Worker','SharedWorker','BroadcastChannel','indexedDB','caches','Request','Response'];
  const blocked = (name) => function blockedCapability() { throw new Error('"' + name + '" está deshabilitado en el entorno aislado de scripts.'); };
  for (let p = Object.getPrototypeOf(scope); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const n of names) { if (Object.prototype.hasOwnProperty.call(p, n)) { try { delete p[n]; } catch (e) {} } }
  }
  for (const n of names) { try { Object.defineProperty(scope, n, { value: blocked(n), configurable: false, writable: false, enumerable: false }); } catch (e) {} }
  try { const nav = scope.navigator; for (const k of ['storage', 'locks', 'serviceWorker']) Object.defineProperty(nav, k, { get: () => undefined, configurable: false }); } catch (e) {}
  const post = scope.postMessage.bind(scope);
  scope.addEventListener('message', (e) => {
    const d = e.data;
    if (d && typeof d === 'object' && '__ocPing' in d) { e.stopImmediatePropagation(); post({ __ocPong: d.__ocPing }); }
  });
})();
`;
const SUFFIX = `\n;self.postMessage({ __ocBooted: true });\n`;

// Runs in the iframe: boots the worker from the code the parent sends, relays messages both
// ways and watches the heartbeat. Only messages from `parent` are accepted.
const RELAY = `
let worker = null, booted = false, bootAt = 0, lastPong = 0, seq = 0, timer = 0, winStart = 0, winCount = 0;
const queue = [];
const toParent = (m) => parent.postMessage(m, '*');
const fail = (kind, message) => { clearInterval(timer); if (worker) worker.terminate(); worker = null; toParent({ __oc: kind, message }); };
addEventListener('message', (e) => {
  if (e.source !== parent) return;
  const m = e.data || {};
  if (m.__oc === 'boot') {
    try {
      const url = URL.createObjectURL(new Blob([m.code], { type: 'text/javascript' }));
      worker = new Worker(url);
      bootAt = Date.now(); lastPong = bootAt;
      worker.onmessage = (ev) => {
        const d = ev.data;
        if (d && typeof d === 'object') {
          if ('__ocPong' in d) { lastPong = Date.now(); return; }
          if ('__ocBooted' in d) { booted = true; lastPong = Date.now(); toParent({ __oc: 'booted' }); return; }
        }
        const now = Date.now();
        if (now - winStart >= 1000) { winStart = now; winCount = 0; }
        if (++winCount > ${MAX_MSGS_PER_SEC}) return fail('flood', '');
        toParent({ __oc: 'from-worker', data: d });
      };
      worker.onerror = (ev) => {
        const msg = String((ev && ev.message) || 'Error en el worker');
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!booted) fail('boot-failed', msg); else toParent({ __oc: 'worker-warning', message: msg });
      };
      for (const q of queue.splice(0)) worker.postMessage(q);
      timer = setInterval(() => {
        if (!worker) return;
        const now = Date.now();
        if (!booted && now - bootAt > ${BOOT_MS}) return fail('boot-failed', 'el motor no terminó de iniciar');
        if (booted && now - lastPong > ${HUNG_MS}) return fail('hung', '');
        worker.postMessage({ __ocPing: ++seq });
      }, 1000);
    } catch (err) {
      fail('boot-failed', String(err && err.message ? err.message : err));
    }
    return;
  }
  if (m.__oc === 'to-worker') { if (worker) worker.postMessage(m.data); else queue.push(m.data); }
});
toParent({ __oc: 'ready' });
`;

let workerCode: Promise<string> | null = null;
function loadWorkerCode(): Promise<string> {
    workerCode ??= import('virtual:vela-pinets-worker').then((m) => PRELUDE + m.default + SUFFIX);
    return workerCode;
}

const units = new Set<SandboxedWorker>();

/**
 * Kill the running units of one language (or all): every script they were running reports
 * `reason` as its error and the next run boots a fresh unit. Returns how many were killed.
 */
export function stopScripts(language?: SandboxLanguage, reason = 'Ejecución detenida por el usuario.'): number {
    let n = 0;
    for (const u of units) if ((!language || u.language === language) && u.kill(reason)) n++;
    return n;
}

class SandboxedWorker implements WorkerLike {
    private iframe: HTMLIFrameElement | null = null;
    private booted = false;
    private queue: unknown[] = [];
    private listeners: Array<(event: { data: unknown }) => void> = [];
    private readonly prepares = new Set<number>();
    private readonly contexts = new Set<number>();
    private readonly sessions = new Set<number>();
    private terminated = false;
    private readonly onWindowMessage = (e: MessageEvent): void => {
        if (!this.iframe || e.source !== this.iframe.contentWindow) return;
        const m = (e.data ?? {}) as { __oc?: string; data?: unknown; message?: string };
        switch (m.__oc) {
            case 'ready':
                void loadWorkerCode().then(
                    (code) => this.iframe?.contentWindow?.postMessage({ __oc: 'boot', code }, '*'),
                    (err: unknown) => this.failAll(`No se pudo cargar el motor de scripts: ${err instanceof Error ? err.message : String(err)}`),
                );
                return;
            case 'booted':
                this.booted = true;
                for (const q of this.queue.splice(0)) this.iframe?.contentWindow?.postMessage({ __oc: 'to-worker', data: q }, '*');
                return;
            case 'from-worker': {
                const data = fromWorkerMessage(m.data);
                this.track(data as Msg, 'in');
                this.dispatch(data);
                return;
            }
            case 'worker-warning':
                console.warn(`[sandbox:${this.language}]`, m.message);
                return;
            case 'boot-failed':
                this.failAll(`No se pudo iniciar el entorno aislado de scripts: ${m.message ?? 'error desconocido'}`);
                return;
            case 'hung':
                this.failAll(`El script estuvo bloqueado más de ${HUNG_MS / 1000} s (¿un bucle infinito?) y se detuvo.`);
                return;
            case 'flood':
                this.failAll(`El script envió demasiados mensajes (más de ${MAX_MSGS_PER_SEC} por segundo) y se detuvo.`);
                return;
        }
    };

    constructor(readonly language: SandboxLanguage) {
        units.add(this);
    }

    postMessage(original: unknown): void {
        if (this.terminated) return;
        const message = toWorkerMessage(original);
        this.track(message as Msg, 'out');
        if (!this.iframe) this.boot();
        if (this.booted) this.iframe!.contentWindow?.postMessage({ __oc: 'to-worker', data: message }, '*');
        else this.queue.push(message);
    }

    addEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
        this.listeners.push(listener);
    }

    terminate(): void {
        this.terminated = true;
        this.teardown();
        units.delete(this);
    }

    /** Whether this unit currently has scripts loaded. */
    get busy(): boolean {
        return this.iframe !== null && (this.sessions.size > 0 || this.prepares.size > 0);
    }

    kill(reason: string): boolean {
        if (!this.iframe) return false;
        this.failAll(reason);
        return true;
    }

    private boot(): void {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.tabIndex = -1;
        iframe.title = `oc-sandbox-${this.language}`;
        iframe.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;pointer-events:none';
        iframe.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>${RELAY}<\/script>`;
        this.iframe = iframe;
        this.booted = false;
        window.addEventListener('message', this.onWindowMessage);
        document.body.appendChild(iframe);
    }

    private teardown(): void {
        window.removeEventListener('message', this.onWindowMessage);
        this.iframe?.remove(); // destroying the document terminates its worker
        this.iframe = null;
        this.booted = false;
        this.queue = [];
    }

    private track(m: Msg, dir: 'in' | 'out'): void {
        if (!m || typeof m !== 'object') return;
        if (dir === 'out') {
            if (m.kind === 'prepare' && typeof m.reqId === 'number') this.prepares.add(m.reqId);
            else if (m.kind === 'getContext' && typeof m.reqId === 'number') this.contexts.add(m.reqId);
            else if (m.kind === 'execute' && typeof m.sessionId === 'number') this.sessions.add(m.sessionId);
            else if (m.kind === 'stop' && typeof m.sessionId === 'number') this.sessions.delete(m.sessionId);
        } else if (m.kind === 'prepared' && typeof m.reqId === 'number') this.prepares.delete(m.reqId);
        else if (m.kind === 'contextResult' && typeof m.reqId === 'number') this.contexts.delete(m.reqId);
    }

    /** Tear the unit down and answer every outstanding request with the error. */
    private failAll(reason: string): void {
        this.teardown();
        const prepares = [...this.prepares];
        const contexts = [...this.contexts];
        const sessions = [...this.sessions];
        this.prepares.clear();
        this.contexts.clear();
        this.sessions.clear();
        for (const reqId of prepares) this.dispatch({ kind: 'prepared', reqId, error: reason });
        for (const reqId of contexts) this.dispatch({ kind: 'contextResult', reqId, snapshot: null });
        for (const sessionId of sessions) this.dispatch({ kind: 'error', sessionId, message: reason });
    }

    private dispatch(data: unknown): void {
        for (const l of this.listeners) {
            try {
                l({ data });
            } catch (err) {
                console.error('[sandbox] listener failed', err);
            }
        }
    }
}

/** `createWorker` factory for PineWorkerEngine. */
export function createSandboxedWorker(language: SandboxLanguage): WorkerLike {
    return new SandboxedWorker(language);
}
