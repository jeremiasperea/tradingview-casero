// Full JSON backup: the chart workspace document (layouts, charts, drawings, indicators and
// their parameters, scripts on the charts) plus every app store (library, watchlists, alerts,
// preferences). JavaScript-mode consents are never exported nor imported: a backup can't make
// code run without the user's permission on this machine.
import { registerWidgetAction, type WidgetContext } from '@luxalgo/vela/plugin';
import { Dialog } from '@luxalgo/vela/ui';
import { VERSIONS, workspace } from './app';
import { sanitize as sanitizeLibraryScript } from '../pine/library';
import { appKeys, downloadText, pickFile, WORKSPACE_KEY } from './storage';
import { confirmDialog, h } from './ui';

const NEVER = new Set(['jsConsent']);

// Every store a backup may restore, with the check applied before writing it. A check returns
// the value to store, or undefined to drop it. Keys not listed here are never imported.
type Check = (value: unknown) => unknown;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bool: Check = (v) => (typeof v === 'boolean' ? v : undefined);
const strings: Check = (v) => (Array.isArray(v) ? v.filter(isStr) : undefined);
const CONDITIONS = new Set(['cross', 'crossUp', 'crossDown', 'above', 'below']);
const SORTS = new Set(['manual', 'name', 'change', 'price']);

const STORES: Record<string, Check> = {
    theme: (v) => (v === 'dark' || v === 'light' ? v : undefined),
    editorOpen: bool,
    notifyIndicatorAlerts: bool,
    editorHeight: (v) => (isNum(v) ? v : undefined),
    indicatorFavorites: strings,
    editorDoc: (v) =>
        isObj(v) && isStr(v.source) && isStr(v.name)
            ? {
                  name: v.name,
                  source: v.source,
                  language: v.language === 'pinets-js' ? 'pinets-js' : 'pine',
                  ...(isStr(v.libId) ? { libId: v.libId } : {}),
                  ...(isStr(v.linkedId) ? { linkedId: v.linkedId } : {}),
              }
            : undefined,
    library: (v) => (Array.isArray(v) ? v.map(sanitizeLibraryScript).filter((s) => s !== null) : undefined),
    alerts: (v) =>
        Array.isArray(v)
            ? v
                  .filter((a) => isObj(a) && isStr(a.id) && isStr(a.symbol) && isNum(a.level) && CONDITIONS.has(a.condition as string))
                  .map((a) => ({
                      id: a.id,
                      symbol: a.symbol,
                      condition: a.condition,
                      level: a.level,
                      once: a.once === true,
                      active: a.active === true,
                      createdAt: isNum(a.createdAt) ? a.createdAt : Date.now(),
                      ...(isNum(a.triggeredAt) ? { triggeredAt: a.triggeredAt } : {}),
                      ...(isStr(a.note) ? { note: a.note } : {}),
                  }))
            : undefined,
    alertLog: (v) => (Array.isArray(v) ? v.filter((e) => isObj(e) && isNum(e.time) && isStr(e.text)).map((e) => ({ time: e.time, text: e.text })) : undefined),
    watchlists: (v) => {
        if (!isObj(v) || !Array.isArray(v.lists)) return undefined;
        const lists = v.lists
            .filter((l) => isObj(l) && isStr(l.id) && isStr(l.name) && Array.isArray(l.symbols))
            .map((l) => ({ id: l.id, name: l.name, symbols: (l.symbols as unknown[]).filter(isStr) }));
        if (!lists.length) return undefined;
        return {
            lists,
            activeId: isStr(v.activeId) ? v.activeId : lists[0]!.id,
            favorites: strings(v.favorites) ?? [],
            sort: SORTS.has(v.sort as string) ? v.sort : 'manual',
            // Stock lists already offered once (src/watchlist/store.ts); absent in older backups.
            seeded: strings(v.seeded),
        };
    },
};

/** The value a backup may store under `key`, or undefined when the key or its value is not accepted. */
export function acceptStore(key: string, value: unknown): unknown {
    if (NEVER.has(key) || !Object.hasOwn(STORES, key)) return undefined;
    return STORES[key]!(value);
}

export interface BackupFile {
    app: 'outliners-charts';
    kind: 'backup';
    version: 1;
    exportedAt: string;
    appVersion: string;
    workspace: unknown;
    data: Record<string, unknown>;
}

export function buildBackup(): BackupFile {
    const data: Record<string, unknown> = {};
    for (const key of appKeys()) {
        if (NEVER.has(key)) continue;
        try {
            data[key] = JSON.parse(localStorage.getItem('oc.' + key) ?? 'null');
        } catch {
            /* skip unreadable keys */
        }
    }
    return {
        app: 'outliners-charts',
        kind: 'backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        appVersion: VERSIONS.app,
        workspace: workspace()?.getState() ?? null,
        data,
    };
}

export function exportBackup(): void {
    downloadText(`outliners-charts-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`, JSON.stringify(buildBackup(), null, 2), 'application/json');
}

/** Checks that `raw` is an Outliners Charts backup. Returns an error message or null. */
export function validateBackup(raw: unknown): string | null {
    const b = raw as Partial<BackupFile> | null;
    if (!b || b.app !== 'outliners-charts' || b.kind !== 'backup' || typeof b.data !== 'object' || b.data === null) {
        return 'El archivo no es una copia de seguridad de Outliners Charts.';
    }
    if (b.workspace !== null && (typeof b.workspace !== 'object' || !Array.isArray((b.workspace as { charts?: unknown }).charts))) {
        return 'La copia de seguridad no contiene un estado de gráficos válido.';
    }
    return null;
}

/** Replaces the stored app state with a (validated) backup. Must run before the workspace exists. */
export function applyBackup(raw: unknown): string | null {
    const error = validateBackup(raw);
    if (error) return error;
    const b = raw as BackupFile;
    for (const key of appKeys()) if (!NEVER.has(key)) localStorage.removeItem('oc.' + key);
    for (const [key, value] of Object.entries(b.data)) {
        const accepted = acceptStore(key, value);
        if (accepted !== undefined) localStorage.setItem('oc.' + key, JSON.stringify(accepted));
    }
    if (b.workspace) localStorage.setItem(WORKSPACE_KEY, JSON.stringify(b.workspace));
    else localStorage.removeItem(WORKSPACE_KEY);
    return null;
}

// Vela saves the live workspace on `beforeunload`, so writing storage and then reloading would
// be overwritten by the old state. Imports and resets are therefore queued in sessionStorage and
// applied on the next start, before the workspace is created (see runPendingBootAction in main).
const PENDING_KEY = 'oc-pending-boot';
type BootAction = { kind: 'import'; backup: unknown } | { kind: 'reset' };

function scheduleBootAction(action: BootAction, ctx: WidgetContext): void {
    try {
        sessionStorage.setItem(PENDING_KEY, JSON.stringify(action));
    } catch {
        ctx.toast('No se pudo preparar la operación (¿archivo demasiado grande?).', 'error');
        return;
    }
    location.reload();
}

/** Runs a queued import/reset. Call before creating the workspace; returns a message to show. */
export function runPendingBootAction(): { message: string; kind: 'success' | 'error' } | null {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PENDING_KEY);
    try {
        const action = JSON.parse(raw) as BootAction;
        if (action.kind === 'reset') {
            for (const key of appKeys()) localStorage.removeItem('oc.' + key);
            localStorage.removeItem(WORKSPACE_KEY);
            return { message: 'Configuración restablecida.', kind: 'success' };
        }
        if (action.kind === 'import') {
            const error = applyBackup(action.backup);
            return error ? { message: error, kind: 'error' } : { message: 'Copia de seguridad importada.', kind: 'success' };
        }
    } catch {
        /* fall through */
    }
    return { message: 'No se pudo aplicar la operación pendiente.', kind: 'error' };
}

export async function importBackup(ctx: WidgetContext): Promise<void> {
    const [file] = await pickFile('.json,application/json');
    if (!file) return;
    let parsed: unknown;
    try {
        parsed = JSON.parse(await file.text());
    } catch {
        ctx.toast('El archivo no es un JSON válido', 'error');
        return;
    }
    const error = validateBackup(parsed);
    if (error) {
        ctx.toast(error, 'error');
        return;
    }
    if (!(await confirmDialog(ctx.host, 'Importar copia de seguridad', 'Se reemplazará la configuración actual (gráficos, dibujos, indicadores, scripts, listas, alertas y preferencias) por la del archivo. La aplicación se recargará.', 'Importar y recargar', true))) return;
    scheduleBootAction({ kind: 'import', backup: parsed }, ctx);
}

function backupMenu(ctx: WidgetContext): void {
    const exportBtn = h('button.oc-btn.oc-btn-primary', { type: 'button', text: 'Exportar copia de seguridad (.json)', 'data-testid': 'backup-export' });
    const importBtn = h('button.oc-btn', { type: 'button', text: 'Importar copia de seguridad…', 'data-testid': 'backup-import' });
    const resetBtn = h('button.oc-btn.oc-btn-danger', { type: 'button', text: 'Restablecer todo' });
    const body = h(
        'div.oc-form',
        {},
        h('p', { text: 'Todo se guarda automáticamente en este navegador (último activo, temporalidad, indicadores y parámetros, dibujos, scripts, listas, alertas, tema y diseños). Usa la copia de seguridad para moverlo a otro equipo o guardarlo aparte.' }),
        exportBtn,
        importBtn,
        h('p.oc-muted', { text: 'Por seguridad, la copia no incluye los permisos de ejecución de código JavaScript: se vuelven a pedir.' }),
        resetBtn,
    );
    const dlg: Dialog = new Dialog({ title: 'Copia de seguridad', content: body, host: ctx.host, closeOnBackdrop: true, onOpenChange: (o) => !o && setTimeout(() => dlg.destroy(), 300) });
    exportBtn.onclick = () => {
        exportBackup();
        ctx.toast('Copia de seguridad exportada', 'success');
    };
    importBtn.onclick = () => {
        dlg.hide();
        void importBackup(ctx);
    };
    resetBtn.onclick = async () => {
        dlg.hide();
        if (!(await confirmDialog(ctx.host, 'Restablecer todo', 'Se borrarán gráficos, dibujos, scripts, listas, alertas y preferencias guardados en este navegador. ¿Continuar?', 'Borrar todo', true))) return;
        scheduleBootAction({ kind: 'reset' }, ctx);
    };
    dlg.show();
}

export function registerBackup(): void {
    registerWidgetAction({
        id: 'oc.backup',
        target: 'topbar',
        icon: 'oc-backup',
        iconOnly: true,
        label: 'Copia de seguridad (exportar / importar)',
        run: (ctx) => backupMenu(ctx),
    });
}
