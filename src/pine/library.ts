// «Mis indicadores»: the personal script library, stored locally (localStorage `oc.library`).
import { Emitter, load, save, uid } from '../app/storage';
import { EXAMPLES } from './examples';
import { parseMeta, type ScriptLanguage } from './scripts';

export interface LibraryScript {
    id: string;
    name: string;
    description: string;
    source: string;
    language: ScriptLanguage;
    category: string;
    favorite: boolean;
    createdAt: number;
    updatedAt: number;
    exampleKey?: string;
}

export const CATEGORIES = ['Tendencia', 'Momentum', 'Volatilidad', 'Volumen', 'Señales', 'Estrategias', 'Multi-timeframe', 'Otros'];

const KEY = 'library';
export const libraryChanged = new Emitter<void>();

let cache: LibraryScript[] | null = null;

export function sanitize(raw: unknown): LibraryScript | null {
    const r = raw as Partial<LibraryScript> | null;
    if (!r || typeof r.source !== 'string' || typeof r.name !== 'string') return null;
    const now = Date.now();
    return {
        id: typeof r.id === 'string' && r.id ? r.id : uid('s'),
        name: r.name.slice(0, 120) || 'Sin título',
        description: typeof r.description === 'string' ? r.description.slice(0, 500) : '',
        source: r.source,
        language: r.language === 'pinets-js' ? 'pinets-js' : 'pine',
        category: typeof r.category === 'string' && r.category ? r.category : 'Otros',
        favorite: r.favorite === true,
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : now,
        updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : now,
        ...(typeof r.exampleKey === 'string' ? { exampleKey: r.exampleKey } : {}),
    };
}

export function scripts(): LibraryScript[] {
    if (!cache) {
        const stored = load<unknown[] | null>(KEY, null);
        if (stored === null) {
            cache = [];
            seedExamples(false);
        } else {
            cache = (Array.isArray(stored) ? stored : []).map(sanitize).filter((s): s is LibraryScript => s !== null);
        }
    }
    return cache;
}

function persist(): void {
    save(KEY, cache);
    libraryChanged.emit();
}

export const getScript = (id: string): LibraryScript | undefined => scripts().find((s) => s.id === id);

export function createScript(data: Pick<LibraryScript, 'source' | 'language'> & Partial<LibraryScript>): LibraryScript {
    const now = Date.now();
    const meta = parseMeta(data.source);
    const s: LibraryScript = {
        id: uid('s'),
        name: data.name?.trim() || meta.title,
        description: data.description ?? '',
        source: data.source,
        language: data.language,
        category: data.category ?? (meta.kind === 'strategy' ? 'Estrategias' : 'Otros'),
        favorite: data.favorite ?? false,
        createdAt: now,
        updatedAt: now,
        ...(data.exampleKey ? { exampleKey: data.exampleKey } : {}),
    };
    scripts().unshift(s);
    persist();
    return s;
}

export function updateScript(id: string, patch: Partial<Omit<LibraryScript, 'id' | 'createdAt'>>): LibraryScript | undefined {
    const s = getScript(id);
    if (!s) return undefined;
    Object.assign(s, patch, { updatedAt: Date.now() });
    persist();
    return s;
}

export function deleteScript(id: string): void {
    cache = scripts().filter((s) => s.id !== id);
    persist();
}

export function duplicateScript(id: string): LibraryScript | undefined {
    const s = getScript(id);
    if (!s) return undefined;
    return createScript({ ...s, name: `${s.name} (copia)`, favorite: false, exampleKey: undefined });
}

/** Adds the shipped examples that are missing (all of them on first run). Returns how many. */
export function seedExamples(notify = true): number {
    const list = cache ?? scripts();
    const have = new Set(list.map((s) => s.exampleKey).filter(Boolean));
    const now = Date.now();
    let n = 0;
    for (const ex of [...EXAMPLES].reverse()) {
        if (have.has(ex.key)) continue;
        list.unshift({
            id: uid('s'),
            name: ex.name,
            description: ex.description,
            source: ex.source,
            language: ex.language,
            category: ex.category,
            favorite: ex.key === 'demo',
            createdAt: now,
            updatedAt: now,
            exampleKey: ex.key,
        });
        n++;
    }
    cache = list;
    if (notify) persist();
    else save(KEY, cache);
    return n;
}

/** JSON export of the whole library (also part of the full backup). */
export const exportLibrary = (): LibraryScript[] => scripts().map((s) => ({ ...s }));

/** Merge scripts from a backup or a library export; same id ⇒ replaced. Returns the count. */
export function importLibrary(items: unknown): number {
    if (!Array.isArray(items)) return 0;
    let n = 0;
    for (const raw of items) {
        const s = sanitize(raw);
        if (!s) continue;
        const i = scripts().findIndex((x) => x.id === s.id);
        if (i >= 0) scripts()[i] = s;
        else scripts().push(s);
        n++;
    }
    persist();
    return n;
}

export const fileExtension = (language: ScriptLanguage): string => (language === 'pinets-js' ? '.js' : '.pine');

export const safeFileName = (name: string): string =>
    name.normalize('NFKD').replace(/[^\w\- .()]+/g, '').trim().replace(/\s+/g, '_').slice(0, 80) || 'script';

/** Language of an imported file: by extension, then by the `//@version` marker. */
export function languageOfFile(fileName: string, source: string): ScriptLanguage {
    if (/\.(js|ts|mjs)$/i.test(fileName)) return 'pinets-js';
    if (/\.pine$/i.test(fileName)) return 'pine';
    return parseMeta(source).version !== null ? 'pine' : 'pinets-js';
}
