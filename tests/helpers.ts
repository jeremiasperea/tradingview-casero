import { test as base, expect, type Page } from '@playwright/test';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
    interface Window {
        __ws: any;
        __ocTest: { loads: Array<{ symbol: string; timeframe: string; bars: number }>; ticks: number; unavailable: unknown[] };
    }
}

export interface App {
    page: Page;
    errors: string[];
    /** Console errors matching this pattern are expected by the test (e.g. an intentional script error). */
    allowErrors(re: RegExp): void;
}

/** Wait until the workspace exists, the first chart load finished and the splash is gone. */
export async function waitReady(page: Page): Promise<void> {
    await page.waitForFunction(() => !!window.__ws, null, { timeout: 60_000 });
    await page.evaluate(() => window.__ws.chart.ready());
    await page.waitForFunction(() => !document.getElementById('oc-splash'), null, { timeout: 30_000 });
    await page.evaluate(() => {
        const t: Window['__ocTest'] = { loads: [], ticks: 0, unavailable: [] };
        window.__ocTest = t;
        const chart = window.__ws.chart;
        chart.on('load:end', (e: any) => t.loads.push(e));
        chart.on('bar', () => (t.ticks += 1));
        chart.on('data:unavailable', (e: any) => t.unavailable.push(e));
    });
}

/** Every test gets a fresh browser context (empty localStorage) and fails on unexpected console errors. */
export const test = base.extend<{ app: App }>({
    app: async ({ page }, use) => {
        const errors: string[] = [];
        const allowed: RegExp[] = [];
        // Vela's symbol lists load coin logos from the Ledger icon CDN; coins without a logo answer
        // 404 (the list just shows a letter). Those are expected; any other 404 fails the test.
        // The local Alpaca proxy answers 404 for a US ticker that does not exist (a «no está
        // disponible» message by design).
        const unexpected404: string[] = [];
        page.on('response', (r) => {
            if (r.status() === 404 && !/^https:\/\/crypto-icons\.ledger\.com\//.test(r.url()) && !/^http:\/\/127\.0\.0\.1:\d+\/api\/alpaca\/bars\//.test(r.url())) unexpected404.push(r.url());
        });
        page.on('console', (m) => {
            if (m.type() === 'error') errors.push(m.text());
        });
        page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
        await page.goto('/');
        await waitReady(page);
        await use({ page, errors, allowErrors: (re) => void allowed.push(re) });
        expect(unexpected404, 'Recursos inexistentes (404)').toEqual([]);
        const icon404 = /^Failed to load resource: the server responded with a status of 404/;
        // Chrome itself logs these when a market stream is closed while frames are still in flight
        // (fast timeframe/symbol switches). The app had already closed that socket on purpose; any
        // other WebSocket failure still fails the test, and test 05 checks that live data arrives.
        const closingRace = /^WebSocket connection to 'wss:\/\/[^']+' failed: (Ping received after close|WebSocket is closed before the connection is established)/;
        const unexpected = errors.filter((e) => !allowed.some((re) => re.test(e)) && !icon404.test(e) && !closingRace.test(e));
        expect(unexpected, 'Errores inesperados en la consola del navegador').toEqual([]);
    },
});
export { expect };

// ── Chart state ─────────────────────────────────────────────────────────────────────

export const market = (page: Page): Promise<{ symbol: string; timeframe: string }> =>
    page.evaluate(() => {
        const m = window.__ws.chart.market;
        return { symbol: m.symbol, timeframe: m.timeframe };
    });

/** Resolves once the active chart finished loading a market matching `symbol` (substring) / `timeframe`. */
export async function waitLoaded(page: Page, symbol: string, timeframe?: string): Promise<void> {
    await expect
        .poll(
            () =>
                page.evaluate(
                    ([s, tf]) => window.__ocTest.loads.some((l) => l.symbol.includes(s!) && (!tf || l.timeframe === tf) && l.bars > 0),
                    [symbol, timeframe ?? ''],
                ),
            { timeout: 60_000, message: `carga de ${symbol} ${timeframe ?? ''}` },
        )
        .toBe(true);
}

export interface IndicatorInfo {
    id: string;
    title: string;
    overlay: boolean;
    paneId?: string;
    native: boolean;
    nativeType?: string;
    series: Record<string, number>;
    fills: number;
    labels: number;
    lines: number;
    boxes: number;
    tables: number;
    barColors: number;
    trades: number;
}

export const indicators = (page: Page): Promise<IndicatorInfo[]> => page.evaluate(() => window.__ws.chart.inspect().indicators);

export async function indicatorByTitle(page: Page, title: string): Promise<IndicatorInfo> {
    let found: IndicatorInfo | undefined;
    await expect
        .poll(
            async () => {
                found = (await indicators(page)).find((i) => i.title === title && Object.values(i.series).some((n) => n > 0));
                return !!found;
            },
            { timeout: 45_000, message: `indicador «${title}» calculado` },
        )
        .toBe(true);
    return found!;
}

/** Full plot history of an app script (PineTS engine context), keyed by plot title. Waits (up to
 *  20 s) while the script is (re)starting — e.g. right after a replay starts or inputs change. */
export async function scriptPlots(page: Page, title: string): Promise<Record<string, Array<{ time: number; value: number | null }>>> {
    return page.evaluate(async (t) => {
        const chart = window.__ws.chart;
        const deadline = Date.now() + 20_000;
        for (;;) {
            const ids = chart.inspect().indicators.filter((i: any) => i.title === t).map((i: any) => i.id);
            const handle = chart.indicators().find((h: any) => ids.includes(h.id));
            const ctx = handle ? await handle.context() : null;
            const plots = (ctx?.plots ?? {}) as Record<string, Array<{ time: number; value: unknown }>>;
            if (Object.values(plots).some((a) => a.length > 0)) {
                const out: Record<string, Array<{ time: number; value: number | null }>> = {};
                for (const [k, arr] of Object.entries(plots)) {
                    out[k] = arr.map((p) => ({ time: p.time, value: typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : null }));
                }
                return out;
            }
            if (Date.now() > deadline) throw new Error(`Sin datos calculados para «${t}»`);
            await new Promise((r) => setTimeout(r, 250));
        }
    }, title);
}

/** Add a Pine script directly through the chart API (used for verification helpers, not for UI tests). */
export async function addScriptApi(page: Page, source: string, id: string): Promise<void> {
    const res = await page.evaluate(
        async ([src, sid]) => {
            const r = await window.__ws.chart.runIndicator(src, { id: sid, language: 'pine' });
            return { ok: r.ok, error: r.error ? String(r.error.message ?? r.error) : null };
        },
        [source, id],
    );
    expect(res.error).toBeNull();
    expect(res.ok).toBe(true);
}

/** Freeze the data with a bar replay `barsBack` bars before the end, so every calculation sees the same bars. */
export async function freezeWithReplay(page: Page, barsBack: number, closes: Array<{ time: number }>): Promise<number> {
    const from = closes[closes.length - 1 - barsBack]!.time;
    await page.evaluate(async (t) => {
        const ws = window.__ws;
        const started = new Promise((r) => ws.replay.on('replay:start', r));
        ws.replay.start({ from: t });
        await started;
    }, from);
    return from;
}

/** Data-window readout of the last visible bar: group name → row label → value text. */
export const readout = (page: Page): Promise<Record<string, Record<string, string>>> =>
    page.evaluate(() => {
        const rd = window.__ws.chart.renderer.dataWindowReadout();
        const out: Record<string, Record<string, string>> = {};
        for (const g of rd?.groups ?? []) {
            out[g.name] = {};
            for (const r of g.rows) out[g.name]![r.label] = r.value;
        }
        return out;
    });

// ── UI helpers ──────────────────────────────────────────────────────────────────────

export async function setTimeframeUi(page: Page, tf: string): Promise<void> {
    await page.click('button[aria-label^="Temporalidad"]');
    await page.click(`li[role="menuitem"][data-value="${tf}"]`);
    await expect.poll(async () => (await market(page)).timeframe).toBe(tf);
}

export async function openPicker(page: Page): Promise<void> {
    if (await page.locator('[data-testid="picker-list"]').isVisible()) return;
    await page.click('[data-action-id="indicators"]');
    await page.waitForSelector('[data-testid="picker-list"]');
}

export async function addNativeFromPicker(page: Page, query: string, type: string): Promise<void> {
    await openPicker(page);
    await page.fill('[data-testid="picker-search"]', query);
    await page.locator(`[data-testid="picker-row"][data-key="n:${type}"]`).first().click();
}

export async function closeDialogs(page: Page): Promise<void> {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
}

export async function openPanel(page: Page, label: string): Promise<void> {
    const btn = page.locator(`button[aria-label="${label}"]`);
    if ((await btn.getAttribute('data-active')) === 'true') return;
    await btn.click();
}

export async function openEditor(page: Page): Promise<void> {
    if (!(await page.locator('[data-testid="pine-editor"]').isVisible())) await page.click('[data-action-id="oc.editor"]');
    await page.waitForSelector('[data-testid="editor-code"] .monaco-editor', { timeout: 60_000 });
}

/** Paste code into the Monaco editor through the real clipboard (like a user pasting a script). */
export async function pasteCode(page: Page, code: string): Promise<void> {
    await openEditor(page);
    await page.evaluate((t) => navigator.clipboard.writeText(t), code);
    await page.locator('[data-testid="editor-code"] .monaco-editor .view-lines').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+V');
    await expect.poll(() => editorText(page)).toBe(code.replace(/\r\n/g, '\n'));
}

export const editorText = (page: Page): Promise<string> =>
    page.evaluate(() => {
        // Monaco keeps the model text; read it through the DOM-independent API if exposed.
        const m = (window as any).monaco?.editor?.getModels?.()[0];
        if (m) return m.getValue();
        return JSON.parse(localStorage.getItem('oc.editorDoc') ?? '{}').source ?? '';
    });

export const consoleText = (page: Page): Promise<string> => page.locator('[data-testid="editor-console"]').innerText();

/** Wait for a new console line matching `re` (after the given count of lines). */
export async function waitConsole(page: Page, re: RegExp): Promise<string> {
    let text = '';
    await expect
        .poll(
            async () => {
                text = await consoleText(page);
                return re.test(text);
            },
            { timeout: 45_000, message: `consola del editor: ${re}` },
        )
        .toBe(true);
    return text;
}

/** Click a point of the main price pane at fractions of its width/height. */
export async function clickChart(page: Page, fx: number, fy: number): Promise<void> {
    const box = await chartBox(page);
    await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
}

export async function chartBox(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
    const box = await page.locator('canvas[role="application"]').first().boundingBox();
    if (!box) throw new Error('No se encontró el lienzo del gráfico');
    // Keep away from the price axis (right) and the time axis (bottom).
    return { x: box.x, y: box.y, width: box.width - 90, height: box.height - 60 };
}
