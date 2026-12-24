// Stock watchlists (US via Alpaca, Argentina via BYMA/data912): defaults, seeding of existing
// profiles, how BYMA rows are shown, and the ALPACA: source (proxy, relay, key handling).
import type { Page } from '@playwright/test';
import { expect, openPanel, test, waitLoaded, waitReady } from './helpers';

const US = { id: 'us-stocks', name: 'Acciones EE.UU.' };
const AR = { id: 'argentina', name: 'Argentina' };

/** The watchlist selector as [value, text] pairs, in order. */
const listOptions = (page: Page): Promise<Array<[string, string]>> =>
    page.locator('[data-testid="watch-list-select"] option').evaluateAll((os) => os.map((o) => [(o as HTMLOptionElement).value, o.textContent ?? '']));

const stored = (page: Page): Promise<any> => page.evaluate(() => JSON.parse(localStorage.getItem('oc.watchlists') ?? 'null'));

async function reloadWithWatchlists(page: Page, state: unknown): Promise<void> {
    await page.evaluate((s) => localStorage.setItem('oc.watchlists', JSON.stringify(s)), state);
    await page.reload();
    await waitReady(page);
    await openPanel(page, 'Lista de seguimiento');
}

test('Listas · un perfil nuevo trae «Acciones EE.UU.» y «Argentina»', async ({ app }) => {
    const { page } = app;
    await openPanel(page, 'Lista de seguimiento');
    const opts = await listOptions(page);
    expect(opts.map(([v]) => v)).toEqual(['crypto', 'perps', 'tradfi', US.id, AR.id]);
    expect(opts.find(([v]) => v === US.id)![1]).toBe(`${US.name} (9)`);
    expect(opts.find(([v]) => v === AR.id)![1]).toBe(`${AR.name} (16)`);
    // The default active list is unchanged.
    await expect(page.locator('[data-testid="watch-list-select"]')).toHaveValue('crypto');

    // The US list holds ALPACA: rows (prices: see the Alpaca tests below).
    await page.selectOption('[data-testid="watch-list-select"]', US.id);
    const aapl = page.locator('[data-testid="watch-row"][data-symbol="ALPACA:AAPL"]');
    await expect(aapl).toContainText('AAPL');
    await expect(aapl.locator('.oc-watch-name small')).toHaveText('EE.UU. · Alpaca');
});

test('Listas · un perfil existente recibe las dos listas sin tocar las suyas', async ({ app }) => {
    const { page } = app;
    const mine = {
        lists: [
            { id: 'mine', name: 'Mía', symbols: ['BINANCE:BTCUSDT', 'COINBASE:ETH-USD'] },
            { id: 'w2', name: 'Otra', symbols: [] },
        ],
        activeId: 'w2',
        favorites: ['COINBASE:ETH-USD'],
        sort: 'name',
    };
    await reloadWithWatchlists(page, mine);
    const opts = await listOptions(page);
    expect(opts.map(([v]) => v)).toEqual(['mine', 'w2', US.id, AR.id]);
    expect(opts.map(([, t]) => t)).toEqual(['Mía (2)', 'Otra (0)', `${US.name} (9)`, `${AR.name} (16)`]);
    await expect(page.locator('[data-testid="watch-list-select"]')).toHaveValue('w2');
    const s = await stored(page);
    expect(s.lists.slice(0, 2)).toEqual(mine.lists);
    expect(s.activeId).toBe('w2');
    expect(s.favorites).toEqual(mine.favorites);
    expect(s.sort).toBe('name');
});

test('Listas · una lista por defecto borrada no vuelve al recargar', async ({ app }) => {
    const { page } = app;
    await openPanel(page, 'Lista de seguimiento');
    await page.selectOption('[data-testid="watch-list-select"]', AR.id);
    await page.locator('button[aria-label="Eliminar lista"]').click();
    await page.locator('[data-testid="confirm-ok"]').click();
    await expect.poll(async () => (await listOptions(page)).map(([v]) => v)).toEqual(['crypto', 'perps', 'tradfi', US.id]);

    await page.reload();
    await waitReady(page);
    await openPanel(page, 'Lista de seguimiento');
    expect((await listOptions(page)).map(([v]) => v)).toEqual(['crypto', 'perps', 'tradfi', US.id]);
});

test('Listas · una fila de BYMA muestra el mercado y el precio en vivo', async ({ app }) => {
    const { page } = app;
    await openPanel(page, 'Lista de seguimiento');
    await page.selectOption('[data-testid="watch-list-select"]', AR.id);
    const row = page.locator('[data-testid="watch-row"][data-symbol="BYMA:GGAL"]');
    await expect(row.locator('.oc-watch-name small')).toHaveText('BYMA');
    await expect(row.locator('.oc-price')).toHaveText(/^\d+(\.\d{3})*,\d{2}/, { timeout: 45_000 });
    await expect(page.locator('.oc-watch-foot .oc-src', { hasText: 'BYMA' })).toBeVisible();
});

// ── EE. UU. (Alpaca Basic, feed IEX) ──────────────────────────────────────────────────────

const loadedBars = (page: Page, symbol: string, timeframe: string): Promise<number> =>
    page.evaluate(([s, tf]) => Math.max(0, ...window.__ocTest.loads.filter((l) => l.symbol.includes(s!) && l.timeframe === tf).map((l) => l.bars)), [symbol, timeframe]);

/** Last `n` closes the chart's ALPACA provider serves for a ticker and timeframe. */
const lastCloses = (page: Page, ticker: string, tf: string, n: number): Promise<number[]> =>
    page.evaluate(
        async ([t, f, k]) => ((await window.__ws.chart.data.providerInstance('alpaca').getBars(t, f, { limit: k })) as Array<{ close: number }>).map((b) => b.close),
        [ticker, tf, n] as const,
    );

test('Alpaca · ALPACA:AAPL carga velas diarias y de 1 hora con valores plausibles', async ({ app, request }) => {
    const { page } = app;
    const status = await request.get('/api/alpaca/status');
    expect(status.status()).toBe(200);
    expect(await status.json()).toEqual({ configured: true });

    const daily = await request.get('/api/alpaca/bars/AAPL?tf=1Day&limit=300');
    expect(daily.status()).toBe(200);
    const body = (await daily.json()) as { bars: number[][] };
    expect(body.bars.length).toBeGreaterThan(200);
    for (const [t, o, hi, lo, c, v] of body.bars) {
        expect(hi).toBeGreaterThanOrEqual(Math.max(o!, c!));
        expect(lo).toBeLessThanOrEqual(Math.min(o!, c!));
        expect(c).toBeGreaterThan(10);
        expect(c).toBeLessThan(2000);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(t)).toBe(true);
    }
    expect(body.bars.every((b, i) => i === 0 || b[0]! > body.bars[i - 1]![0]!)).toBe(true);

    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('D'));
    await waitLoaded(page, 'AAPL', 'D');
    expect(await page.evaluate(() => window.__ws.chart.market.provider)).toBe('alpaca');
    expect(await loadedBars(page, 'AAPL', 'D')).toBeGreaterThan(200);
    for (const c of await lastCloses(page, 'AAPL', 'D', 20)) expect(c).toBeGreaterThan(10);

    await page.evaluate(() => window.__ws.active.setTimeframe('60'));
    await waitLoaded(page, 'AAPL', '60');
    expect(await loadedBars(page, 'AAPL', '60')).toBeGreaterThan(100);
    const hourly = await lastCloses(page, 'AAPL', '60', 20);
    expect(hourly.length).toBe(20);
    const lastDaily = body.bars.at(-1)![4]!;
    for (const c of hourly) expect(Math.abs(c - lastDaily) / lastDaily).toBeLessThan(0.3);
    expect(await page.evaluate(() => window.__ocTest.unavailable)).toEqual([]);
});

test('Alpaca · una fila de la lista muestra el precio de ALPACA:AAPL', async ({ app, request }) => {
    const { page } = app;
    // Outside US market hours no trade arrives: the relay answers each new symbol with the
    // latest-trade snapshot first, so a price shows either way.
    await openPanel(page, 'Lista de seguimiento');
    await page.selectOption('[data-testid="watch-list-select"]', US.id);
    const row = page.locator('[data-testid="watch-row"][data-symbol="ALPACA:AAPL"]');
    await expect(row.locator('.oc-price')).toHaveText(/^\d+(\.\d{3})*,\d{2}/, { timeout: 45_000 });
    await expect(page.locator('.oc-watch-foot .oc-src', { hasText: 'Alpaca' })).toBeVisible();
    await expect(page.locator('.oc-watch-foot .oc-note')).toHaveCount(0);
    const daily = (await (await request.get('/api/alpaca/bars/AAPL?tf=1Day&limit=5')).json()) as { bars: number[][] };
    const shown = Number((await row.locator('.oc-price').innerText()).replace(/\./g, '').replace(',', '.'));
    expect(Math.abs(shown - daily.bars.at(-1)![4]!) / shown).toBeLessThan(0.1);
});

test('Alpaca · un ticker inexistente avisa que no está disponible', async ({ app, request }) => {
    const { page } = app;
    const api = await request.get('/api/alpaca/bars/ZZZZQ?tf=1Day');
    expect(api.status()).toBe(404);
    expect(((await api.json()) as { error: string }).error).toBe('ALPACA:ZZZZQ no está disponible (Alpaca no tiene ese ticker)');
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:ZZZZQ'));
    await expect(page.locator('.vela-toast').filter({ hasText: 'ALPACA:ZZZZQ no está disponible' })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.__ocTest.unavailable.length)).toBeGreaterThan(0);
    await page.evaluate(() => window.__ws.active.setSymbol('BINANCE:ETHUSDT'));
    await waitLoaded(page, 'ETHUSDT');
});

test('Alpaca · rutas del proxy: validación estricta', async ({ request }) => {
    const bad: Array<[string, number]> = [
        ['/api/alpaca/bars/..%2F..%2Fv2%2Faccount?tf=1Day', 400],
        ['/api/alpaca/bars/ABCDEFGHIJKLM?tf=1Day', 400],
        ['/api/alpaca/bars/aapl?tf=1Day', 400],
        ['/api/alpaca/bars/AAPL?tf=7Min', 400],
        ['/api/alpaca/bars/AAPL', 400],
        ['/api/alpaca/bars/AAPL?tf=1Day&start=yesterday', 400],
        // Dates before 1970 are negative; 1950 is the earliest accepted.
        [`/api/alpaca/bars/AAPL?tf=1Day&start=${Date.UTC(1949, 11, 31)}`, 400],
        ['/api/alpaca/bars/AAPL?tf=1Day&start=--5', 400],
        ['/api/alpaca/bars/AAPL?tf=1Day&limit=999999', 400],
        ['/api/alpaca/stream?symbols=aapl', 400],
        ['/api/alpaca/stream?symbols=' + Array.from({ length: 31 }, (_, i) => `A${String.fromCharCode(65 + (i % 26))}${i}`).join(','), 400],
        ['/api/alpaca/v2/account', 404],
        ['/api/alpaca/', 404],
    ];
    for (const [path, code] of bad) {
        const res = await request.get(path);
        expect(res.status(), path).toBe(code);
        expect(((await res.json()) as { error: string }).error, path).toBeTruthy();
    }
});

test('Alpaca · la clave nunca llega al navegador', async ({ app }) => {
    const { page } = app;
    const KEY = /PK[A-Z0-9]{18,}/;
    const leaks: string[] = [];
    page.on('response', async (r) => {
        const url = r.url();
        if (!url.startsWith('http://127.0.0.1') || url.includes('/api/alpaca/stream')) return;
        const text = await r.text().catch(() => '');
        if (KEY.test(text)) leaks.push(url);
    });
    await page.reload();
    await waitReady(page);
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await waitLoaded(page, 'AAPL');
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:ZZZZQ'));
    await page.waitForTimeout(2000);
    // The relay stream: read its first events and check them too.
    const stream = await page.evaluate(async () => {
        const res = await fetch('/api/alpaca/stream?symbols=AAPL');
        const reader = res.body!.getReader();
        let text = '';
        const until = Date.now() + 8000;
        while (Date.now() < until && !text.includes('"price"')) {
            const { value, done } = await Promise.race([reader.read(), new Promise<{ value?: Uint8Array; done: boolean }>((r) => setTimeout(() => r({ done: false }), 1000))]);
            if (done) break;
            if (value) text += new TextDecoder().decode(value);
        }
        await reader.cancel();
        return text;
    });
    expect(stream).toContain('"price"');
    expect(KEY.test(stream)).toBe(false);
    expect(KEY.test(await page.content())).toBe(false);
    expect(leaks).toEqual([]);
    // Neither Vite's client env (import.meta.env / defines) nor the served modules carry an
    // ALPACA variable or the key (the help text naming the variables is expected).
    for (const mod of ['/@vite/env', '/@vite/client', '/src/main.ts', '/src/market/alpaca.ts', '/src/market/feed.ts']) {
        const src = await page.evaluate(async (m) => (await fetch(m)).text(), mod);
        expect(src, mod).not.toMatch(/["']?ALPACA_[A-Z_]+["']?\s*:/);
        expect(KEY.test(src), mod).toBe(false);
    }
});

test('Alpaca · sin clave: el servidor no consulta Alpaca y la app lo explica', async ({ app }) => {
    const { page } = app;
    // Server side: the handler built with an empty configuration.
    const { alpacaHandler } = await import('../server/alpaca.ts');
    const { createServer } = await import('node:http');
    const server = createServer(alpacaHandler({ keyId: '', secretKey: '' }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
        const get = async (p: string): Promise<{ status: number; body: any }> => {
            const r = await fetch(`http://127.0.0.1:${port}${p}`);
            return { status: r.status, body: await r.json() };
        };
        expect(await get('/status')).toEqual({ status: 200, body: { configured: false } });
        for (const p of ['/bars/AAPL?tf=1Day', '/stream?symbols=AAPL']) {
            const r = await get(p);
            expect(r.status, p).toBe(503);
            expect(r.body.error, p).toBe(MISSING_KEY);
        }
    } finally {
        server.close();
    }

    // Browser side: with the server reporting no key, the chart and the list explain it once.
    let barCalls = 0;
    await page.route('**/api/alpaca/**', (route) => {
        const url = route.request().url();
        if (url.includes('/api/alpaca/status')) return route.fulfill({ json: { configured: false } });
        barCalls++;
        return route.fulfill({ status: 503, json: { error: MISSING_KEY } });
    });
    await page.reload();
    await waitReady(page);
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await expect(page.locator('.vela-toast').filter({ hasText: 'Configurá ALPACA_KEY_ID y ALPACA_SECRET_KEY' })).toHaveCount(1, { timeout: 30_000 });
    await openPanel(page, 'Lista de seguimiento');
    await page.selectOption('[data-testid="watch-list-select"]', US.id);
    await expect(page.locator('.oc-watch-foot .oc-note').filter({ hasText: 'ALPACA_KEY_ID' })).toBeVisible();
    await expect(page.locator('[data-testid="watch-row"][data-symbol="ALPACA:AAPL"] .oc-price')).toHaveText('—');
    expect(barCalls).toBe(0);
    // The rest of the app keeps working.
    await page.evaluate(() => window.__ws.active.setSymbol('BINANCE:ETHUSDT'));
    await waitLoaded(page, 'ETHUSDT');
});

// ── Pre-market y after-hours (ETH) ──────────────────────────────────────────────────────

const NY_CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit' });
/** New York wall clock of an instant: weekday and minute of the day. */
function nyClock(t: number): { weekday: string; minute: number } {
    const p = Object.fromEntries(NY_CLOCK.formatToParts(t).map((x) => [x.type, x.value]));
    return { weekday: p.weekday!, minute: Number(p.hour) * 60 + Number(p.minute) };
}
const OPEN = 9 * 60 + 30;
const CLOSE = 16 * 60;

/** Bars of ALPACA:AAPL from the chart's Alpaca provider, in the given session (default: the chart's). */
const feedBars = (page: Page, tf: string, n: number, session?: string): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>> =>
    page.evaluate(
        async ([f, k, s]) => {
            const session = s || window.__ws.chart.market.session;
            // The provider receives the session exactly as the chart sends it (absent = regular).
            const bars = (await window.__ws.chart.data.providerInstance('alpaca').getBars('AAPL', f, { limit: k, ...(session ? { session } : {}) })) as any[];
            return bars.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
        },
        [tf, n, session ?? ''] as const,
    );

const zones = (page: Page): Promise<{ pre: number; post: number } | null> =>
    page.evaluate(() => {
        const z = window.__ws.chart.renderer.get('sessionZones') as { pre?: unknown[]; post?: unknown[] } | null;
        return z ? { pre: z.pre?.length ?? 0, post: z.post?.length ?? 0 } : null;
    });

function expectExtendedHours(times: number[], tf: string): void {
    const clocks = times.map(nyClock);
    expect(clocks.some((c) => c.minute < OPEN && !['Sat', 'Sun'].includes(c.weekday)), `${tf}: velas antes de las 9:30 NY`).toBe(true);
    expect(clocks.some((c) => c.minute >= CLOSE && !['Sat', 'Sun'].includes(c.weekday)), `${tf}: velas desde las 16:00 NY`).toBe(true);
    // Pre-market opens at 4:00 and after-hours ends at 20:00.
    expect(clocks.every((c) => c.minute >= 4 * 60 && c.minute < 20 * 60), `${tf}: dentro de 4:00-20:00 NY`).toBe(true);
}

test('Alpaca · las velas de 1 hora y 5 minutos incluyen pre-market y after-hours, sombreados; RTH los quita', async ({ app }) => {
    const { page } = app;
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('60'));
    await waitLoaded(page, 'AAPL', '60');
    // The chart opens in the extended session (ETH) by default.
    expect(await page.evaluate(() => window.__ws.active.shownSession)).toBe('extended');
    expect(await page.evaluate(() => window.__ws.chart.market.session)).toBe('extended');

    const hourly = await feedBars(page, '60', 300);
    expect(hourly.length).toBeGreaterThan(100);
    expectExtendedHours(
        hourly.map((b) => b.time),
        '1h',
    );
    // Pre- and after-market are shaded, so the regular session stays distinguishable.
    await expect.poll(async () => ((await zones(page))?.pre ?? 0) > 0 && ((await zones(page))?.post ?? 0) > 0).toBe(true);

    await page.evaluate(() => window.__ws.active.setTimeframe('5'));
    await waitLoaded(page, 'AAPL', '5');
    const fives = await feedBars(page, '5', 1000);
    expect(fives.length).toBeGreaterThan(300);
    expectExtendedHours(
        fives.map((b) => b.time),
        '5m',
    );

    // The RTH toggle: only 9:30-16:00 bars, and no pre/post shading.
    const loadsBefore = await page.evaluate(() => window.__ocTest.loads.length);
    await page.evaluate(() => window.__ws.active.setSession('regular'));
    await expect.poll(() => page.evaluate((n) => window.__ocTest.loads.slice(n).some((l) => l.symbol.includes('AAPL') && l.timeframe === '5' && l.bars > 0), loadsBefore)).toBe(true);
    expect(await page.evaluate(() => window.__ws.chart.market.session)).toBe('regular');
    const regular = await feedBars(page, '5', 1000);
    expect(regular.length).toBeGreaterThan(300);
    expect(regular.every((b) => nyClock(b.time).minute >= OPEN && nyClock(b.time).minute < CLOSE)).toBe(true);
    await expect.poll(() => zones(page)).toEqual({ pre: 0, post: 0 });
    expect(await page.evaluate(() => window.__ocTest.unavailable)).toEqual([]);
});

test('Alpaca · las velas diarias no cambian con el horario extendido', async ({ app }) => {
    const { page } = app;
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('D'));
    await waitLoaded(page, 'AAPL', 'D');
    const extended = await feedBars(page, 'D', 300, 'extended');
    const regular = await feedBars(page, 'D', 300, 'regular');
    expect(extended.length).toBeGreaterThan(200);
    // One bar per trading day, stamped at 00:00 New York, the same in both sessions.
    expect(extended).toEqual(regular);
    for (const b of extended) {
        const c = nyClock(b.time);
        expect(c.minute).toBe(0);
        expect(['Sat', 'Sun']).not.toContain(c.weekday);
    }
});

test('Alpaca · un precio en vivo fuera de 9:30-16:00 mueve la vela intradía en ETH, no en RTH', async ({ app, request }) => {
    const { page } = app;
    // The newest hourly bar the server serves (the extended session: nothing filtered).
    const served = (await (await request.get('/api/alpaca/bars/AAPL?tf=1Hour&limit=300')).json()) as { bars: number[][] };
    const [lastTime, , , , lastClose] = served.bars.at(-1)!;
    // An after-hours instant not before that bar: 16:30 New York of its day, or a minute into
    // it when the bar is itself outside the regular session.
    const clock = nyClock(lastTime!);
    const time = clock.minute < OPEN || clock.minute >= CLOSE ? lastTime! + 60_000 : lastTime! + (16 * 60 + 30 - clock.minute) * 60_000;
    expect(nyClock(time).minute >= CLOSE || nyClock(time).minute < OPEN).toBe(true);
    const price = Math.round(lastClose! * 1.0123 * 100) / 100;
    const quote = { symbol: 'AAPL', price, changePct: null, time, size: 7 };
    // The relay answers that one trade (the app opens its stream at boot: route, then reload).
    await page.route('**/api/alpaca/stream**', (route) =>
        route.fulfill({
            status: 200,
            headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' },
            body: `retry: 600000\n\nevent: state\ndata: {"state":"live","message":""}\n\nevent: quote\ndata: ${JSON.stringify(quote)}\n\n`,
        }),
    );
    await page.reload();
    await waitReady(page);
    expect((await feedBars(page, '60', 300, 'extended')).at(-1)!.time).toBe(lastTime);
    await feedBars(page, '60', 300, 'regular');
    const received = (session: string): Promise<Array<{ time: number; close: number }>> =>
        page.evaluate(async (s) => {
            const got: Array<{ time: number; close: number }> = [];
            const off = window.__ws.chart.data.providerInstance('alpaca').subscribe('AAPL', '60', (b: any) => got.push({ time: b.time, close: b.close }), { session: s });
            await new Promise((r) => setTimeout(r, 3000));
            off();
            return got;
        }, session);
    const eth = await received('extended');
    expect(eth.length).toBeGreaterThan(0);
    expect(eth.at(-1)!.close).toBe(price);
    expect(eth.at(-1)!.time).toBeLessThanOrEqual(time);
    expect(eth.at(-1)!.time).toBeGreaterThan(time - 60 * 60_000);
    expect(await received('regular')).toEqual([]);
});

const MISSING_KEY = 'Configurá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env (ver README) para ver acciones de EE. UU.';

// ── Historia local (SQLite en .cache/history.sqlite) ────────────────────────────────────

interface HistoryStatus {
    symbol: string;
    enabled: boolean;
    earliest: number | null;
    latest: number | null;
    complete: boolean;
    bars1m: number;
    bars1d: number;
    backfilling: boolean;
    upstream: { interactive: number; background: number };
    tiingo: { configured: boolean; earliest: number | null; bars: number; state: string; overlap: number | null; reason: string | null };
}

test('Historia local · ALPACA:AAPL queda guardado y una ventana ya guardada no vuelve a pedir velas a Alpaca', async ({ app, request }) => {
    const { page } = app;
    const status = async (symbol = 'ALPACA:AAPL'): Promise<HistoryStatus> => {
        const res = await request.get(`/api/history/status?symbol=${encodeURIComponent(symbol)}`);
        expect(res.status(), symbol).toBe(200);
        return (await res.json()) as HistoryStatus;
    };
    // The status route validates the symbol like the other routes.
    for (const bad of ['', 'AAPL', 'ALPACA:aapl', 'NASDAQ:AAPL', 'ALPACA:..%2Fx', 'BYMA:gg al']) {
        const res = await request.get(`/api/history/status?symbol=${encodeURIComponent(bad)}`);
        expect(res.status(), bad).toBe(400);
        expect(((await res.json()) as { error: string }).error, bad).toBeTruthy();
    }
    expect((await request.get('/api/history/other')).status()).toBe(404);

    // Opening the chart stores its bars.
    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('D'));
    await waitLoaded(page, 'AAPL', 'D');
    await expect.poll(async () => (await status()).bars1d, { timeout: 60_000 }).toBeGreaterThan(200);
    const first = await status();
    expect(first.enabled).toBe(true);
    expect(first.earliest).toBeLessThan(Date.UTC(2021, 0, 1));

    // A past window of 1-minute bars; afterwards the same window in other timeframes comes from
    // the cache: no new interactive upstream request.
    const end = Date.now() - 3 * 60 * 60_000;
    const start = end - 3 * 24 * 60 * 60_000;
    const range = (tf: string, limit: number): string => `/api/alpaca/bars/AAPL?tf=${tf}&start=${start}&end=${end}&limit=${limit}`;
    const one = await request.get(range('1Min', 10_000));
    expect(one.status()).toBe(200);
    const minutes = ((await one.json()) as { bars: number[][] }).bars;
    expect(minutes.length).toBeGreaterThan(100);
    expect((await status()).bars1m).toBeGreaterThanOrEqual(minutes.length);
    const before = (await status()).upstream.interactive;
    const served: Record<string, number[][]> = {};
    for (const tf of ['5Min', '1Hour', '1Min']) {
        const res = await request.get(range(tf, 9_999));
        expect(res.status(), tf).toBe(200);
        served[tf] = ((await res.json()) as { bars: number[][] }).bars;
        expect(served[tf]!.length, tf).toBeGreaterThan(0);
    }
    expect((await status()).upstream.interactive).toBe(before);
    expect(served['1Min']).toEqual(minutes);
    // Hours are UTC clock hours aggregated from the stored minutes (Alpaca's own boundaries).
    const hours = new Map<number, number[]>();
    for (const [t, o, h, l, c, v] of minutes) {
        const slot = Math.floor(t! / 3_600_000) * 3_600_000;
        const b = hours.get(slot);
        if (!b) hours.set(slot, [slot, o!, h!, l!, c!, v!]);
        else hours.set(slot, [slot, b[1]!, Math.max(b[2]!, h!), Math.min(b[3]!, l!), c!, b[5]! + v!]);
    }
    const full = served['1Hour']!.filter(([t]) => t! >= start && t! + 3_600_000 <= end);
    expect(full.length).toBeGreaterThan(0);
    for (const bar of full) expect(bar).toEqual(hours.get(bar[0]!));

    // The charts still render from the cache: 1 minute, 1 hour and daily.
    for (const tf of ['1', '60', 'D']) {
        await page.evaluate((f) => window.__ws.active.setTimeframe(f), tf);
        await waitLoaded(page, 'AAPL', tf);
        expect(await loadedBars(page, 'AAPL', tf), tf).toBeGreaterThan(50);
    }
    expect(await page.evaluate(() => window.__ocTest.unavailable)).toEqual([]);
});

test('Historia local · ALPACA:AAPL suma la historia diaria de Tiingo desde 1980 y la clave no llega al navegador', async ({ app, request }) => {
    test.setTimeout(300_000);
    const { page } = app;
    // A Tiingo token is 40 hex characters: none may appear in an API answer or a served module.
    const KEY = /\b[0-9a-f]{40}\b/;
    const leaks: string[] = [];
    page.on('response', async (r) => {
        const url = r.url();
        if (!url.startsWith('http://127.0.0.1') || url.includes('/api/alpaca/stream')) return;
        const text = await r.text().catch(() => '');
        if (KEY.test(text)) leaks.push(url);
    });
    const status = async (): Promise<HistoryStatus> => {
        const res = await request.get('/api/history/status?symbol=ALPACA%3AAAPL');
        expect(res.status()).toBe(200);
        const text = await res.text();
        expect(KEY.test(text)).toBe(false);
        return JSON.parse(text) as HistoryStatus;
    };

    await page.evaluate(() => window.__ws.active.setSymbol('ALPACA:AAPL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('D'));
    await waitLoaded(page, 'AAPL', 'D');
    await expect.poll(async () => (await status()).tiingo.state, { timeout: 240_000, intervals: [2000] }).toBe('done');
    const st = await status();
    expect(st.tiingo.configured).toBe(true);
    expect(new Date(st.tiingo.earliest!).getUTCFullYear()).toBe(1980);
    expect(st.tiingo.bars).toBeGreaterThan(9000);
    expect(st.tiingo.overlap!).toBeLessThan(0.01);
    expect(st.earliest).toBe(st.tiingo.earliest);

    // The chart's provider serves 1990 daily and weekly bars (split-adjusted: well under 1 USD).
    const in1990 = await page.evaluate(async () => {
        const provider = window.__ws.chart.data.providerInstance('alpaca');
        const range = { from: Date.UTC(1990, 0, 1), to: Date.UTC(1990, 11, 31), limit: 400 };
        const days = (await provider.getBars('AAPL', 'D', range)) as Array<{ time: number; close: number }>;
        const weeks = (await provider.getBars('AAPL', 'W', range)) as Array<{ time: number; close: number }>;
        return { days: days.map((b) => [b.time, b.close]), weeks: weeks.length };
    });
    expect(in1990.days.length).toBeGreaterThan(240);
    for (const [t, c] of in1990.days) {
        expect(new Date(t!).getUTCFullYear()).toBe(1990);
        expect(c).toBeGreaterThan(0.05);
        expect(c).toBeLessThan(2);
    }
    expect(in1990.weeks).toBeGreaterThan(48);
    // A window before 1970 (negative times) is accepted and answered from the cache.
    const sixties = await request.get(`/api/alpaca/bars/AAPL?tf=1Day&start=${Date.UTC(1950, 0, 1)}&end=${Date.UTC(1969, 11, 31)}&limit=10`);
    expect(sixties.status()).toBe(200);
    expect(((await sixties.json()) as { bars: unknown[] }).bars).toEqual([]);

    // Neither the client env nor the served modules carry the variable or the key.
    for (const mod of ['/@vite/env', '/@vite/client', '/src/main.ts', '/src/market/alpaca.ts', '/src/market/feed.ts']) {
        const src = await page.evaluate(async (m) => (await fetch(m)).text(), mod);
        expect(src, mod).not.toMatch(/TIINGO_[A-Z_]+["']?\s*:/);
        expect(KEY.test(src), mod).toBe(false);
    }
    expect(KEY.test(await page.content())).toBe(false);
    expect(leaks).toEqual([]);
    expect(await page.evaluate(() => window.__ocTest.unavailable)).toEqual([]);
});

test('Alpaca · HEAD on the stream does not open a relay', async ({ request }) => {
    const res = await request.head('/api/alpaca/stream?symbols=AAPL', { timeout: 5_000 });
    expect([405, 503]).toContain(res.status());
});
