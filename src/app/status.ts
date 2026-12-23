// Connection status in the topbar: provider of the active chart and whether its data is live,
// delayed (no update for a while) or offline. Also feeds the chart's live price to the quote
// feed (alerts on the charted symbol) and turns data errors into readable messages.
import type { Vela } from '@luxalgo/vela';
import { registerWidgetAction, registerWidgetAttachment, type WidgetContext } from '@luxalgo/vela/plugin';
import { normalizeSymbol, publishFromChart } from '../market/feed';
import { bymaTicker } from '../market/byma';
import { isMacroProvider } from '../market/macro';

const PROVIDER: Record<string, string> = {
    binance: 'Binance',
    coinbase: 'Coinbase',
    hyperliquid: 'Hyperliquid',
    byma: 'data912 (BYMA)',
    alpaca: 'Alpaca (EE.UU.)',
    economics: 'Datos macro',
    fx: 'Divisas',
    fx_idc: 'Divisas',
};
const STALE_MS = 90_000;

type Level = 'live' | 'delayed' | 'offline' | 'connecting';

function render(btnEl: HTMLElement, level: Level, text: string, title: string): void {
    let dot = btnEl.querySelector<HTMLElement>('.oc-status-dot');
    let label = btnEl.querySelector<HTMLElement>('.oc-status-text');
    if (!dot || !label) {
        btnEl.replaceChildren();
        dot = document.createElement('span');
        dot.className = 'oc-status-dot';
        label = document.createElement('span');
        label.className = 'oc-status-text';
        btnEl.append(dot, label);
    }
    btnEl.dataset.level = level;
    btnEl.classList.add('oc-status');
    if (label.textContent !== text) label.textContent = text;
    btnEl.title = title;
    btnEl.setAttribute('aria-label', `Estado de conexión: ${text}`);
}

export function registerStatus(): void {
    registerWidgetAction({
        id: 'oc.status',
        target: 'topbar',
        label: 'Estado de conexión',
        order: -100,
        run: (ctx) => {
            const m = ctx.chart.market;
            ctx.toast(`${PROVIDER[m.provider ?? ''] ?? m.provider ?? '—'} · ${m.symbol ?? ''} · ${navigator.onLine ? 'red disponible' : 'sin red'}`, 'info');
        },
    });

    registerWidgetAttachment({
        id: 'oc.status',
        mount(ctx: WidgetContext) {
            let chart: Vela | null = null;
            let offs: Array<() => void> = [];
            let lastBar = 0;
            let loading = true;

            const bind = (): void => {
                if (chart === ctx.chart) return;
                for (const off of offs) off();
                chart = ctx.chart;
                lastBar = 0;
                loading = true;
                offs = [
                    chart.on('bar', (b) => {
                        lastBar = Date.now();
                        loading = false;
                        publishFromChart(normalizeSymbol(ctx.symbol), b.close);
                    }),
                    chart.on('load:start', () => {
                        loading = true;
                    }),
                    chart.on('load:end', () => {
                        loading = false;
                        lastBar = Date.now();
                    }),
                    chart.on('market:changed', () => {
                        lastBar = 0;
                    }),
                    chart.on('data:unavailable', (e) => {
                        // BYMA refuses intraday with 1D as the fallback: the chart switches by itself
                        // and src/market/byma.ts explains why, so this is not an error.
                        if (e.reason === 'timeframe' && e.default && bymaTicker(e.symbol)) return;
                        const why = e.reason === 'timeframe' ? `la temporalidad no está disponible para ${e.symbol}${e.finest ? ` (mínima: ${e.finest})` : ''}` : `no hay datos para ${e.symbol} (${e.reason})`;
                        ctx.toast(`Datos no disponibles: ${why}`, 'error');
                    }),
                    chart.on('data:unresolved', (e) => ctx.toast(`Ningún proveedor reconoce «${e.symbol}»`, 'error')),
                ];
            };

            const tick = (): void => {
                bind();
                const el = ctx.host.querySelector<HTMLElement>('[data-action-id="oc.status"]');
                if (!el || !chart) return;
                const m = chart.market;
                const provider = PROVIDER[m.provider ?? ''] ?? m.provider ?? '—';
                let level: Level;
                let text: string;
                if (!navigator.onLine || m.offline) {
                    level = 'offline';
                    text = 'Sin conexión';
                } else if (loading && !lastBar) {
                    level = 'connecting';
                    text = 'Conectando…';
                } else if (isMacroProvider(m.provider)) {
                    // Official figures: daily or monthly, never a live tape.
                    render(el, 'live', `${provider} · Oficial`, `Proveedor: ${provider}\nSímbolo: ${m.symbol ?? '—'}\nDatos oficiales (bancos centrales, FMI, OCDE) descargados por el servidor local, sin claves.\nSe actualizan cada 6 a 12 horas.`);
                    return;
                } else if (lastBar && Date.now() - lastBar > STALE_MS) {
                    level = 'delayed';
                    text = 'Retrasado';
                } else {
                    level = 'live';
                    text = 'En vivo';
                }
                const ago = lastBar ? `${Math.round((Date.now() - lastBar) / 1000)} s` : '—';
                render(el, level, `${provider} · ${text}`, `Proveedor: ${provider}\nSímbolo: ${m.symbol ?? '—'}\nÚltima actualización: hace ${ago}\nDatos en tiempo real vía API pública (sin claves).`);
            };
            const timer = window.setInterval(tick, 1000);
            window.addEventListener('online', tick);
            window.addEventListener('offline', tick);
            tick();
            return () => {
                window.clearInterval(timer);
                window.removeEventListener('online', tick);
                window.removeEventListener('offline', tick);
                for (const off of offs) off();
            };
        },
    });
}
