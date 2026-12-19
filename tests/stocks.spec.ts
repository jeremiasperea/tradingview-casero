// Stock watchlists (US via Alpaca, Argentina via BYMA/data912): defaults, seeding of existing
// profiles and how BYMA rows are shown.
import type { Page } from '@playwright/test';
import { expect, openPanel, test, waitReady } from './helpers';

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

    // US stocks have no source yet: rows show without a price and the app keeps working.
    await page.selectOption('[data-testid="watch-list-select"]', US.id);
    const aapl = page.locator('[data-testid="watch-row"][data-symbol="ALPACA:AAPL"]');
    await expect(aapl).toContainText('AAPL');
    await expect(aapl.locator('.oc-price')).toHaveText('—');
    await expect(page.locator('.oc-watch-foot .oc-note')).toContainText('Alpaca');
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
