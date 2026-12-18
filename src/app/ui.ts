// Small DOM + dialog helpers shared by the app's panels (built on Vela's UI kit Dialog).
import { Dialog } from '@luxalgo/vela/ui';
import { iconMarkup } from '@luxalgo/vela/ui';

type Attrs = Record<string, string | number | boolean | undefined | null>;

/** `h('button.oc-btn', { title: 'x' }, 'Texto')` — tiny hyperscript. */
export function h<K extends keyof HTMLElementTagNameMap>(sel: K | `${K}.${string}`, attrs: Attrs = {}, ...children: Array<Node | string | null | undefined | false>): HTMLElementTagNameMap[K] {
    const [tag, ...classes] = sel.split('.');
    const el = document.createElement(tag as K);
    if (classes.length) el.className = classes.join(' ');
    for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'text') el.textContent = String(v);
        else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
    return el;
}

export function icon(id: string): HTMLElement {
    const span = h('span.oc-icon', { 'aria-hidden': 'true' });
    span.innerHTML = iconMarkup(id) ?? '';
    return span;
}

/** A compact button: icon and/or text, with a tooltip. */
export function btn(label: string, opts: { icon?: string; text?: string; cls?: string; onClick?: (e: MouseEvent) => void; testid?: string } = {}): HTMLButtonElement {
    const b = h('button.oc-btn', { type: 'button', title: label, 'aria-label': label, 'data-testid': opts.testid });
    if (opts.cls) b.className += ' ' + opts.cls;
    if (opts.icon) b.append(icon(opts.icon));
    if (opts.text !== undefined) b.append(h('span', { text: opts.text }));
    if (opts.onClick) b.addEventListener('click', opts.onClick);
    return b;
}

function openDialog(host: HTMLElement, title: string, content: HTMLElement, footer: HTMLElement, onClose: () => void): Dialog {
    const dlg: Dialog = new Dialog({
        title,
        content,
        footer,
        host,
        closeOnBackdrop: true,
        onOpenChange: (open) => {
            if (!open) {
                onClose();
                setTimeout(() => dlg.destroy(), 300);
            }
        },
    });
    dlg.show();
    return dlg;
}

export function confirmDialog(host: HTMLElement, title: string, message: string, okLabel = 'Aceptar', danger = false): Promise<boolean> {
    return new Promise((resolve) => {
        let done = false;
        const finish = (v: boolean): void => {
            if (done) return;
            done = true;
            resolve(v);
            dlg.hide();
        };
        const body = h('div.oc-dialog-text', { text: message });
        const cancel = h('button.oc-btn', { type: 'button', text: 'Cancelar' });
        const ok = h(danger ? 'button.oc-btn.oc-btn-danger' : 'button.oc-btn.oc-btn-primary', { type: 'button', text: okLabel, 'data-testid': 'confirm-ok' });
        const footer = h('div.oc-dialog-actions', {}, cancel, ok);
        const dlg = openDialog(host, title, body, footer, () => finish(false));
        cancel.onclick = () => finish(false);
        ok.onclick = () => finish(true);
    });
}

export function promptDialog(host: HTMLElement, title: string, label: string, value = ''): Promise<string | null> {
    return new Promise((resolve) => {
        let done = false;
        const finish = (v: string | null): void => {
            if (done) return;
            done = true;
            resolve(v);
            dlg.hide();
        };
        const input = h('input.oc-input', { type: 'text', value, 'aria-label': label, 'data-testid': 'prompt-input' });
        const body = h('label.oc-field', {}, h('span', { text: label }), input);
        const cancel = h('button.oc-btn', { type: 'button', text: 'Cancelar' });
        const ok = h('button.oc-btn.oc-btn-primary', { type: 'button', text: 'Aceptar', 'data-testid': 'prompt-ok' });
        const footer = h('div.oc-dialog-actions', {}, cancel, ok);
        const dlg = openDialog(host, title, body, footer, () => finish(null));
        cancel.onclick = () => finish(null);
        ok.onclick = () => finish(input.value.trim() || null);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') finish(input.value.trim() || null);
        });
        setTimeout(() => {
            input.focus();
            input.select();
        }, 50);
    });
}

/** A searchable pick list; resolves with the chosen item or null. */
export function pickDialog<T>(host: HTMLElement, title: string, items: T[], render: (item: T) => { label: string; detail?: string }): Promise<T | null> {
    return new Promise((resolve) => {
        let done = false;
        const finish = (v: T | null): void => {
            if (done) return;
            done = true;
            resolve(v);
            dlg.hide();
        };
        const search = h('input.oc-input', { type: 'search', placeholder: 'Buscar…', 'aria-label': 'Buscar' });
        const list = h('div.oc-pick-list');
        const paint = (): void => {
            const q = search.value.trim().toLowerCase();
            list.replaceChildren();
            for (const item of items) {
                const r = render(item);
                if (q && !`${r.label} ${r.detail ?? ''}`.toLowerCase().includes(q)) continue;
                const row = h('button.oc-pick-row', { type: 'button' }, h('span.oc-pick-label', { text: r.label }), r.detail ? h('span.oc-pick-detail', { text: r.detail }) : null);
                row.onclick = () => finish(item);
                list.append(row);
            }
            if (!list.childElementCount) list.append(h('div.oc-empty', { text: 'Sin resultados.' }));
        };
        search.addEventListener('input', paint);
        paint();
        const body = h('div.oc-pick', {}, search, list);
        const cancel = h('button.oc-btn', { type: 'button', text: 'Cerrar' });
        const dlg = openDialog(host, title, body, h('div.oc-dialog-actions', {}, cancel), () => finish(null));
        cancel.onclick = () => finish(null);
        setTimeout(() => search.focus(), 50);
    });
}

export const fmtDate = (ms: number): string =>
    new Date(ms).toLocaleString('es', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
