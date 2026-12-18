// Local data service for `ECONOMICS:` (M2 money supply) and `FX:` / `FX_IDC:` (exchange rates).
//
// Runs inside the Vite server that INICIAR.bat starts (dev and preview): the browser asks
//   GET /api/macro/m2/<CODE>   → that economy's M2 in its own currency (src/market/macro-catalog.ts)
//   GET /api/macro/fx/<CUR>    → US dollars per one unit of <CUR>, daily
// and gets `{ points: [[periodStartEpochMs, value], ...], source, url, updatedAt, stale? }`.
// Every series is downloaded from an official, free source that needs no API key, normalised
// to base units (no millions/billions) and cached on disk (node_modules/.cache/outliners-macro),
// so the browser never depends on a source's CORS headers and a source that is down falls back
// to the last good copy (flagged `stale`). Nothing here is invented: a series that cannot be
// fetched and has no cached copy answers an error, and the chart shows it as missing (na).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Plugin } from 'vite';
import { FX_CURRENCIES, M2_BY_CODE } from '../src/market/macro-catalog.ts';

type Point = [number, number];
interface Payload {
    id: string;
    source: string;
    url: string;
    updatedAt: string;
    stale?: boolean;
    points: Point[];
}
interface Fetched {
    url: string;
    points: Point[];
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OutlinersCharts/1.0 (uso personal)';
const START_YEAR = 1999;
const HOURS = 3_600_000;
/** A copy younger than this is served as is. */
const FRESH = { m2: 12 * HOURS, fx: 6 * HOURS } as const;
/** An older copy younger than this is served at once while a fresh one downloads. */
const SERVE_WHILE_REFRESHING = 3 * 24 * HOURS;
/** After a failed download, wait this long before asking the source again. */
const RETRY_AFTER_FAILURE = 10 * 60_000;
/** Requests at once to one host: the ECB's API slows to a crawl when asked several things together. */
const PER_HOST = 2;

// ── Fetch + parse helpers ───────────────────────────────────────────────────────────────

const hosts = new Map<string, { active: number; waiting: Array<() => void> }>();

/** Run `run` holding one of the PER_HOST request slots of `url`'s host (shared with server/byma.ts). */
export async function withHostSlot<T>(url: string, run: () => Promise<T>): Promise<T> {
    const host = new URL(url).host;
    let q = hosts.get(host);
    if (!q) hosts.set(host, (q = { active: 0, waiting: [] }));
    if (q.active >= PER_HOST) await new Promise<void>((resolve) => q.waiting.push(resolve));
    else q.active++;
    try {
        return await run();
    } finally {
        const next = q.waiting.shift();
        if (next) next(); // the slot passes straight to the next request
        else q.active--;
    }
}

/** Upstream responses larger than this are rejected instead of being buffered in memory. */
const MAX_BODY_BYTES = 20 * 1024 * 1024;

export async function readCapped(res: Response, url: string): Promise<string> {
    const tooLarge = (): Error => new Error(`Respuesta demasiado grande de ${new URL(url).host} (más de ${MAX_BODY_BYTES / 1024 / 1024} MB)`);
    if (Number(res.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
        await res.body?.cancel();
        throw tooLarge();
    }
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
            await reader.cancel();
            throw tooLarge();
        }
        chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
}

async function fetchText(url: string, accept = '*/*'): Promise<string> {
    return withHostSlot(url, async () => {
        let last: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(45_000) });
                if (!res.ok) throw new Error(`HTTP ${res.status} de ${new URL(url).host}`);
                return await readCapped(res, url);
            } catch (err) {
                last = err;
            }
        }
        throw last instanceof Error ? last : new Error(String(last));
    });
}

const monthStart = (y: number, m: number): number => Date.UTC(y, m - 1, 1);
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Split one CSV line (double quotes, any one-char separator). */
function csvCells(line: string, sep = ','): string[] {
    const out: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i]!;
        if (quoted) {
            if (c === '"' && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else if (c === '"') quoted = false;
            else cur += c;
        } else if (c === '"') quoted = true;
        else if (c === sep) {
            out.push(cur);
            cur = '';
        } else cur += c;
    }
    out.push(cur);
    return out;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && v.trim() !== '.' ? Number(v) : NaN);

/** Ascending, one value per time, finite values only, scaled to base units. */
function clean(points: Point[], scale = 1): Point[] {
    const byTime = new Map<number, number>();
    for (const [t, v] of points) if (Number.isFinite(t) && Number.isFinite(v)) byTime.set(t, v * scale);
    return [...byTime.entries()].sort((a, b) => a[0] - b[0]);
}

// ── Sources ─────────────────────────────────────────────────────────────────────────────

async function fred(id: string, scale = 1): Promise<Fetched> {
    const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${START_YEAR}-01-01`;
    const points: Point[] = [];
    for (const line of (await fetchText(url, 'text/csv')).split(/\r?\n/).slice(1)) {
        const [d, v] = line.split(',');
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d ?? '');
        if (m) points.push([Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!), num(v)]);
    }
    return { url, points: clean(points, scale) };
}

/** ECB data portal (CSV), grouped by series key. */
async function ecb(flow: string, key: string, start: string): Promise<{ url: string; series: Map<string, Point[]> }> {
    const url = `https://data-api.ecb.europa.eu/service/data/${flow}/${key}?format=csvdata&detail=dataonly&startPeriod=${start}`;
    const lines = (await fetchText(url, 'text/csv')).split(/\r?\n/).filter(Boolean);
    const head = csvCells(lines[0] ?? '');
    const iKey = head.indexOf('KEY');
    const iTime = head.indexOf('TIME_PERIOD');
    const iVal = head.indexOf('OBS_VALUE');
    const series = new Map<string, Point[]>();
    for (const line of lines.slice(1)) {
        const c = csvCells(line);
        const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(c[iTime] ?? '');
        if (!m) continue;
        const t = Date.UTC(+m[1]!, +m[2]! - 1, m[3] ? +m[3] : 1);
        const k = c[iKey] ?? '';
        if (!series.has(k)) series.set(k, []);
        series.get(k)!.push([t, num(c[iVal])]);
    }
    return { url, series };
}

const ecbM2 = async (): Promise<Fetched> => {
    const { url, series } = await ecb('BSI', 'M.U2.Y.V.M20.X.1.U2.2300.Z01.E', `${START_YEAR}-01`);
    return { url, points: clean([...series.values()][0] ?? [], 1e6) };
};

/** Finland's deposits that make up its M2 contribution: overnight + agreed maturity ≤ 2 years + notice ≤ 3 months. */
const ecbFinland = async (): Promise<Fetched> => {
    const { url, series } = await ecb('BSI', 'M.FI.N.A.L21+L22+L23.A+F+D.1.U2.2300.Z01.E', `${START_YEAR}-01`);
    const parts = ['BSI.M.FI.N.A.L21.A.1.U2.2300.Z01.E', 'BSI.M.FI.N.A.L22.F.1.U2.2300.Z01.E', 'BSI.M.FI.N.A.L23.D.1.U2.2300.Z01.E'].map(
        (k) => new Map((series.get(k) ?? []).filter(([, v]) => Number.isFinite(v))),
    );
    if (parts.some((p) => p.size === 0)) throw new Error('El BCE no devolvió las tres series de depósitos de Finlandia');
    const points: Point[] = [];
    for (const [t, a] of parts[0]!) {
        const b = parts[1]!.get(t);
        const c = parts[2]!.get(t);
        if (b !== undefined && c !== undefined) points.push([t, a + b + c]);
    }
    return { url, points: clean(points, 1e6) };
};

const eastmoneyChina = async (): Promise<Fetched> => {
    const url =
        'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_ECONOMY_CURRENCY_SUPPLY&columns=REPORT_DATE,BASIC_CURRENCY&pageNumber=1&pageSize=1000&sortColumns=REPORT_DATE&sortTypes=1';
    const j = JSON.parse(await fetchText(url, 'application/json')) as { success?: boolean; result?: { data?: Array<{ REPORT_DATE?: string; BASIC_CURRENCY?: number }> } };
    const rows = j.result?.data ?? [];
    if (!rows.length) throw new Error('Eastmoney no devolvió datos de M2 de China');
    const points: Point[] = [];
    for (const r of rows) {
        const m = /^(\d{4})-(\d{2})/.exec(r.REPORT_DATE ?? '');
        if (m) points.push([monthStart(+m[1]!, +m[2]!), num(r.BASIC_CURRENCY)]);
    }
    return { url, points: clean(points, 1e8) }; // 亿元 = 100 million yuan
};

const bojM2 = async (): Promise<Fetched> => {
    const url = `https://www.stat-search.boj.or.jp/api/v1/getDataCode?format=json&lang=en&db=MD02&startDate=${START_YEAR}01&code=MAM1NAM2M2MO`;
    const j = JSON.parse(await fetchText(url, 'application/json')) as { RESULTSET?: Array<{ VALUES?: { SURVEY_DATES?: number[]; VALUES?: Array<number | null> } }> };
    const v = j.RESULTSET?.[0]?.VALUES;
    if (!v?.SURVEY_DATES?.length) throw new Error('El Banco de Japón no devolvió la serie de M2');
    const points: Point[] = v.SURVEY_DATES.map((d, i) => [monthStart(Math.floor(d / 100), d % 100), num(v.VALUES?.[i])]);
    return { url, points: clean(points, 1e8) }; // 100 million yen
};

const boeM2 = async (): Promise<Fetched> => {
    const url = `https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=01/Jan/${START_YEAR}&Dateto=now&SeriesCodes=LPMVWYH&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N`;
    const points: Point[] = [];
    for (const line of (await fetchText(url, 'text/csv')).split(/\r?\n/).slice(1)) {
        const [d, v] = line.split(',');
        const m = /^\d{1,2} ([A-Za-z]{3}) (\d{4})$/.exec((d ?? '').trim());
        const month = m ? MONTHS[m[1]!.toLowerCase()] : undefined;
        if (m && month) points.push([monthStart(+m[2]!, month), num(v)]);
    }
    return { url, points: clean(points, 1e6) }; // £ millions
};

const bocM2 = async (): Promise<Fetched> => {
    const url = `https://www.bankofcanada.ca/valet/observations/V41552796/json?start_date=${START_YEAR}-01-01`;
    const j = JSON.parse(await fetchText(url, 'application/json')) as { observations?: Array<{ d: string; V41552796?: { v?: string } }> };
    const points: Point[] = [];
    for (const o of j.observations ?? []) {
        const m = /^(\d{4})-(\d{2})/.exec(o.d);
        if (m) points.push([monthStart(+m[1]!, +m[2]!), num(o.V41552796?.v)]);
    }
    return { url, points: clean(points, 1e6) }; // C$ millions
};

const snbM2 = async (): Promise<Fetched> => {
    const url = 'https://data.snb.ch/api/cube/snbmonagg/data/csv/en';
    const points: Point[] = [];
    for (const line of (await fetchText(url, 'text/csv')).replace(/^﻿/, '').split(/\r?\n/)) {
        const [d, d0, d1, v] = csvCells(line, ';');
        const m = /^(\d{4})-(\d{2})$/.exec(d ?? '');
        if (m && d0 === 'B' && d1 === 'GM2') points.push([monthStart(+m[1]!, +m[2]!), num(v)]);
    }
    return { url, points: clean(points, 1e6) }; // CHF millions
};

const cbrM2 = async (): Promise<Fetched> => {
    const year = new Date().getUTCFullYear();
    const url = `https://www.cbr.ru/dataservice/data?y1=${START_YEAR}&y2=${year}&publicationId=5&datasetId=7`;
    const j = JSON.parse(await fetchText(url, 'application/json')) as {
        RawData?: Array<{ element_id?: number; colId?: number; obs_val?: number; date?: string }>;
        headerData?: Array<{ id: number; elname: string }>;
    };
    const total = j.headerData?.find((h) => h.elname.trim() === 'Всего')?.id ?? 12;
    const points: Point[] = [];
    for (const r of j.RawData ?? []) {
        if ((r.element_id ?? r.colId) !== total) continue;
        const m = /^(\d{4})-(\d{2})-01/.exec(r.date ?? '');
        // The Bank of Russia dates a stock on the 1st of the NEXT month: 01.11 = end of October.
        if (m) points.push([Date.UTC(+m[1]!, +m[2]! - 2, 1), num(r.obs_val)]);
    }
    return { url, points: clean(points, 1e9) }; // billion roubles
};

const cbcTaiwan = async (): Promise<Fetched> => {
    const url = 'https://www.cbc.gov.tw/public/data/OpenData/%E7%B6%93%E7%A0%94%E8%99%95/EF15M01.csv';
    const lines = (await fetchText(url)).replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
    const head = csvCells(lines[0] ?? '');
    const col = head.findIndex((h) => /[MＭ][2２]\s*-\s*原始值/.test(h));
    if (col < 0) throw new Error('No se encontró la columna de M2 en el archivo del Banco Central de Taiwán');
    const points: Point[] = [];
    for (const line of lines.slice(1)) {
        const c = csvCells(line);
        const m = /^(\d{4})M(\d{2})$/.exec(c[0] ?? '');
        if (m) points.push([monthStart(+m[1]!, +m[2]!), num(c[col])]);
    }
    return { url, points: clean(points, 1e6) }; // NT$ millions, daily average
};

const hkmaM2 = async (): Promise<Fetched> => {
    const base = 'https://api.hkma.gov.hk/public/market-data-and-statistics/monthly-statistical-bulletin/money/supply-adjusted';
    const points: Point[] = [];
    for (let offset = 0; offset < 20_000; ) {
        const j = JSON.parse(await fetchText(`${base}?pagesize=1000&offset=${offset}`, 'application/json')) as {
            result?: { datasize?: number; records?: Array<{ end_of_month?: string; m2_total?: number | null }> };
        };
        const recs = j.result?.records ?? [];
        for (const r of recs) {
            const m = /^(\d{4})-(\d{2})$/.exec(r.end_of_month ?? '');
            if (m && +m[2]! >= 1 && +m[2]! <= 12) points.push([monthStart(+m[1]!, +m[2]!), num(r.m2_total)]);
        }
        if (recs.length < 1000) break;
        offset += recs.length;
    }
    return { url: base, points: clean(points, 1e6) }; // HK$ millions
};

const singstatM2 = async (): Promise<Fetched> => {
    const read = async (table: string): Promise<Point[]> => {
        const j = JSON.parse(await fetchText(`https://tablebuilder.singstat.gov.sg/api/table/tabledata/${table}`, 'application/json')) as {
            Data?: { row?: Array<{ rowText?: string; columns?: Array<{ key: string; value: string }> }> };
        };
        const row = j.Data?.row?.find((r) => r.rowText?.trim() === 'M2');
        const out: Point[] = [];
        for (const c of row?.columns ?? []) {
            const m = /^(\d{4}) ([A-Za-z]{3})$/.exec(c.key);
            const month = m ? MONTHS[m[2]!.toLowerCase()] : undefined;
            if (m && month) out.push([monthStart(+m[1]!, month), num(c.value)]);
        }
        return out;
    };
    // MAS revised the series when it removed the DBU/ACU divide (July 2021): the historical
    // table ends in June 2021 and the current one starts in July 2021.
    const [old, cur] = await Promise.all([read('M920281'), read('M701111')]);
    if (!cur.length) throw new Error('SingStat no devolvió el M2 de Singapur');
    const firstNew = Math.min(...cur.map(([t]) => t));
    return { url: 'https://tablebuilder.singstat.gov.sg/table/TS/M701111', points: clean([...old.filter(([t]) => t < firstNew), ...cur], 1e6) };
};

const bcbM2 = async (): Promise<Fetched> => {
    const year = new Date().getUTCFullYear();
    const url = `https://api.bcb.gov.br/dados/serie/bcdata.sgs.27810/dados?formato=json&dataInicial=01/01/${START_YEAR}&dataFinal=31/12/${year}`;
    const rows = JSON.parse(await fetchText(url, 'application/json')) as Array<{ data?: string; valor?: string | null }>;
    const points: Point[] = [];
    for (const r of rows) {
        const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(r.data ?? '');
        if (m) points.push([monthStart(+m[3]!, +m[2]!), num(r.valor)]);
    }
    return { url, points: clean(points, 1e3) }; // R$ thousands
};

// IMF broad money (MFS_MA, BM_MAI) for the economies without a key-less national M2 source:
// one request for all of them, shared by the series it feeds.
const IMF_ISO3: Record<string, string> = { NZM2: 'NZL', PHM2: 'PHL', COM2: 'COL', MXM2: 'MEX', AEM2: 'ARE', TRM2: 'TUR', ZAM2: 'ZAF' };
let imfShared: { at: number; promise: Promise<{ url: string; byCountry: Map<string, Point[]> }> } | null = null;
function imfBroadMoney(): Promise<{ url: string; byCountry: Map<string, Point[]> }> {
    if (imfShared && Date.now() - imfShared.at < 10 * 60_000) return imfShared.promise;
    const countries = Object.values(IMF_ISO3).join('+');
    const url = `https://api.imf.org/external/sdmx/2.1/data/IMF.STA,MFS_MA/${countries}.BM_MAI.XDC.M?startPeriod=${START_YEAR}-01&detail=dataonly`;
    const promise = fetchText(url, 'application/vnd.sdmx.data+csv;version=1.0.0').then((text) => {
        const lines = text.split(/\r?\n/).filter(Boolean);
        const head = csvCells(lines[0] ?? '');
        const iC = head.indexOf('COUNTRY');
        const iT = head.indexOf('TIME_PERIOD');
        const iV = head.indexOf('OBS_VALUE');
        const byCountry = new Map<string, Point[]>();
        for (const line of lines.slice(1)) {
            const c = csvCells(line);
            const m = /^(\d{4})-M(\d{2})$/.exec(c[iT] ?? '');
            if (!m) continue;
            const k = c[iC] ?? '';
            if (!byCountry.has(k)) byCountry.set(k, []);
            byCountry.get(k)!.push([monthStart(+m[1]!, +m[2]!), num(c[iV])]);
        }
        return { url, byCountry };
    });
    imfShared = { at: Date.now(), promise };
    promise.catch(() => {
        imfShared = null;
    });
    return promise;
}
const imf = (code: string) => async (): Promise<Fetched> => {
    const { url, byCountry } = await imfBroadMoney();
    const points = clean(byCountry.get(IMF_ISO3[code]!) ?? []);
    if (!points.length) throw new Error(`El FMI no devolvió datos para ${code}`);
    return { url, points };
};

const M2_FETCHERS: Record<string, () => Promise<Fetched>> = {
    USM2: () => fred('M2SL', 1e9), // billions of dollars, seasonally adjusted
    EUM2: ecbM2,
    CNM2: eastmoneyChina,
    JPM2: bojM2,
    GBM2: boeM2,
    CAM2: bocM2,
    CHM2: snbM2,
    FIM2: ecbFinland,
    RUM2: cbrM2,
    TWM2: cbcTaiwan,
    HKM2: hkmaM2,
    INM2: () => fred('MANMM101INM189S'), // OECD: India M1, national currency
    SGM2: singstatM2,
    BRM2: bcbM2,
    ...Object.fromEntries(Object.keys(IMF_ISO3).map((code) => [code, imf(code)])),
};

// ── Exchange rates: US dollars per one unit of a currency, daily ─────────────────────────

/** FRED H.10 series and whether it is quoted as units per dollar (then inverted). */
const FRED_FX: Record<string, [id: string, perDollar: boolean]> = {
    EUR: ['DEXUSEU', false],
    GBP: ['DEXUSUK', false],
    AUD: ['DEXUSAL', false],
    NZD: ['DEXUSNZ', false],
    JPY: ['DEXJPUS', true],
    CHF: ['DEXSZUS', true],
    CAD: ['DEXCAUS', true],
    CNY: ['DEXCHUS', true],
    HKD: ['DEXHKUS', true],
    TWD: ['DEXTAUS', true],
    INR: ['DEXINUS', true],
    SGD: ['DEXSIUS', true],
    KRW: ['DEXKOUS', true],
    THB: ['DEXTHUS', true],
    MYR: ['DEXMAUS', true],
    LKR: ['DEXSLUS', true],
    BRL: ['DEXBZUS', true],
    MXN: ['DEXMXUS', true],
    ZAR: ['DEXSFUS', true],
    SEK: ['DEXSDUS', true],
    NOK: ['DEXNOUS', true],
    DKK: ['DEXDNUS', true],
};
const ECB_FX = new Set(['PHP', 'TRY', 'IDR', 'ILS', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'ISK']);
const FIM_PER_EUR = 5.94573;
const AED_PER_USD = 3.6725;

const invert = (points: Point[]): Point[] => points.filter(([, v]) => v > 0).map(([t, v]) => [t, 1 / v]);

async function fxFetch(cur: string): Promise<Fetched> {
    const fredSpec = FRED_FX[cur];
    if (fredSpec) {
        const { url, points } = await fred(fredSpec[0]);
        return { url, points: fredSpec[1] ? invert(points) : points };
    }
    if (ECB_FX.has(cur)) {
        // ECB reference rates are per euro: dollars per unit = (USD per EUR) / (CUR per EUR), same day.
        const { url, series } = await ecb('EXR', `D.${cur}+USD.EUR.SP00.A`, `${START_YEAR}-01-01`);
        const usd = new Map(series.get('EXR.D.USD.EUR.SP00.A') ?? []);
        const points: Point[] = [];
        for (const [t, v] of series.get(`EXR.D.${cur}.EUR.SP00.A`) ?? []) {
            const u = usd.get(t);
            if (u !== undefined && v > 0) points.push([t, u / v]);
        }
        return { url, points: clean(points) };
    }
    if (cur === 'RUB') {
        const d = new Date();
        const today = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
        const url = `https://www.cbr.ru/scripts/XML_dynamic.asp?date_req1=01/01/${START_YEAR}&date_req2=${today}&VAL_NM_RQ=R01235`;
        const xml = await fetchText(url, 'application/xml');
        const points: Point[] = [];
        for (const m of xml.matchAll(/<Record Date="(\d{2})\.(\d{2})\.(\d{4})"[^>]*>\s*<Nominal>(\d+)<\/Nominal>\s*<Value>([\d,]+)<\/Value>/g)) {
            const perDollar = Number(m[5]!.replace(',', '.')) / Number(m[4]);
            points.push([Date.UTC(+m[3]!, +m[2]! - 1, +m[1]!), perDollar]);
        }
        return { url, points: invert(clean(points)) };
    }
    if (cur === 'COP') {
        const url =
            'https://www.datos.gov.co/resource/32sa-8pi3.json?$select=valor,vigenciadesde&$order=vigenciadesde&$limit=50000' +
            `&$where=${encodeURIComponent(`vigenciadesde >= '${START_YEAR}-01-01T00:00:00'`)}`;
        const rows = JSON.parse(await fetchText(url, 'application/json')) as Array<{ valor?: string; vigenciadesde?: string }>;
        const points: Point[] = [];
        for (const r of rows) {
            const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(r.vigenciadesde ?? '');
            if (m) points.push([Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!), num(r.valor)]);
        }
        return { url, points: invert(clean(points)) };
    }
    if (cur === 'AED') {
        // Fixed by the Central Bank of the UAE since November 1997.
        return { url: 'https://www.centralbank.ae/', points: [[Date.UTC(1997, 10, 1), 1 / AED_PER_USD]] };
    }
    if (cur === 'FIM') {
        // The markka joined the euro at a fixed 5.94573 FIM per EUR on 1 January 1999.
        const eur = await getSeries('fx', 'EUR');
        return { url: eur.url, points: eur.points.map(([t, v]) => [t, v / FIM_PER_EUR]) };
    }
    throw new Error(`Moneda no disponible: ${cur}`);
}

// ── Cache ───────────────────────────────────────────────────────────────────────────────

let cacheDir = join(process.cwd(), 'node_modules', '.cache', 'outliners-macro');
const memory = new Map<string, { payload: Payload; at: number }>();
const inflight = new Map<string, Promise<Payload>>();
const lastFailure = new Map<string, number>();

async function readDisk(id: string): Promise<{ payload: Payload; at: number } | null> {
    try {
        const payload = JSON.parse(await readFile(join(cacheDir, `${id}.json`), 'utf8')) as Payload;
        return Array.isArray(payload.points) ? { payload, at: Date.parse(payload.updatedAt) || 0 } : null;
    } catch {
        return null;
    }
}

const known = (kind: 'm2' | 'fx', code: string): boolean => (kind === 'm2' ? M2_BY_CODE.has(code) : code in FX_CURRENCIES);

/** Download one series again (one download per series at a time) and store it. */
function refresh(kind: 'm2' | 'fx', code: string): Promise<Payload> {
    const id = `${kind}-${code}`;
    const running = inflight.get(id);
    if (running) return running;
    const job = (async (): Promise<Payload> => {
        const source = kind === 'm2' ? M2_BY_CODE.get(code)!.source : FX_CURRENCIES[code]!;
        try {
            const { url, points } = await (kind === 'm2' ? M2_FETCHERS[code]!() : fxFetch(code));
            if (!points.length) throw new Error('la fuente no devolvió datos');
            const payload: Payload = { id, source, url, updatedAt: new Date().toISOString(), points };
            memory.set(id, { payload, at: Date.now() });
            lastFailure.delete(id);
            try {
                await mkdir(cacheDir, { recursive: true });
                await writeFile(join(cacheDir, `${id}.json`), JSON.stringify(payload));
            } catch {
                // A cache that cannot be written only costs a new download next time.
            }
            return payload;
        } catch (err) {
            lastFailure.set(id, Date.now());
            throw new Error(`No se pudo descargar ${code} (${source}): ${err instanceof Error ? err.message : String(err)}`);
        }
    })();
    inflight.set(id, job);
    job.finally(() => inflight.delete(id)).catch(() => undefined);
    return job;
}

/**
 * One series, as fresh as the cache rules allow: a recent copy is served as is; an older one
 * (up to 3 days) is served at once while a new copy downloads in the background; anything
 * older waits for the download. When the source fails, the last good copy is served with
 * `stale: true`, and the source is not asked again for 10 minutes.
 */
export async function getSeries(kind: 'm2' | 'fx', code: string): Promise<Payload> {
    if (!known(kind, code)) throw new Error(`Serie desconocida: ${code}`);
    const id = `${kind}-${code}`;
    let saved = memory.get(id);
    if (!saved) {
        saved = (await readDisk(id)) ?? undefined;
        if (saved) memory.set(id, saved);
    }
    const age = saved ? Date.now() - saved.at : Infinity;
    if (saved && age < FRESH[kind]) return saved.payload;
    if (saved && Date.now() - (lastFailure.get(id) ?? 0) < RETRY_AFTER_FAILURE) return { ...saved.payload, stale: true };
    const job = refresh(kind, code);
    if (saved && age < SERVE_WHILE_REFRESHING) {
        job.catch(() => undefined);
        return saved.payload;
    }
    try {
        return await job;
    } catch (err) {
        if (saved) return { ...saved.payload, stale: true };
        throw err;
    }
}

// ── Vite plugin ─────────────────────────────────────────────────────────────────────────

function handler(req: IncomingMessage, res: ServerResponse, next: () => void): void {
    const m = /^\/(m2|fx)\/([A-Za-z0-9]{2,8})(?:[?#].*)?$/.exec(req.url ?? '');
    if (!m) return next();
    const kind = m[1] as 'm2' | 'fx';
    const code = m[2]!.toUpperCase();
    const send = (status: number, body: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(body));
    };
    if (!known(kind, code)) {
        send(404, { error: `Serie desconocida: ${code}` });
        return;
    }
    getSeries(kind, code).then(
        (payload) => send(200, payload),
        (err: unknown) => send(502, { error: err instanceof Error ? err.message : String(err) }),
    );
}

/** Serves /api/macro/* from the dev server and from `vite preview`. */
export function macroData(): Plugin {
    return {
        name: 'oc-macro-data',
        configResolved(config) {
            cacheDir = join(config.root, 'node_modules', '.cache', 'outliners-macro');
        },
        configureServer(server) {
            server.middlewares.use('/api/macro', handler);
        },
        configurePreviewServer(server) {
            server.middlewares.use('/api/macro', handler);
        },
    };
}
