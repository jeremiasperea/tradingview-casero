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

const MISSING_KEY = 'Configurá ALPACA_KEY_ID y ALPACA_SECRET_KEY en .env (ver README) para ver acciones de EE. UU.';

test('Alpaca · HEAD on the stream does not open a relay', async ({ request }) => {
    const res = await request.head('/api/alpaca/stream?symbols=AAPL', { timeout: 5_000 });
    expect([405, 503]).toContain(res.status());
});
