// Outliners Charts — end-to-end suite (Playwright + the installed Google Chrome).
// Every test starts from an empty browser profile against live public market data.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import {
    addNativeFromPicker,
    addScriptApi,
    chartBox,
    clickChart,
    closeDialogs,
    consoleText,
    editorText,
    expect,
    freezeWithReplay,
    indicatorByTitle,
    indicators,
    type IndicatorInfo,
    market,
    openEditor,
    openPanel,
    pasteCode,
    readout,
    scriptPlots,
    setTimeframeUi,
    test,
    waitConsole,
    waitLoaded,
    waitReady,
} from './helpers';
import { ema, parseEs, rsi, sma } from './reference';
import * as S from './scripts';

const ENGINE_FAILED = /\[vela\] indicator "[^"]+" failed/;

async function closes(page: Page): Promise<Array<{ time: number; value: number }>> {
    const plots = await scriptPlots(page, 'VERIF');
    return plots.c!.filter((p): p is { time: number; value: number } => p.value !== null);
}

async function clickWatchRow(page: Page, symbol: string): Promise<void> {
    await openPanel(page, 'Lista de seguimiento');
    await page.locator(`[data-testid="watch-row"][data-symbol="${symbol}"]`).click();
}

async function runFromEditor(page: Page, code: string, title: string): Promise<void> {
    await pasteCode(page, code);
    await page.click('[data-testid="ed-run"]');
    await waitConsole(page, new RegExp(`«${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}» (agregado|actualizado)`));
}

// ── 1. Arranque y datos ──────────────────────────────────────────────────────────────

test('01 · la app abre sin errores', async ({ app }) => {
    const { page } = app;
    await expect(page).toHaveTitle(/Outliners Charts/);
    await expect(page.locator('[data-action-id="oc.brand"]').first()).toBeVisible();
    await expect(page.locator('#oc-splash')).toHaveCount(0);
    for (const id of ['indicators', 'oc.editor', 'oc.replay', 'oc.status', 'oc.theme', 'oc.backup']) {
        await expect(page.locator(`[data-action-id="${id}"]`).first()).toBeVisible();
    }
    for (const label of ['Lista de seguimiento', 'Alertas de precio', 'Mis indicadores', 'Probador de estrategias']) {
        await expect(page.locator(`button[aria-label="${label}"]`)).toBeVisible();
    }
    await expect(page.locator('[data-action-id="oc.status"]')).toContainText('En vivo', { timeout: 30_000 });
});

test('02 · BTC/USDT 4h con datos reales de Binance', async ({ app, request }) => {
    const { page } = app;
    expect(await market(page)).toEqual({ symbol: 'BINANCE:BTCUSDT', timeframe: '240' });
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const bars = await closes(page);
    expect(bars.length).toBeGreaterThan(1000);
    const resp = await request.get('https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=4h&limit=12');
    test.skip(!resp.ok(), `La API REST de Binance no respondió desde Node (${resp.status()})`);
    const klines = (await resp.json()) as Array<[number, string, string, string, string]>;
    const closed = klines.slice(0, -1); // the last kline is still forming
    const byTime = new Map(bars.map((b) => [b.time, b.value]));
    for (const k of closed) expect(byTime.get(k[0]), `cierre de ${new Date(k[0]).toISOString()}`).toBe(Number(k[4]));
});

test('03 · cambiar a ETH (lista) y a SOL (buscador de símbolos)', async ({ app }) => {
    const { page } = app;
    await clickWatchRow(page, 'BINANCE:ETHUSDT');
    await waitLoaded(page, 'ETHUSDT');
    expect((await market(page)).symbol).toBe('BINANCE:ETHUSDT');
    await page.locator('button', { hasText: /^ETHUSDT$/ }).first().click();
    const dialog = page.locator('[data-slot="dialog-content"]', { hasText: 'Búsqueda de símbolos' });
    await expect(dialog).toBeVisible();
    await dialog.locator('input').first().fill('SOLUSDT');
    await dialog.getByText('SOLUSDT', { exact: true }).first().click();
    await waitLoaded(page, 'SOLUSDT');
    expect((await market(page)).symbol).toMatch(/SOLUSDT/);
});

test('04 · todas las temporalidades (1m … 1M) cargan', async ({ app }) => {
    test.setTimeout(420_000); // 15 real loads in a row
    const { page } = app;
    for (const tf of ['1', '3', '5', '15', '30', '60', '120', '360', '480', '720', 'D', '3D', 'W', 'M', '240']) {
        await setTimeframeUi(page, tf);
        await waitLoaded(page, 'BTCUSDT', tf);
    }
    expect(await page.evaluate(() => window.__ocTest.unavailable)).toEqual([]);
});

test('05 · la vela actual se actualiza en tiempo real (WebSocket)', async ({ app }) => {
    const { page } = app;
    await page.evaluate(() => {
        (window as any).__closes = [];
        window.__ws.chart.on('bar', (b: { close: number }) => (window as any).__closes.push(b.close));
    });
    await expect.poll(() => page.evaluate(() => (window as any).__closes.length), { timeout: 60_000 }).toBeGreaterThan(2);
    await expect.poll(() => page.evaluate(() => new Set((window as any).__closes).size), { timeout: 90_000 }).toBeGreaterThan(1);
    await expect(page.locator('[data-action-id="oc.status"]')).toContainText('En vivo');
});

// ── 2. Indicadores estándar ─────────────────────────────────────────────────────────

test('06 · 12 indicadores simultáneos desde el buscador', async ({ app }) => {
    const { page } = app;
    const list: Array<[string, string, string]> = [
        ['simple', 'sma', 'Media móvil simple'],
        ['exponencial', 'ema', 'Media móvil exponencial'],
        ['Bollinger', 'bollinger-bands', 'Bandas de Bollinger'],
        ['RSI', 'rsi', 'Índice de fuerza relativa'],
        ['MACD', 'macd', 'MACD'],
        ['Rango verdadero', 'average-true-range', 'Rango verdadero medio'],
        ['SuperTrend', 'supertrend', 'SuperTrend'],
        ['Ichimoku', 'ichimoku-cloud', 'Nube de Ichimoku'],
        ['ponderado por volumen', 'vwap', 'Precio medio ponderado por volumen'],
        ['balance', 'on-balance-volume', 'Volumen en balance'],
        ['Estocástico', 'stochastic', 'Estocástico'],
        ['direccional', 'average-directional-index', 'Índice direccional medio'],
    ];
    for (const [q, type] of list) await addNativeFromPicker(page, q, type);
    await closeDialogs(page);
    for (const [, , title] of list) await indicatorByTitle(page, title);
    expect((await indicators(page)).length).toBeGreaterThanOrEqual(13);
    await page.screenshot({ path: 'tests/.output/06-doce-indicadores.png' });
});

test('07 · modificar parámetros de la EMA (20 → 50) y verificar el valor', async ({ app }) => {
    const { page } = app;
    await addNativeFromPicker(page, 'exponencial', 'ema');
    await closeDialogs(page);
    await indicatorByTitle(page, 'Media móvil exponencial');
    const changed = await page.evaluate(() => {
        const h = window.__ws.chart.indicators().find((i: any) => i.nativeType === 'ema');
        h.setInputs({ length: 50 });
        return h.inputValues().length;
    });
    expect(changed).toBe(50);
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const all = await closes(page);
    await freezeWithReplay(page, 100, all);
    let shown = NaN;
    let ref = NaN;
    await expect
        .poll(
            async () => {
                const frozen = await closes(page);
                const values = frozen.map((p) => p.value);
                ref = ema(values, 50).at(-1)!;
                shown = parseEs((await readout(page))['Media móvil exponencial']?.['EMA'] ?? 'NaN');
                return Math.abs(shown - ref);
            },
            { timeout: 30_000 },
        )
        .toBeLessThan(0.006);
    expect(Number.isFinite(shown) && Number.isFinite(ref)).toBe(true);
});

test('08 · agregar RSI y MACD (paneles propios)', async ({ app }) => {
    const { page } = app;
    await addNativeFromPicker(page, 'RSI', 'rsi');
    await addNativeFromPicker(page, 'MACD', 'macd');
    await closeDialogs(page);
    const r = await indicatorByTitle(page, 'Índice de fuerza relativa');
    const m = await indicatorByTitle(page, 'MACD');
    expect(r.overlay).toBe(false);
    expect(m.overlay).toBe(false);
    expect(r.paneId).not.toBe(m.paneId);
    const rd = await readout(page);
    expect(parseEs(rd['Índice de fuerza relativa']!['RSI']!)).toBeGreaterThanOrEqual(0);
    expect(Object.keys(rd['MACD'] ?? {}).length).toBeGreaterThanOrEqual(2);
});

// ── 3. Dibujos ──────────────────────────────────────────────────────────────────────

const drawings = (page: Page): Promise<Array<{ id: string; type: string; anchors: Array<{ time: number; price: number }>; locked: boolean; style: any }>> =>
    page.evaluate(() => window.__ws.chart.drawings.all());

async function drawTwoPoint(page: Page, toolLabel: string, expectedTool: string, a: [number, number], b: [number, number]): Promise<void> {
    await page.click(`button[aria-label="${toolLabel}"]`);
    expect(await page.evaluate(() => window.__ws.chart.drawings.getTool())).toBe(expectedTool);
    await clickChart(page, a[0], a[1]);
    await clickChart(page, b[0], b[1]);
}

test('09 · dibujar una línea de tendencia (barra de dibujo)', async ({ app }) => {
    const { page } = app;
    await drawTwoPoint(page, 'Líneas', 'trendline', [0.35, 0.45], [0.65, 0.3]);
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    const [d] = await drawings(page);
    expect(d!.type).toBe('trendline');
    expect(d!.anchors).toHaveLength(2);
    expect(d!.anchors[1]!.time).toBeGreaterThan(d!.anchors[0]!.time);
    expect(d!.anchors[1]!.price).toBeGreaterThan(d!.anchors[0]!.price);
});

test('10 · dibujar un retroceso de Fibonacci', async ({ app }) => {
    const { page } = app;
    await drawTwoPoint(page, 'Fibonacci', 'fibretracement', [0.3, 0.7], [0.6, 0.25]);
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    const [d] = await drawings(page);
    expect(d!.type).toBe('fibretracement');
    expect(d!.anchors).toHaveLength(2);
    await page.screenshot({ path: 'tests/.output/10-fibonacci.png' });
});

test('11 · modificar, bloquear, duplicar, eliminar, deshacer y borrar dibujos', async ({ app }) => {
    const { page } = app;
    await drawTwoPoint(page, 'Líneas', 'trendline', [0.3, 0.5], [0.6, 0.5]);
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    const before = (await drawings(page))[0]!;
    // Move it by dragging the middle of the line.
    const box = await chartBox(page);
    const mid = { x: box.x + box.width * 0.45, y: box.y + box.height * 0.5 };
    await page.mouse.click(mid.x, mid.y);
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.move(mid.x, mid.y + 40, { steps: 8 });
    await page.mouse.move(mid.x, mid.y + 80, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await drawings(page))[0]!.anchors[0]!.price).not.toBe(before.anchors[0]!.price);
    const moved = (await drawings(page))[0]!;
    expect(moved.anchors[0]!.price).toBeLessThan(before.anchors[0]!.price);
    // Style + lock via the drawings API (same calls the drawing settings use).
    await page.evaluate((id) => window.__ws.chart.drawings.update(id, { style: { lineColor: '#ff0000', lineWidth: 3 } }), moved.id);
    expect((await drawings(page))[0]!.style.lineColor).toBe('#ff0000');
    await page.evaluate((id) => window.__ws.chart.drawings.lock(id, true), moved.id);
    expect((await drawings(page))[0]!.locked).toBe(true);
    await page.evaluate((id) => window.__ws.chart.drawings.lock(id, false), moved.id);
    // Delete with the keyboard after selecting it with a click.
    await page.mouse.click(mid.x, mid.y + 80);
    await page.keyboard.press('Delete');
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
    // Undo from the top bar.
    await page.click('button[aria-label="Deshacer"]');
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    await page.evaluate((id) => window.__ws.chart.drawings.duplicate([id]), moved.id);
    await expect.poll(async () => (await drawings(page)).length).toBe(2);
    await page.evaluate(() => window.__ws.chart.drawings.clear());
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
});

// ── 4. Editor y Pine Script ─────────────────────────────────────────────────────────

test('12 · crear un indicador Pine desde cero en el editor', async ({ app }) => {
    const { page } = app;
    await openEditor(page);
    await page.click('[data-testid="ed-new"]');
    await pasteCode(page, S.FROM_SCRATCH);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('// escrito a mano');
    await expect.poll(() => editorText(page)).toContain('// escrito a mano');
    await page.click('[data-testid="ed-run"]');
    await waitConsole(page, /«Mi primer indicador» agregado/);
    const ind = await indicatorByTitle(page, 'Mi primer indicador');
    expect(ind.overlay).toBe(true);
    const hma = (await scriptPlots(page, 'Mi primer indicador'))['HMA']!;
    expect(hma.filter((p) => p.value !== null).length).toBeGreaterThan(1000);
});

test('13 · pegar un indicador Pine v5 y ejecutarlo', async ({ app }) => {
    const { page } = app;
    await runFromEditor(page, S.PASTED_V5, 'Squeeze y momentum (v5)');
    const ind = await indicatorByTitle(page, 'Squeeze y momentum (v5)');
    expect(ind.overlay).toBe(false);
    const plots = await scriptPlots(page, 'Squeeze y momentum (v5)');
    expect(Object.keys(plots)).toEqual(expect.arrayContaining(['Momentum', 'Squeeze']));
    expect(plots['Momentum']!.filter((p) => p.value !== null).length).toBeGreaterThan(1000);
    expect(await consoleText(page)).not.toMatch(/✖/);
});

test('14 · pegar un indicador Pine v6 y ejecutarlo', async ({ app }) => {
    const { page } = app;
    await runFromEditor(page, S.PASTED_V6, 'Prueba v6 · bandas y señales');
    const ind = await indicatorByTitle(page, 'Prueba v6 · bandas y señales');
    expect(ind.fills).toBeGreaterThanOrEqual(1);
    const plots = await scriptPlots(page, 'Prueba v6 · bandas y señales');
    expect(Object.keys(plots)).toEqual(expect.arrayContaining(['Superior', 'Inferior', 'Base', 'Rupturas acumuladas']));
    const count = plots['Rupturas acumuladas']!.filter((p) => p.value !== null);
    expect(count.at(-1)!.value).toBeGreaterThan(0); // var + compound assignment accumulate
    expect(await consoleText(page)).not.toMatch(/✖/);
});

test('15 · overlay=true se dibuja sobre el precio', async ({ app }) => {
    const { page } = app;
    await runFromEditor(page, S.PASTED_V6, 'Prueba v6 · bandas y señales');
    const ind = await indicatorByTitle(page, 'Prueba v6 · bandas y señales');
    const vol = (await indicators(page)).find((i) => i.nativeType === 'volume');
    expect(ind.overlay).toBe(true);
    if (vol?.paneId) expect(ind.paneId).toBe(vol.paneId);
});

test('16 · overlay=false se dibuja en un panel propio', async ({ app }) => {
    const { page } = app;
    await runFromEditor(page, S.PANE_SCRIPT, 'Oscilador en panel');
    const ind = await indicatorByTitle(page, 'Oscilador en panel');
    const vol = (await indicators(page)).find((i) => i.nativeType === 'volume');
    expect(ind.overlay).toBe(false);
    expect(ind.paneId).toBeTruthy();
    if (vol?.paneId) expect(ind.paneId).not.toBe(vol.paneId);
});

test('17 · inputs: esquema, cambio de valores y recálculo exacto', async ({ app }) => {
    const { page } = app;
    await runFromEditor(page, S.INPUTS_SCRIPT, 'Prueba de inputs');
    await indicatorByTitle(page, 'Prueba de inputs');
    const schema = await page.evaluate(() => {
        const h = window.__ws.chart.indicators().find((i: any) => (i.source ?? '').includes('Prueba de inputs'));
        return h.inputs.map((i: any) => ({ key: i.key, title: i.title, type: i.type, defval: i.defval, options: i.options }));
    });
    const byTitle = Object.fromEntries(schema.map((s: any) => [s.title, s]));
    expect(Object.keys(byTitle)).toEqual(expect.arrayContaining(['Longitud', 'Fuente', 'Mostrar línea', 'Color', 'Tipo']));
    expect(byTitle['Longitud'].defval).toBe(10);
    expect(byTitle['Tipo'].options).toEqual(['SMA', 'EMA']);
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const check = async (kind: 'SMA' | 'EMA', len: number): Promise<void> => {
        await page.evaluate(
            ([lenKey, kindKey, l, k]) => {
                const h = window.__ws.chart.indicators().find((i: any) => (i.source ?? '').includes('Prueba de inputs'));
                h.setInputs({ [lenKey as string]: l, [kindKey as string]: k });
            },
            [byTitle['Longitud'].key, byTitle['Tipo'].key, len, kind],
        );
        await expect
            .poll(
                async () => {
                    const media = (await scriptPlots(page, 'Prueba de inputs'))['Media']!;
                    const c = await closes(page);
                    const values = c.map((p) => p.value);
                    const ref = kind === 'SMA' ? sma(values, len) : ema(values, len);
                    const refByTime = new Map(c.map((p, i) => [p.time, ref[i]]));
                    let worst = 0;
                    let compared = 0;
                    for (const p of media.slice(len + 300, -2)) {
                        const r = refByTime.get(p.time);
                        if (p.value === null || r === null || r === undefined) continue;
                        worst = Math.max(worst, Math.abs(p.value - r) / Math.abs(r));
                        compared++;
                    }
                    return compared > 500 ? worst : Infinity;
                },
                { timeout: 30_000, message: `${kind}(${len})` },
            )
            .toBeLessThan(1e-9);
    };
    await check('SMA', 50);
    await check('EMA', 30);
});

test('18 · request.security a otra temporalidad (cierre diario previo)', async ({ app, request }) => {
    const { page } = app;
    await runFromEditor(page, S.MTF_SCRIPT, 'Cierre diario previo (MTF)');
    await indicatorByTitle(page, 'Cierre diario previo (MTF)');
    const resp = await request.get('https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=40');
    test.skip(!resp.ok(), `La API REST de Binance no respondió desde Node (${resp.status()})`);
    const daily = new Map(((await resp.json()) as Array<[number, string, string, string, string]>).map((k) => [k[0], Number(k[4])]));
    const prev = (await scriptPlots(page, 'Cierre diario previo (MTF)'))['Cierre D-1']!;
    const DAY = 86_400_000;
    const recent = prev.filter((p) => p.time >= Date.now() - 25 * DAY);
    let compared = 0;
    const mismatches: string[] = [];
    for (const p of recent) {
        const expected = daily.get(Math.floor(p.time / DAY) * DAY - DAY);
        if (expected === undefined) continue;
        compared++;
        if (p.value !== expected) mismatches.push(`${new Date(p.time).toISOString()}: ${p.value} ≠ ${expected}`);
    }
    expect(compared).toBeGreaterThan(100);
    expect(mismatches.slice(0, 5)).toEqual([]);
});

test('19 · error de sintaxis intencional: mensaje real con línea', async ({ app }) => {
    const { page } = app;
    app.allowErrors(ENGINE_FAILED);
    await pasteCode(page, S.SYNTAX_ERROR);
    await page.click('[data-testid="ed-run"]');
    const text = await waitConsole(page, /✖/);
    expect(text).toMatch(/línea \d+/);
    await expect(page.locator('[data-testid="editor-code"] .squiggly-error').first()).toBeAttached();
    expect((await indicators(page)).some((i) => i.title === 'Con error de sintaxis')).toBe(false);
});

test('20 · guardar el script en «Mis indicadores»', async ({ app }) => {
    const { page } = app;
    await pasteCode(page, S.FROM_SCRATCH);
    await page.click('[data-testid="ed-save"]');
    await page.fill('[data-testid="prompt-input"]', 'Mi HMA guardado');
    await page.click('[data-testid="prompt-ok"]');
    await waitConsole(page, /Guardado en «Mis indicadores» como «Mi HMA guardado»/);
    await openPanel(page, 'Mis indicadores');
    await expect(page.locator('[data-testid="lib-row"][data-name="Mi HMA guardado"]')).toBeVisible();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('oc.library') ?? '[]'));
    expect(stored.find((s: any) => s.name === 'Mi HMA guardado')?.source).toBe(S.FROM_SCRATCH);
});

test('21 · recargar la página conserva todo', async ({ app }) => {
    const { page } = app;
    await clickWatchRow(page, 'BINANCE:ETHUSDT');
    await waitLoaded(page, 'ETHUSDT');
    await setTimeframeUi(page, '60');
    await addNativeFromPicker(page, 'RSI', 'rsi');
    await closeDialogs(page);
    await runFromEditor(page, S.FROM_SCRATCH, 'Mi primer indicador');
    await drawTwoPoint(page, 'Líneas', 'trendline', [0.35, 0.45], [0.65, 0.3]);
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    await page.click('[data-action-id="oc.theme"]');
    await page.waitForTimeout(2500); // let the debounced autosaves run
    await page.reload();
    await waitReady(page);
    expect(await market(page)).toEqual({ symbol: 'BINANCE:ETHUSDT', timeframe: '60' });
    await indicatorByTitle(page, 'Índice de fuerza relativa');
    await indicatorByTitle(page, 'Mi primer indicador');
    expect(await drawings(page)).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.dataset.ocTheme)).toBe('light');
    await expect(page.locator('[data-testid="pine-editor"]')).toBeVisible();
    await expect.poll(() => editorText(page)).toBe(S.FROM_SCRATCH);
});

test('22 · al cambiar de activo los indicadores propios se recalculan', async ({ app }) => {
    const { page } = app;
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const btc = (await closes(page)).at(-1)!.value;
    expect(btc).toBeGreaterThan(5000);
    await clickWatchRow(page, 'BINANCE:ETHUSDT');
    await waitLoaded(page, 'ETHUSDT');
    await expect.poll(async () => (await closes(page)).at(-1)!.value, { timeout: 45_000 }).toBeLessThan(btc / 5);
    const eth = await closes(page);
    expect(eth.length).toBeGreaterThan(1000);
});

test('23 · exportar e importar la configuración (copia de seguridad)', async ({ app }) => {
    const { page } = app;
    await addNativeFromPicker(page, 'RSI', 'rsi');
    await closeDialogs(page);
    await indicatorByTitle(page, 'Índice de fuerza relativa');
    await pasteCode(page, S.FROM_SCRATCH);
    await page.click('[data-testid="ed-save"]');
    await page.fill('[data-testid="prompt-input"]', 'Copia de prueba');
    await page.click('[data-testid="prompt-ok"]');
    await page.click('[data-testid="ed-run"]');
    await indicatorByTitle(page, 'Mi primer indicador');
    await page.waitForTimeout(2500);
    await page.click('[data-action-id="oc.backup"]');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid="backup-export"]')]);
    const file = 'tests/.output/backup-prueba.json';
    await download.saveAs(file);
    const backup = JSON.parse(readFileSync(file, 'utf8'));
    expect(backup.app).toBe('outliners-charts');
    expect(backup.kind).toBe('backup');
    expect(backup.data.library.some((s: any) => s.name === 'Copia de prueba')).toBe(true);
    expect(backup.data.jsConsent).toBeUndefined();
    // Wipe everything with «Restablecer todo» (same dialog, still open), confirm it is gone…
    await page.getByRole('button', { name: 'Restablecer todo' }).click();
    await Promise.all([page.waitForEvent('load'), page.click('[data-testid="confirm-ok"]')]);
    await waitReady(page);
    expect((await indicators(page)).some((i) => i.title === 'Índice de fuerza relativa')).toBe(false);
    expect((await indicators(page)).some((i) => i.title === 'Mi primer indicador')).toBe(false);
    const wiped = await page.evaluate(() => JSON.parse(localStorage.getItem('oc.library') ?? '[]'));
    expect(wiped.some((s: any) => s.name === 'Copia de prueba')).toBe(false);
    // …and bring it back from the file.
    await page.click('[data-action-id="oc.backup"]');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-testid="backup-import"]')]);
    await chooser.setFiles(file);
    await Promise.all([page.waitForEvent('load'), page.click('[data-testid="confirm-ok"]')]);
    await waitReady(page);
    await indicatorByTitle(page, 'Índice de fuerza relativa');
    await indicatorByTitle(page, 'Mi primer indicador');
    const lib = await page.evaluate(() => JSON.parse(localStorage.getItem('oc.library') ?? '[]'));
    expect(lib.some((s: any) => s.name === 'Copia de prueba')).toBe(true);
});

test('23b · importar copia: solo claves conocidas y con forma válida', async ({ app }) => {
    const { page } = app;
    const file = 'tests/.output/backup-malicioso.json';
    const crafted = {
        app: 'outliners-charts',
        kind: 'backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        appVersion: 'x',
        workspace: null,
        data: {
            unknownKey: 'payload',
            jsConsent: ['injected'],
            theme: '<img src=x onerror=alert(1)>',
            editorHeight: 'tall',
            editorOpen: true,
            notifyIndicatorAlerts: 'yes',
            indicatorFavorites: ['n:rsi', 42, { bad: true }],
            library: [
                { name: 'Válido', source: '//@version=6\nindicator("V")\nplot(close)' },
                { name: 'Sin código' },
                'basura',
            ],
            alerts: [
                { id: 'a1', symbol: 'BINANCE:BTCUSDT', condition: 'above', level: 1, once: true, active: false, createdAt: 1 },
                { id: 'a2', symbol: 'BINANCE:BTCUSDT', condition: 'hack', level: 1 },
            ],
            alertLog: [{ time: 1, text: 'ok' }, { time: 'x', text: 1 }],
            watchlists: { lists: 'no', activeId: 1 },
        },
    };
    mkdirSync('tests/.output', { recursive: true });
    writeFileSync(file, JSON.stringify(crafted));
    await page.click('[data-action-id="oc.backup"]');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-testid="backup-import"]')]);
    await chooser.setFiles(file);
    await Promise.all([page.waitForEvent('load'), page.click('[data-testid="confirm-ok"]')]);
    await waitReady(page);
    const stored = await page.evaluate(() => {
        const out: Record<string, unknown> = {};
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i)!;
            if (k.startsWith('oc.')) out[k.slice(3)] = JSON.parse(localStorage.getItem(k)!);
        }
        return out;
    });
    expect(stored.unknownKey).toBeUndefined();
    expect(stored.jsConsent).toBeUndefined();
    expect(stored.theme).not.toBe('<img src=x onerror=alert(1)>');
    expect(stored.editorHeight).not.toBe('tall');
    expect(stored.editorOpen).toBe(true);
    expect(stored.notifyIndicatorAlerts).not.toBe('yes');
    expect(stored.indicatorFavorites).toEqual(['n:rsi']);
    expect((stored.library as any[]).map((s) => s.name)).toEqual(['Válido']);
    expect((stored.alerts as any[]).map((a) => a.id)).toEqual(['a1']);
    expect(stored.alertLog).toEqual([{ time: 1, text: 'ok' }]);
    expect((stored.watchlists as any)?.lists).not.toBe('no');
});

test('24 · verificación numérica de SMA, EMA y RSI (nativos y PineTS) contra una implementación independiente', async ({ app }) => {
    const { page } = app;
    await page.evaluate(() => ['sma', 'ema', 'rsi'].forEach((t) => window.__ws.chart.addNativeIndicator(t)));
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    await freezeWithReplay(page, 150, await closes(page));
    let report: Record<string, number> = {};
    await expect
        .poll(
            async () => {
                const plots = await scriptPlots(page, 'VERIF');
                const c = plots.c!.map((p) => p.value!);
                const refSma = sma(c, 20);
                const refEma = ema(c, 20);
                const refRsi = rsi(c, 14);
                const rd = await readout(page);
                const worst = (key: 'sma' | 'ema' | 'rsi', ref: Array<number | null>): number => {
                    let w = 0;
                    plots[key]!.forEach((p, i) => {
                        if (i < 200 || p.value === null || ref[i] === null) return;
                        w = Math.max(w, Math.abs(p.value - ref[i]!));
                    });
                    return w;
                };
                report = {
                    nativeSma: Math.abs(parseEs(rd['Media móvil simple']!['SMA']!) - refSma.at(-1)!),
                    nativeEma: Math.abs(parseEs(rd['Media móvil exponencial']!['EMA']!) - refEma.at(-1)!),
                    nativeRsi: Math.abs(parseEs(rd['Índice de fuerza relativa']!['RSI']!) - refRsi.at(-1)!),
                    pinetsSma: worst('sma', refSma),
                    pinetsEma: worst('ema', refEma),
                    pinetsRsi: worst('rsi', refRsi),
                    bars: c.length,
                };
                return Math.max(report.nativeSma!, report.nativeEma!, report.nativeRsi!) < 0.006 && report.pinetsSma! < 1e-6 && report.pinetsEma! < 1e-6 && report.pinetsRsi! < 1e-6;
            },
            { timeout: 45_000 },
        )
        .toBe(true);
    test.info().annotations.push({ type: 'diferencias máximas', description: JSON.stringify(report) });
    console.log('Verificación numérica:', JSON.stringify(report));
});

// ── 5. Modo PineTS JavaScript, seguridad e IA ──────────────────────────────────────

test('25b · modo JavaScript: un script que inunda de mensajes se detiene', async ({ app }) => {
    const { page } = app;
    app.allowErrors(ENGINE_FAILED);
    await openEditor(page);
    await page.selectOption('[data-testid="editor-mode"]', 'pinets-js');
    await pasteCode(page, S.JS_FLOOD);
    await page.click('[data-testid="ed-add"]');
    await page.getByRole('button', { name: /Entiendo el riesgo/ }).click();
    await waitConsole(page, /demasiados mensajes/);
    // The app stays usable: a correct script still runs afterwards.
    await pasteCode(page, S.JS_OK);
    await page.click('[data-testid="ed-add"]');
    await page.getByRole('button', { name: /Entiendo el riesgo/ }).click();
    await waitConsole(page, /«JS de prueba» agregado/);
});

test('25c · texto de scripts (título, etiquetas, plots) nunca se interpreta como HTML', async ({ app }) => {
    const { page } = app;
    await addScriptApi(page, S.PINE_HTML_TEXT, 'oc-test-html');
    await indicatorByTitle(page, '<img src=x onerror=window.__xss=1>');
    await page.mouse.move(800, 400);
    await page.waitForTimeout(2000);
    // The payload does reach the DOM (legend), as plain text.
    expect(await page.evaluate(() => document.body.innerText.includes('<img src=x onerror=window.__xss=1>'))).toBe(true);
    expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
    expect(await page.locator('img[src="x"], b[onmouseover]').count()).toBe(0);
});

test('25 · modo JavaScript: pide permiso, corre aislado y bloquea la red', async ({ app }) => {
    const { page } = app;
    app.allowErrors(ENGINE_FAILED);
    await openEditor(page);
    await page.selectOption('[data-testid="editor-mode"]', 'pinets-js');
    await pasteCode(page, S.JS_NETWORK);
    await page.click('[data-testid="ed-add"]');
    await expect(page.locator('.oc-consent')).toBeVisible();
    await page.getByRole('button', { name: 'Cancelar' }).click();
    await waitConsole(page, /Ejecución cancelada/);
    expect((await indicators(page)).some((i) => i.title === 'JS con red')).toBe(false);
    await page.click('[data-testid="ed-add"]');
    await page.getByRole('button', { name: /Entiendo el riesgo/ }).click();
    await waitConsole(page, /deshabilitado en el entorno aislado/);
    // A correct script runs (new code → asks again) and matches the reference SMA.
    await pasteCode(page, S.JS_OK);
    await page.click('[data-testid="ed-add"]');
    await page.getByRole('button', { name: /Entiendo el riesgo/ }).click();
    await waitConsole(page, /«JS de prueba» agregado/);
    await indicatorByTitle(page, 'JS de prueba');
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const js = (await scriptPlots(page, 'JS de prueba'))['SMA 30 JS']!;
    const c = await closes(page);
    const ref = new Map(sma(c.map((p) => p.value), 30).map((v, i) => [c[i]!.time, v]));
    let worst = 0;
    for (const p of js.slice(100, -2)) if (p.value !== null) worst = Math.max(worst, Math.abs(p.value - ref.get(p.time)!));
    expect(worst).toBeLessThan(1e-6);
});

test('26 · «Adaptar con IA» copia el prompt completo con versión, error y código', async ({ app }) => {
    const { page } = app;
    app.allowErrors(ENGINE_FAILED);
    const bad = '//@version=5\nindicator("Función inexistente")\nx = ta.foobarbaz(close, 3)\nplot(x)';
    await pasteCode(page, bad);
    await page.click('[data-testid="ed-run"]');
    await waitConsole(page, /foobarbaz is not a function/);
    await page.click('[data-testid="ed-ai"]');
    await waitConsole(page, /Prompt «Adaptar con IA» copiado/);
    const prompt = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    expect(prompt.startsWith('Convierte el siguiente indicador de TradingView escrito en Pine Script a código compatible con PineTS de LuxAlgo.')).toBe(true);
    expect(prompt).toContain('Versión de PineTS:\n0.13.1');
    expect(prompt).toMatch(/Error de ejecución:\n.*foobarbaz is not a function/);
    expect(prompt).toContain(bad);
    expect(prompt).not.toContain('[INSERTAR AUTOMÁTICAMENTE]');
});

// ── 6. Herramientas extra ──────────────────────────────────────────────────────────

test('27 · alerta de precio: se crea, se dispara y queda en el historial', async ({ app }) => {
    const { page } = app;
    await openPanel(page, 'Alertas de precio');
    await page.selectOption('[data-testid="alert-condition"]', 'below');
    await page.fill('[data-testid="alert-level"]', '100000000');
    await page.click('[data-testid="alert-create"]');
    await expect(page.locator('[data-testid="alert-row"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="alert-row"]').first()).toContainText('disparada', { timeout: 30_000 });
    const log = await page.evaluate(() => JSON.parse(localStorage.getItem('oc.alertLog') ?? '[]'));
    expect(log.length).toBeGreaterThanOrEqual(1);
});

test('28 · probador de estrategias con la estrategia de ejemplo', async ({ app }) => {
    const { page } = app;
    await openPanel(page, 'Mis indicadores');
    await page.locator('[data-testid="lib-row"][data-name="Estrategia de ejemplo · Cruce EMA"] [data-testid="lib-add"]').click();
    await indicatorByTitle(page, 'Estrategia de ejemplo · Cruce EMA');
    await openPanel(page, 'Probador de estrategias');
    const metrics = page.locator('[data-testid="tester-metrics"]');
    await expect(metrics).toContainText('Beneficio neto', { timeout: 30_000 });
    const text = await metrics.innerText();
    const trades = Number(/Operaciones cerradas\s+(\d+)/.exec(text)?.[1]);
    expect(trades).toBeGreaterThan(0);
    expect(text).toMatch(/Factor de beneficio\s+[\d,∞—]+/);
    expect(text).toMatch(/Drawdown máximo/);
    expect(text).toMatch(/Comisiones pagadas/);
    await expect(page.locator('.oc-equity-line')).toBeAttached();
    expect(await page.locator('[data-testid="tester-trades"] tr').count()).toBeGreaterThan(trades * 0.5);
});

test('29 · Bar Replay: sin datos futuros, avanzar y salir', async ({ app }) => {
    const { page } = app;
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const lastReal = (await closes(page)).at(-1)!.time;
    await page.click('[data-action-id="oc.replay"]');
    await page.click('[data-testid="replay-pick"]');
    await clickChart(page, 0.5, 0.5);
    await expect(page.locator('[data-testid="replay-status"]')).toContainText('faltan', { timeout: 30_000 });
    const cursor = await page.evaluate(() => window.__ws.replay.state.cursorTime);
    expect(cursor).toBeLessThan(lastReal);
    await expect.poll(async () => (await closes(page)).at(-1)!.time, { timeout: 30_000 }).toBe(cursor);
    await page.click('[data-testid="replay-step"]');
    await expect.poll(() => page.evaluate(() => window.__ws.replay.state.cursorTime)).toBe(cursor + 4 * 3600_000);
    await expect.poll(async () => (await closes(page)).at(-1)!.time, { timeout: 30_000 }).toBe(cursor + 4 * 3600_000);
    await page.click('[data-testid="replay-exit"]');
    await expect.poll(() => page.evaluate(() => window.__ws.replay.state.active)).toBe(false);
    await expect.poll(async () => (await closes(page)).at(-1)!.time, { timeout: 45_000 }).toBeGreaterThanOrEqual(lastReal);
});

test('30 · lista de seguimiento: precios en vivo, agregar y quitar', async ({ app }) => {
    const { page } = app;
    await openPanel(page, 'Lista de seguimiento');
    const btcRow = page.locator('[data-testid="watch-row"][data-symbol="BINANCE:BTCUSDT"]');
    await expect(btcRow).toContainText(/\d{2}\.\d{3},\d{2}/, { timeout: 30_000 });
    const shown = parseEs(/(\d{1,3}(?:\.\d{3})+,\d{2})/.exec(await btcRow.innerText())![1]!);
    const chartClose = await page.evaluate(() => new Promise<number>((r) => window.__ws.chart.on('bar', (b: { close: number }) => r(b.close))));
    expect(Math.abs(shown - chartClose) / chartClose).toBeLessThan(0.01);
    await page.fill('[data-testid="watch-add"]', 'FILUSDT');
    await page.locator('.oc-suggest-item').filter({ hasText: 'FILUSDT' }).first().click();
    const fil = page.locator('[data-testid="watch-row"][data-symbol="BINANCE:FILUSDT"]');
    await expect(fil).toBeVisible();
    await fil.hover();
    await fil.locator('button[aria-label="Quitar de la lista"]').click();
    await expect(fil).toHaveCount(0);
});

test('31 · multi-gráfico (2 paneles) con sincronización de símbolo', async ({ app }) => {
    const { page } = app;
    await page.evaluate(() => window.__ws.setLayout('2h'));
    await expect.poll(() => page.evaluate(() => window.__ws.cells().length)).toBe(2);
    await expect
        .poll(() => page.evaluate(() => window.__ws.cells().every((c: any) => c.chart.renderer.dataWindowReadout()?.ohlc != null)), { timeout: 45_000 })
        .toBe(true);
    await page.evaluate(() => window.__ws.sync.set('symbol', true));
    await clickWatchRow(page, 'BINANCE:SOLUSDT');
    await expect.poll(() => page.evaluate(() => window.__ws.cells().map((c: any) => c.symbol))).toEqual(['BINANCE:SOLUSDT', 'BINANCE:SOLUSDT']);
    await page.screenshot({ path: 'tests/.output/31-multigrafico.png' });
});

test('32 · otros proveedores: Coinbase, Hyperliquid y HIP-3', async ({ app }) => {
    const { page } = app;
    for (const sym of ['COINBASE:BTC-USD', 'HYPERLIQUID:HYPE', 'HYPERLIQUID:xyz:GOLD']) {
        await page.evaluate((s) => window.__ws.active.setSymbol(s), sym);
        await waitLoaded(page, sym.split(':').slice(1).join(':'));
    }
    expect(await page.evaluate(() => window.__ocTest.unavailable)).toEqual([]);
});

test('33 · tipos de gráfico (velas, Heikin Ashi, línea, barras, área)', async ({ app }) => {
    const { page } = app;
    for (const style of ['heikinashi', 'line', 'bars', 'area', 'baseline', 'candles']) {
        await page.evaluate((s) => window.__ws.active.setPriceStyle(s), style);
        await expect.poll(() => page.evaluate(() => window.__ws.active.priceStyle)).toBe(style);
    }
});

test('34 · tema claro / oscuro', async ({ app }) => {
    const { page } = app;
    // Brandbook: the logo is white on dark backgrounds and black on white ones.
    const logoColor = () => page.locator('[data-action-id="oc.brand"] svg').first().evaluate((el) => getComputedStyle(el).color);
    expect(await logoColor()).toBe('rgb(255, 255, 255)');
    await page.click('[data-action-id="oc.theme"]');
    expect(await page.evaluate(() => document.documentElement.dataset.ocTheme)).toBe('light');
    expect(await logoColor()).toBe('rgb(0, 0, 0)');
    await page.screenshot({ path: 'tests/.output/34-tema-claro.png' });
    await page.click('[data-action-id="oc.theme"]');
    expect(await page.evaluate(() => document.documentElement.dataset.ocTheme)).toBe('dark');
    expect(await logoColor()).toBe('rgb(255, 255, 255)');
});

test('35 · historial progresivo: al llegar a la vela más antigua se carga más', async ({ app }) => {
    const { page } = app;
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await indicatorByTitle(page, 'VERIF');
    const before = await closes(page);
    expect(before.length).toBe(3000);
    for (let i = 0; i < 40; i++) {
        await page.evaluate(() => window.__ws.chart.panBy(-1));
        await page.waitForTimeout(250);
    }
    await expect.poll(async () => (await closes(page)).length, { timeout: 60_000 }).toBeGreaterThan(5000);
    const after = await closes(page);
    expect(after[0]!.time).toBeLessThan(before[0]!.time);
    const byTime = new Map(after.map((p) => [p.time, p.value]));
    const changed = before.slice(0, -2).filter((p) => byTime.get(p.time) !== p.value).length;
    expect(changed, 'velas ya cargadas que cambiaron').toBe(0);
});

// ── 8. Más Pine: objetos de dibujo, arrays, funciones propias y switch ────────────────

test('36 · Pine: dibujos (label/line/box), arrays, funciones propias y switch v6', async ({ app }) => {
    const { page } = app;
    await addScriptApi(page, S.VERIF, 'oc-test-verif');
    await addScriptApi(page, S.PINE_DRAWINGS, 'oc-test-drawings');
    await addScriptApi(page, S.PINE_ARRAYS, 'oc-test-arrays');
    await addScriptApi(page, S.PINE_SWITCH, 'oc-test-switch');
    const objects = async () => {
        const d = (await indicators(page)).find((i) => i.title === 'Dibujos Pine');
        return d ? { labels: d.labels, lines: d.lines, boxes: d.boxes } : null;
    };
    // label.new on every pivot, capped by max_labels_count=50; line.new and box.new once, on the last bar.
    await expect.poll(objects, { timeout: 45_000 }).toEqual({ labels: 50, lines: 1, boxes: 1 });
    // Live ticks re-run the last bar: its line and box must be replaced, not piled up.
    const ticks = await page.evaluate(() => window.__ocTest.ticks);
    await expect.poll(() => page.evaluate(() => window.__ocTest.ticks), { timeout: 60_000 }).toBeGreaterThan(ticks + 2);
    await page.waitForTimeout(1500);
    expect(await objects()).toEqual({ labels: 50, lines: 1, boxes: 1 });

    const seriesCount = (i: IndicatorInfo) => Object.values(i.series).reduce((a, b) => a + b, 0);
    expect(seriesCount(await indicatorByTitle(page, 'Arrays y funciones'))).toBe(5);
    expect(seriesCount(await indicatorByTitle(page, 'Switch y tipos'))).toBe(2);

    // Values against the independent reference, matched by bar time; the forming bar is skipped.
    const c = await closes(page);
    const v = c.map((p) => p.value);
    const [refAvg, refSma10, refEma10, refRsi] = [sma(v, 20), sma(v, 10), ema(v, 10), rsi(v, 14)];
    const arrays = await scriptPlots(page, 'Arrays y funciones');
    const sw = await scriptPlots(page, 'Switch y tipos');
    for (const [k, p] of Object.entries(arrays)) expect(p.filter((x) => x.value !== null).length, `valores de «${k}»`).toBeGreaterThan(1000);
    const byTime = (arr: Array<{ time: number; value: number | null }>) => new Map(arr.map((p) => [p.time, p.value]));
    const [avg, dif, val, up] = [byTime(arrays['Media array']!), byTime(arrays['Dif']!), byTime(sw['Valor']!), byTime(sw['Sube']!)];
    const worst = { avg: 0, dif: 0, rsi: 0, subeErrors: 0, compared: 0 };
    for (let i = 200; i < c.length - 1; i++) {
        const t = c[i]!.time;
        const [a, d, r, u, rPrev] = [avg.get(t), dif.get(t), val.get(t), up.get(t), val.get(c[i - 1]!.time)];
        if (a == null || d == null || r == null || u == null || rPrev == null) continue;
        worst.compared += 1;
        worst.avg = Math.max(worst.avg, Math.abs(a - refAvg[i]!));
        worst.dif = Math.max(worst.dif, Math.abs(d - (refSma10[i]! - refEma10[i]!)));
        worst.rsi = Math.max(worst.rsi, Math.abs(r - refRsi[i]!));
        if (u !== (r > rPrev ? 1 : 0)) worst.subeErrors += 1;
    }
    console.log('Pine avanzado:', JSON.stringify(worst));
    expect(worst.compared, 'velas comparadas (ninguna vacía)').toBe(c.length - 201);
    expect(worst.avg).toBeLessThan(1e-6);
    expect(worst.dif).toBeLessThan(1e-6);
    expect(worst.rsi).toBeLessThan(1e-6);
    expect(worst.subeErrors).toBe(0);
});

// ── 9. Perpetuos de Binance ───────────────────────────────────────────────────────────

test('37 · perpetuos de Binance: velas en vivo por WebSocket y precios en la lista', async ({ app, request }) => {
    const { page } = app;
    await page.evaluate(() => {
        (window as any).__perp = [];
        window.__ws.chart.on('bar', (b: { close: number }) => (window as any).__perp.push(b.close));
    });
    await page.evaluate(() => window.__ws.active.setSymbol('BINANCE:BTCUSDT.P'));
    await waitLoaded(page, 'BTCUSDT.P');
    await page.evaluate(() => ((window as any).__perp = []));
    // Several live candles well before the 15 s after which a silent stream would fall back to polling.
    await expect.poll(() => page.evaluate(() => (window as any).__perp.length), { timeout: 10_000 }).toBeGreaterThan(2);
    const last = await page.evaluate(() => (window as any).__perp.at(-1) as number);
    const resp = await request.get('https://fapi.binance.com/fapi/v1/ticker/price?symbol=BTCUSDT');
    if (resp.ok()) {
        const ref = Number(((await resp.json()) as { price: string }).price);
        expect(Math.abs(last - ref) / ref, `cierre en vivo ${last} vs. API de futuros ${ref}`).toBeLessThan(0.005);
    }
    // Watchlist «Perpetuos»: the Binance perpetual shows a price and it moves.
    await openPanel(page, 'Lista de seguimiento');
    await page.selectOption('[data-testid="watch-list-select"]', 'perps');
    const row = page.locator('[data-testid="watch-row"][data-symbol="BINANCE:BTCUSDT.P"]');
    await expect(row).toContainText(/\d{2}\.\d{3},\d+/, { timeout: 20_000 });
    const first = await row.innerText();
    await expect.poll(() => row.innerText(), { timeout: 45_000 }).not.toBe(first);
});

// ── 10. Datos que la app no tiene y valores enormes ───────────────────────────────────

test('38 · datos que la app no tiene: aviso claro; valores enormes en escala compacta', async ({ app }) => {
    const { page } = app;
    await runFromEditor(page, S.PINE_MISSING_DATA, 'Datos ausentes');
    const text = await waitConsole(page, /pide datos que Outliners Charts no tiene/);
    for (const sym of ['ECONOMICS:USGDP', 'TVC:DXY']) expect(text).toContain(sym);
    expect(text, 'símbolo solo presente en un comentario').not.toContain('CNM2');
    expect(text, 'Binance sí tiene datos').not.toContain('BINANCE:ETHUSDT');
    expect(text).toContain('no es un problema de escala');
    // The missing series really are empty (nothing drawn off-screen), while the Binance one is full.
    const plots = await scriptPlots(page, 'Datos ausentes');
    for (const k of ['PBI EE. UU.', 'Índice dólar']) expect(plots[k]!.every((p) => p.value === null), `«${k}» vacía`).toBe(true);
    expect(plots['ETH']!.filter((p) => p.value !== null).length).toBeGreaterThan(1000);
    // Hundreds of trillions: compact on the fixed-width price axis, every digit in the legend.
    const big = plots['Valor enorme']!.filter((p) => p.value !== null).at(-1)!.value!;
    expect(big).toBeGreaterThan(1e12);
    const shown = await page.evaluate((v) => {
        const fmt = window.__ws.chart.i18n.format;
        return {
            axis: fmt.price(v, { decimals: 2, surface: 'priceAxis' }),
            legend: fmt.price(v, { decimals: 2, surface: 'legend' }),
            price: fmt.price(42720.12, { decimals: 2, surface: 'priceAxis' }),
        };
    }, big);
    expect(shown.axis).toMatch(/^\d{1,3}(,\d{1,2})?\s?B$/); // e.g. «123,5 B» (billones)
    expect(shown.legend).toMatch(/^\d{1,3}(\.\d{3}){4},\d{2}$/);
    expect(shown.price, 'los precios normales no cambian').toBe('42720,12');
});

// ── 11. Datos macro: M2 por economía y tipos de cambio ──────────────────────────────────

test('39 · datos macro: un M2 global con ECONOMICS:/FX_IDC: y fuentes oficiales', async ({ app, request }) => {
    const { page } = app;
    await runFromEditor(page, S.PINE_GLOBAL_M2, 'M2 global (prueba)');
    // Every symbol is served: no missing-data warning, and the approximate series are named.
    const text = await waitConsole(page, /Datos macro aproximados/);
    expect(text).not.toContain('pide datos que Outliners Charts no tiene');
    for (const code of ['FIM2', 'INM2', 'PHM2', 'MXM2']) expect(text).toContain(code);
    expect(text, 'solo en un comentario').not.toContain('KRM2');

    // The sum of 21 economies in dollars has a value on every bar, of the size TradingView shows.
    const plots = await scriptPlots(page, 'M2 global (prueba)');
    const total = plots['M2 global (USD)']!;
    expect(total.length).toBeGreaterThan(1000);
    expect(total.every((p) => p.value !== null), 'M2 global en todas las velas').toBe(true);
    const last = total.at(-1)!.value!;
    console.log('M2 global (USD):', last.toExponential(4));
    expect(last).toBeGreaterThan(9e13);
    expect(last).toBeLessThan(1.6e14);

    // Operations are computed from the same series the local server publishes, on the last bar.
    const api = await page.evaluate(async () => {
        const lastOf = async (path: string): Promise<number> => ((await (await fetch(path)).json()) as { points: number[][] }).points.at(-1)![1]!;
        return { eum2: await lastOf('/api/macro/m2/EUM2'), eur: await lastOf('/api/macro/fx/EUR'), usm2: await lastOf('/api/macro/m2/USM2') };
    });
    const eu = plots['Zona euro (USD)']!.at(-1)!.value!;
    expect(Math.abs(eu / (api.eum2 * api.eur) - 1)).toBeLessThan(1e-9);
    const parens = plots['EE. UU. + zona euro (billones)']!.at(-1)!.value!;
    expect(Math.abs(parens / ((api.usm2 + api.eum2 * api.eur) / 1e12) - 1)).toBeLessThan(1e-9);

    // The label on the last bar, as in TradingView's version of these scripts.
    expect((await indicatorByTitle(page, 'M2 global (prueba)')).labels).toBe(1);
    const label = await page.evaluate(async () => {
        const chart = window.__ws.chart;
        const id = chart.inspect().indicators.find((i: { title: string }) => i.title === 'M2 global (prueba)').id;
        const ctx = await chart.indicators().find((h: { id: string }) => h.id === id).context();
        return JSON.stringify(ctx.variables).match(/M2 global: [\d.]+ B/)?.[0] ?? null;
    });
    expect(label).toBe(`M2 global: ${Number((last / 1e12).toFixed(2))} B`);

    // An independent check of one series against its publisher: ECONOMICS:USM2 is the Federal
    // Reserve's M2 (FRED M2SL, in billions of dollars), last month published.
    const fred = await request.get('https://fred.stlouisfed.org/graph/fredgraph.csv?id=M2SL&cosd=2024-01-01');
    if (fred.ok()) {
        const rows = (await fred.text()).trim().split(/\r?\n/).slice(1);
        const ref = Number(rows.at(-1)!.split(',')[1]) * 1e9;
        expect(Math.abs(api.usm2 / ref - 1), `USM2 ${api.usm2} vs. FRED ${ref}`).toBeLessThan(1e-9);
    }
});

// ── 12. Argentina (BYMA) vía data912 ────────────────────────────────────────────────────

interface BymaLiveRow {
    symbol: string;
    kind: 'stocks' | 'cedears';
    price: number;
}

async function bymaLive(page: Page, ticker: string): Promise<BymaLiveRow | undefined> {
    return page.evaluate(async (t) => {
        const res = await fetch('/api/byma/live');
        const body = (await res.json()) as { rows?: BymaLiveRow[] };
        return body.rows?.find((r) => r.symbol === t);
    }, ticker);
}

/** Refusals other than the 4h → 1D switch a BYMA symbol makes when opened on the default 4h chart (S8). */
const otherRefusals = (page: Page): Promise<unknown[]> =>
    page.evaluate(() => window.__ocTest.unavailable.filter((e) => !((e as { reason: string; timeframe: string }).reason === 'timeframe' && (e as { timeframe: string }).timeframe === '240')));

const loadedBars = (page: Page, symbol: string, timeframe: string): Promise<number> =>
    page.evaluate(([s, tf]) => Math.max(0, ...window.__ocTest.loads.filter((l) => l.symbol.includes(s!) && l.timeframe === tf).map((l) => l.bars)), [symbol, timeframe]);

test('40 · Argentina: BYMA:GGAL con velas diarias y precio en vivo en la lista', async ({ app, request }) => {
    const { page } = app;
    // The local proxy answers the live panels and the daily history of a BYMA stock.
    const live = await bymaLive(page, 'GGAL');
    expect(live?.kind).toBe('stocks');
    expect(live!.price).toBeGreaterThan(0);
    const hist = await request.get('/api/byma/history/stocks/GGAL');
    expect(hist.status()).toBe(200);
    expect(((await hist.json()) as { bars: number[][] }).bars.length).toBeGreaterThan(1000);
    // Strict ticker validation: anything else is refused without asking data912.
    for (const path of ['/api/byma/history/stocks/ggal%2F..', '/api/byma/history/stocks/..', '/api/byma/history/bonds/GGAL']) {
        const res = await request.get(path);
        expect(res.status(), path).toBeGreaterThanOrEqual(400);
        expect(res.status(), path).toBeLessThan(500);
        expect(((await res.json()) as { error: string }).error, path).toBeTruthy();
    }

    await page.evaluate(() => window.__ws.active.setSymbol('BYMA:GGAL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('D'));
    await waitLoaded(page, 'GGAL', 'D');
    expect(await page.evaluate(() => window.__ws.chart.market.provider)).toBe('byma');
    expect(await loadedBars(page, 'GGAL', 'D')).toBeGreaterThan(200);
    expect(await otherRefusals(page)).toEqual([]);

    // Intraday: data912 has daily history only, so the chart stays on 1D (see test 42b).
    await page.evaluate(() => window.__ws.active.setTimeframe('1'));
    await expect.poll(async () => (await otherRefusals(page)).length).toBeGreaterThan(0);
    await expect.poll(async () => (await market(page)).timeframe).toBe('D');

    // The watchlist shows the live BYMA price (the same snapshot the proxy serves).
    await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('oc.watchlists') ?? 'null') ?? { lists: [], favorites: [], sort: 'manual' };
        s.lists = [{ id: 'ar', name: 'Argentina (prueba)', symbols: ['BYMA:GGAL', 'BYMA:AAPL'] }, ...(s.lists ?? [])];
        s.activeId = 'ar';
        s.favorites ??= [];
        s.sort ??= 'manual';
        localStorage.setItem('oc.watchlists', JSON.stringify(s));
    });
    await page.reload();
    await waitReady(page);
    await openPanel(page, 'Lista de seguimiento');
    const row = page.locator('[data-testid="watch-row"][data-symbol="BYMA:GGAL"]');
    await expect(row).toContainText(/\d+(\.\d{3})*,\d{2}/, { timeout: 30_000 });
    const shown = parseEs(/(\d+(?:\.\d{3})*,\d{2})/.exec(await row.innerText())![1]!);
    const now = await bymaLive(page, 'GGAL');
    expect(Math.abs(shown - now!.price) / now!.price).toBeLessThan(0.02);
});

test('41 · Argentina: un CEDEAR (BYMA:AAPL) carga su historia diaria', async ({ app }) => {
    const { page } = app;
    expect((await bymaLive(page, 'AAPL'))?.kind).toBe('cedears');
    await page.evaluate(() => window.__ws.active.setSymbol('BYMA:AAPL'));
    await page.evaluate(() => window.__ws.active.setTimeframe('D'));
    await waitLoaded(page, 'AAPL', 'D');
    expect(await loadedBars(page, 'AAPL', 'D')).toBeGreaterThan(200);
    // Weekly bars are aggregated from the daily history.
    await page.evaluate(() => window.__ws.active.setTimeframe('W'));
    await waitLoaded(page, 'AAPL', 'W');
    expect(await otherRefusals(page)).toEqual([]);
});

test('42 · Argentina: un ticker inexistente avisa que no está disponible', async ({ app, request }) => {
    const { page } = app;
    // data912 answers 200 with {"Error": …}: the proxy turns it into a clear 404.
    const api = await request.get('/api/byma/history/stocks/ZZZZ9');
    expect(api.status()).toBe(404);
    expect(((await api.json()) as { error: string }).error).toBe('BYMA:ZZZZ9 no está disponible (data912 no tiene ese ticker)');
    await page.evaluate(() => window.__ws.active.setSymbol('BYMA:ZZZZ9'));
    await expect(page.locator('.vela-toast').filter({ hasText: 'BYMA:ZZZZ9 no está disponible' })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.__ocTest.unavailable.length)).toBeGreaterThan(0);
    // The app keeps working: another symbol loads afterwards.
    await page.evaluate(() => window.__ws.active.setSymbol('BINANCE:ETHUSDT'));
    await waitLoaded(page, 'ETHUSDT');
});

test('42b · Argentina: en una temporalidad intradía pasa solo a diario y avisa por qué', async ({ app }) => {
    const { page } = app;
    const notice = page.locator('.vela-toast').filter({ hasText: 'data912 solo tiene historial diario' });
    // The app opens on a 4h crypto chart.
    expect((await market(page)).timeframe).toBe('240');

    // Opening a BYMA symbol there switches the chart to daily bars and says why.
    await page.evaluate(() => window.__ws.active.setSymbol('BYMA:GGAL'));
    await expect.poll(async () => (await market(page)).timeframe, { timeout: 30_000 }).toBe('D');
    expect(await page.evaluate(() => window.__ws.active.timeframe)).toBe('D');
    await waitLoaded(page, 'GGAL', 'D');
    expect(await loadedBars(page, 'GGAL', 'D')).toBeGreaterThan(200);
    await expect(notice).toBeVisible({ timeout: 10_000 });
    await expect(notice).toContainText('BYMA:GGAL');
    await expect(page.locator('.vela-toast').filter({ hasText: 'Datos no disponibles' })).toHaveCount(0);

    // Picking an intraday timeframe on a BYMA symbol goes back to daily too.
    const loadsBefore = await page.evaluate(() => window.__ocTest.loads.length);
    await page.evaluate(() => window.__ws.active.setTimeframe('60'));
    await expect.poll(() => page.evaluate((n) => window.__ocTest.loads.slice(n).some((l) => l.symbol.includes('GGAL') && l.timeframe === 'D' && l.bars > 200), loadsBefore), { timeout: 30_000 }).toBe(true);
    expect((await market(page)).timeframe).toBe('D');
    expect(await page.evaluate(() => window.__ws.active.timeframe)).toBe('D');

    // Other sources are not affected: a crypto symbol keeps an intraday timeframe.
    await page.evaluate(() => window.__ws.active.setSymbol('BINANCE:ETHUSDT'));
    await page.evaluate(() => window.__ws.active.setTimeframe('240'));
    await waitLoaded(page, 'ETHUSDT', '240');
    await page.waitForTimeout(1500);
    expect((await market(page)).timeframe).toBe('240');
    expect(await page.evaluate(() => window.__ws.active.timeframe)).toBe('240');
    expect(await page.evaluate(() => window.__ocTest.unavailable.filter((e) => !String((e as { symbol: string }).symbol).includes('GGAL')))).toEqual([]);
});

// ── Seguridad ────────────────────────────────────────────────────────────────────────

test('43 · CSP estricta: sin violaciones al cargar, cambiar de cripto y correr Pine', async ({ app }) => {
    const { page } = app;
    const consoleCsp: string[] = [];
    page.on('console', (m) => {
        if (/Content Security Policy/i.test(m.text())) consoleCsp.push(m.text());
    });
    // Init scripts run before any page script (and are not subject to the page CSP): reload so the
    // listener also sees violations raised while the app boots.
    await page.addInitScript(() => {
        const w = window as unknown as { __cspViolations: string[] };
        w.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => w.__cspViolations.push(`${e.effectiveDirective} ← ${e.blockedURI}`));
    });
    const res = await page.reload();
    await waitReady(page);
    const meta = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? null);
    const policy = meta ?? (await res?.headerValue('content-security-policy')) ?? '';
    const directive = (name: string): string => policy.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? '';
    expect(directive('object-src')).toBe("object-src 'none'");
    expect(directive('script-src')).toMatch(/^script-src 'self'/);
    expect(directive('script-src')).not.toContain("'unsafe-inline'");
    expect(directive('script-src')).not.toContain("'unsafe-eval'");
    expect(directive('frame-src')).toBe("frame-src 'self'");
    expect(directive('connect-src')).toMatch(/^connect-src 'self' /);
    expect(directive('connect-src')).not.toMatch(/(\s|^)\*(\s|$)|https:(\s|$)|wss:(\s|$)/);
    // Crypto feeds of every provider, then the Pine editor running a script in the sandbox.
    for (const sym of ['BINANCE:ETHUSDT', 'COINBASE:BTC-USD', 'HYPERLIQUID:HYPE']) {
        await page.evaluate((s) => window.__ws.active.setSymbol(s), sym);
        await waitLoaded(page, sym.split(':').slice(1).join(':'));
    }
    await runFromEditor(page, S.PASTED_V5, 'Squeeze y momentum (v5)');
    await indicatorByTitle(page, 'Squeeze y momentum (v5)');
    expect(await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)).toEqual([]);
    expect(consoleCsp).toEqual([]);
});
