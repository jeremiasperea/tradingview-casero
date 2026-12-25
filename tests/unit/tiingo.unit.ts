// Unit tests for the Tiingo pre-history filler (server/tiingo.ts): split-only adjustment, the seam
// with Alpaca's first daily bar, the overlap check, the request limits, key scrubbing and a missing
// key. A fake Tiingo upstream answers like /tiingo/daily/<ticker>/prices; nothing reaches the network.
// Run: npm run test:unit (imported from tests/unit/history.unit.ts)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AlpacaCache, HistoryDb, aggregate, closedBefore, nyMidnightOf, type Bar, type PageQuery } from '../../server/history.ts';
import { TiingoFiller, splitAdjust, tiingoRequest, tiingoTicker, type TiingoRow } from '../../server/tiingo.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const KEY = '0123456789abcdef0123456789abcdef01234567';
const NOW = Date.UTC(2025, 2, 12, 15, 30, 30);
/** Alpaca IEX's first daily bar in the fake (like AAPL's real 2020-07-27). */
const ALPACA_FIRST = nyMidnightOf(2020, 7, 27);
const SPLIT7 = nyMidnightOf(2019, 6, 10); // 7:1, before Alpaca's history
const SPLIT4 = nyMidnightOf(2020, 8, 31); // 4:1, inside Alpaca's history

const dirs: string[] = [];
const opened: HistoryDb[] = [];
after(() => {
    for (const db of opened) db.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tempDb(): HistoryDb {
    const dir = mkdtempSync(join(tmpdir(), 'oc-tiingo-'));
    dirs.push(dir);
    const db = new HistoryDb(join(dir, 'history.sqlite'));
    opened.push(db);
    return db;
}
const getter = (db: HistoryDb) => (): HistoryDb | null => (db.open() ? db : null);
const ymd = (t: number): string => new Date(t).toISOString().slice(0, 10);

/** Weekdays at 00:00 New York in [from, to]. */
function weekdays(from: number, to: number): number[] {
    const out: number[] = [];
    for (let d = new Date(from); d.getTime() <= to; d = new Date(d.getTime() + DAY)) {
        const wd = d.getUTCDay();
        if (wd !== 0 && wd !== 6) out.push(nyMidnightOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()));
    }
    return out;
}
/** The split-adjusted (as of today) close of a day. */
const adjusted = (t: number): number => 20 + ((t / DAY) % 50) / 10;
/** Cumulative split factor after `t` (what an unadjusted price must be divided by). */
const after_ = (t: number): number => (t < SPLIT7 ? 7 : 1) * (t < SPLIT4 ? 4 : 1);

/** A fake Tiingo: raw (unadjusted) prices with split factors, and dividend-adjusted adj* fields. */
class FakeTiingo {
    rows: Array<Record<string, unknown>> = [];
    calls: string[] = [];
    status = 200;
    fail: Error | null = null;
    /** Multiplies every raw price (to fake an inconsistent source). */
    skew = 1;

    constructor(from = Date.UTC(2018, 0, 2)) {
        for (const t of weekdays(from, NOW - DAY)) {
            const raw = adjusted(t) * after_(t) * this.skew;
            this.rows.push({
                date: `${ymd(t)}T00:00:00.000Z`,
                open: raw,
                high: raw * 1.01,
                low: raw * 0.99,
                close: raw,
                volume: 1000,
                adjOpen: raw * 0.5,
                adjHigh: raw * 0.5,
                adjLow: raw * 0.5,
                adjClose: raw * 0.5,
                adjVolume: 1,
                divCash: 0,
                splitFactor: t === SPLIT7 ? 7 : t === SPLIT4 ? 4 : 1,
            });
        }
    }

    fetchDaily = async (ticker: string): Promise<{ status: number; body: unknown }> => {
        this.calls.push(ticker);
        if (this.fail) throw this.fail;
        if (this.status !== 200) return { status: this.status, body: { detail: `bad request for token ${KEY}` } };
        const rows = this.skew === 1 ? this.rows : this.rows.map((r) => ({ ...r, open: (r.open as number) * this.skew, high: (r.high as number) * this.skew, low: (r.low as number) * this.skew, close: (r.close as number) * this.skew }));
        return { status: 200, body: rows };
    };
}

/** A fake Alpaca daily upstream from ALPACA_FIRST, split-adjusted, closes 0.2 % above Tiingo's. */
class FakeAlpaca {
    d1: Bar[] = weekdays(ALPACA_FIRST, NOW).map((t) => {
        const c = adjusted(t) * 1.002;
        return [t, c, c * 1.01, c * 0.99, c, 50];
    });
    fetchPage = async (_t: string, tf: string, q: PageQuery): Promise<{ bars: Bar[]; next: string | null }> => {
        const rows = (tf === '1Day' ? this.d1 : []).filter((b) => b[0] >= q.start && b[0] <= q.end);
        if (q.sort === 'desc') rows.reverse();
        const offset = q.pageToken ? Number(q.pageToken) : 0;
        return { bars: rows.slice(offset, offset + q.limit), next: offset + q.limit < rows.length ? String(offset + q.limit) : null };
    };
}

function setup(opts: { key?: string; tiingo?: FakeTiingo; db?: HistoryDb; now?: () => number; limits?: { hour: number; day: number; month: number } } = {}) {
    const db = opts.db ?? tempDb();
    const tiingo = opts.tiingo ?? new FakeTiingo();
    const alpaca = new FakeAlpaca();
    const now = opts.now ?? (() => NOW);
    const filler = new TiingoFiller({ apiKey: opts.key ?? KEY, fetchDaily: tiingo.fetchDaily, now, ...(opts.limits ? { limits: opts.limits } : {}) });
    const cache = new AlpacaCache({ db: getter(db), fetchPage: alpaca.fetchPage, now, pause: 0, busyWait: 0, prehistory: filler });
    return { db, tiingo, alpaca, filler, cache };
}
async function open(cache: AlpacaCache, ticker = 'AAPL'): Promise<void> {
    await cache.bars(ticker, '1Day', null, null, 10);
    await cache.idle();
}

// ── Adjustment ──────────────────────────────────────────────────────────────────────────

test('split-only adjustment: prices divided and volume multiplied by the splits after each day (7:1 then 4:1)', () => {
    const row = (date: string, close: number, splitFactor: number): TiingoRow => ({ date, open: close, high: close + 2, low: close - 2, close, volume: 100, splitFactor });
    const bars = splitAdjust([row('2019-06-07', 280, 1), row('2019-06-10', 42, 7), row('2020-08-28', 44, 1), row('2020-08-31', 11.5, 4), row('2020-09-01', 12, 1)]);
    assert.deepEqual(bars, [
        [nyMidnightOf(2019, 6, 7), 10, 282 / 28, 278 / 28, 10, 2800],
        [nyMidnightOf(2019, 6, 10), 10.5, 11, 10, 10.5, 400],
        [nyMidnightOf(2020, 8, 28), 11, 11.5, 10.5, 11, 400],
        [nyMidnightOf(2020, 8, 31), 11.5, 13.5, 9.5, 11.5, 100],
        [nyMidnightOf(2020, 9, 1), 12, 14, 10, 12, 100],
    ]);
    // A ticker that never split comes back unchanged.
    assert.deepEqual(splitAdjust([row('2001-02-02', 30, 1)]), [[nyMidnightOf(2001, 2, 2), 30, 32, 28, 30, 100]]);
});

test('Tiingo request: fixed URL, key only in the Authorization header, Alpaca tickers mapped', () => {
    assert.equal(tiingoTicker('BRK.B'), 'BRK-B');
    assert.equal(tiingoTicker('AAPL'), 'AAPL');
    assert.equal(tiingoTicker('../x'), null);
    const r = tiingoRequest('BRK-B', KEY);
    assert.equal(r.url, 'https://api.tiingo.com/tiingo/daily/BRK-B/prices?startDate=1900-01-01&resampleFreq=daily');
    assert.equal(r.headers.Authorization, `Token ${KEY}`);
    assert.ok(!r.url.includes(KEY));
});

// ── Stitching ───────────────────────────────────────────────────────────────────────────

test('Tiingo fills strictly before Alpaca\'s first daily bar: no duplicate or missing day at the seam, one request', async () => {
    const { db, tiingo, cache } = setup();
    await open(cache);
    const st = cache.status('AAPL');
    assert.equal(st.tiingo?.state, 'done');
    assert.equal(st.tiingo?.configured, true);
    assert.equal(tiingo.calls.length, 1);
    const sym = db.symbolId('alpaca', 'AAPL', false)!;
    const rows = db.allRows(sym, '1Day');
    const times = rows.map((b) => b[0]);
    const expected = weekdays(Date.UTC(2018, 0, 2), NOW).filter((t) => t < closedBefore('1Day', NOW));
    assert.deepEqual(times, expected);
    const seam = times.indexOf(ALPACA_FIRST);
    // Before the seam: Tiingo, split-adjusted (both splits applied); from it on: Alpaca's own bars.
    assert.ok(Math.abs(rows[seam - 1]![4] - adjusted(times[seam - 1]!)) < 1e-9);
    assert.ok(Math.abs(rows[seam]![4] - adjusted(ALPACA_FIRST) * 1.002) < 1e-9);
    assert.ok(Math.abs(rows[0]![4] - adjusted(times[0]!)) < 1e-9);
    assert.equal(rows[0]![5], 1000 * 28);
    assert.equal(st.tiingo?.earliest, times[0]);
    assert.equal(st.tiingo?.bars, seam);
    assert.equal(st.earliest, times[0]);
    assert.ok(st.tiingo!.overlap! < 0.01);
    // Weekly bars aggregate the Tiingo days too, straight from the cache.
    const weeks = await cache.bars('AAPL', '1Week', Date.UTC(2018, 0, 1), Date.UTC(2019, 0, 1), 10_000);
    assert.deepEqual(weeks, aggregate(rows, '1Week').filter((b) => b[0] >= Date.UTC(2018, 0, 1) && b[0] <= Date.UTC(2019, 0, 1)));
    // Fetched once: a new session and a new backfill never ask Tiingo again.
    const again = setup({ db, tiingo });
    again.cache.resume();
    await open(again.cache);
    assert.equal(tiingo.calls.length, 1);
});

test('a split invalidation drops the Tiingo days too and the re-backfill asks Tiingo again', async () => {
    const { db, tiingo, cache } = setup();
    await open(cache);
    const sym = db.symbolId('alpaca', 'AAPL', false)!;
    db.clearSymbol(sym);
    assert.equal(cache.status('AAPL').tiingo?.state, 'pending');
    await open(cache);
    assert.equal(tiingo.calls.length, 2);
    assert.equal(cache.status('AAPL').tiingo?.state, 'done');
});

test('an overlap mismatch above 1 % stores no Tiingo day and records why', async () => {
    const tiingo = new FakeTiingo();
    tiingo.skew = 1.05;
    const { db, cache } = setup({ tiingo });
    await open(cache);
    const st = cache.status('AAPL');
    assert.equal(st.tiingo?.state, 'mismatch');
    assert.ok(st.tiingo!.overlap! > 0.01);
    assert.match(st.tiingo!.reason ?? '', /overlap/);
    assert.equal(st.tiingo?.bars, 0);
    assert.equal(st.earliest, ALPACA_FIRST);
    const sym = db.symbolId('alpaca', 'AAPL', false)!;
    assert.equal(db.stats(sym, '1Day').earliest, ALPACA_FIRST);
    await open(cache);
    assert.equal(tiingo.calls.length, 1);
});

test('a mismatch is asked again a day later: Tiingo may publish a split after Alpaca does', async () => {
    let now = NOW;
    const tiingo = new FakeTiingo();
    tiingo.skew = 4; // the answer does not include a 4:1 split yet
    const { db, cache } = setup({ tiingo, now: () => now });
    await open(cache);
    const sym = db.symbolId('alpaca', 'AAPL', false)!;
    assert.equal(db.prehistoryState(sym)?.state, 'mismatch');
    assert.equal(db.prehistoryState(sym)?.retryAt, NOW + DAY);
    now = NOW + DAY - MIN;
    await open(setup({ db, tiingo, now: () => now }).cache);
    assert.equal(tiingo.calls.length, 1);
    assert.equal(cache.status('AAPL').tiingo?.state, 'mismatch');
    tiingo.skew = 1;
    now = NOW + DAY + MIN;
    const later = setup({ db, tiingo, now: () => now }).cache;
    await open(later);
    assert.equal(tiingo.calls.length, 2);
    assert.equal(later.status('AAPL').tiingo?.state, 'done');
    assert.ok(db.stats(sym, '1Day').earliest! < ALPACA_FIRST);
    // Once stored it is final.
    now += 2 * DAY;
    await open(setup({ db, tiingo, now: () => now }).cache);
    assert.equal(tiingo.calls.length, 2);
});

test('a mismatch recorded without a retry date (older database) is asked again', async () => {
    const { db, sym } = await withoutTiingo();
    db.setPrehistoryState(sym, { state: 'mismatch', earliest: null, bars: 0, overlap: 3, reason: 'old', retryAt: 0, updatedAt: NOW - DAY });
    const tiingo = new FakeTiingo();
    await open(setup({ db, tiingo }).cache);
    assert.equal(tiingo.calls.length, 1);
    assert.equal(db.prehistoryState(sym)?.state, 'done');
});

// ── Limits ──────────────────────────────────────────────────────────────────────────────

test('hourly and daily limits defer the request; it resumes once the window frees up', async () => {
    let now = NOW;
    const limits = { hour: 3, day: 5, month: 500 };
    const { db, tiingo, cache } = setup({ now: () => now, limits });
    for (let i = 0; i < 3; i++) db.tiingoRecord('OTHER', now - 10 * MIN);
    await open(cache);
    let st = cache.status('AAPL');
    assert.equal(st.tiingo?.state, 'limited');
    assert.equal(tiingo.calls.length, 0);
    assert.equal(db.tiingoUsage('AAPL', now).hour, 3);
    // An hour later the hour is free but the day (5) is not: 3 + 2 more = 5.
    db.tiingoRecord('OTHER', now - 5 * MIN);
    db.tiingoRecord('OTHER', now - 5 * MIN);
    now += 55 * MIN;
    cache.ensureBackfill('AAPL');
    await cache.idle();
    st = cache.status('AAPL');
    assert.equal(st.tiingo?.state, 'limited');
    assert.equal(tiingo.calls.length, 0);
    now += DAY;
    cache.ensureBackfill('AAPL');
    await cache.idle();
    assert.equal(cache.status('AAPL').tiingo?.state, 'done');
    assert.equal(tiingo.calls.length, 1);
    const usage = db.tiingoUsage('AAPL', now);
    assert.equal(usage.hour, 1);
    assert.equal(usage.day, 1);
});

test('the monthly unique-symbol limit defers new symbols but not ones already used this month', async () => {
    const limits = { hour: 50, day: 1000, month: 2 };
    const { db, tiingo, cache } = setup({ limits });
    db.tiingoRecord('KO', NOW - DAY);
    db.tiingoRecord('SPY', NOW - DAY);
    await open(cache, 'AAPL');
    assert.equal(cache.status('AAPL').tiingo?.state, 'limited');
    assert.equal(tiingo.calls.length, 0);
    await open(cache, 'KO');
    assert.equal(cache.status('KO').tiingo?.state, 'done');
    assert.deepEqual(tiingo.calls, ['KO']);
    const usage = db.tiingoUsage('AAPL', NOW);
    assert.equal(usage.monthSymbols, 2);
    assert.equal(usage.known, false);
});

test('Tiingo answering 429 marks the ticker limited; 404 marks it unavailable', async () => {
    const t429 = new FakeTiingo();
    t429.status = 429;
    const a = setup({ tiingo: t429 });
    await open(a.cache);
    assert.equal(a.cache.status('AAPL').tiingo?.state, 'limited');
    const t404 = new FakeTiingo();
    t404.status = 404;
    const b = setup({ tiingo: t404 });
    await open(b.cache);
    assert.equal(b.cache.status('AAPL').tiingo?.state, 'unavailable');
    await open(b.cache);
    assert.equal(t404.calls.length, 1);
});

// ── Two servers on one database (dev + preview) ─────────────────────────────────────────

/** A second connection to the same file, like another server process has. */
function secondDb(first: HistoryDb): HistoryDb {
    const db = new HistoryDb(first.file);
    opened.push(db);
    return db;
}
/** AAPL with its Alpaca days stored and Tiingo not asked yet. */
async function withoutTiingo(): Promise<{ db: HistoryDb; sym: number }> {
    const { db, cache } = setup({ key: '' });
    await open(cache);
    return { db, sym: db.symbolId('alpaca', 'AAPL', false)! };
}

test('two servers sharing the database ask Tiingo once for the same ticker', async () => {
    const { db, sym } = await withoutTiingo();
    const tiingo = new FakeTiingo();
    let release = (): void => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = async (ticker: string): Promise<{ status: number; body: unknown }> => {
        const r = await tiingo.fetchDaily(ticker);
        await gate;
        return r;
    };
    const a = new TiingoFiller({ apiKey: KEY, fetchDaily: slow, now: () => NOW });
    const b = new TiingoFiller({ apiKey: KEY, fetchDaily: tiingo.fetchDaily, now: () => NOW });
    const first = a.fill(db, 'AAPL', sym, () => true);
    const retryAt = await b.fill(secondDb(db), 'AAPL', sym, () => true);
    assert.deepEqual(tiingo.calls, ['AAPL']);
    assert.ok(retryAt !== null && retryAt > NOW); // the second server looks again later
    release();
    assert.equal(await first, null);
    assert.equal(db.prehistoryState(sym)?.state, 'done');
    assert.equal(db.tiingoUsage('AAPL', NOW).hour, 1);
});

test('a request being counted by another process is seen by the limit check', async () => {
    const { db, sym } = await withoutTiingo();
    // Another process holds the write lock with the last allowed request not committed yet.
    const other = spawn(
        process.execPath,
        [
            '--no-warnings',
            '-e',
            `const { DatabaseSync } = require('node:sqlite');
             const db = new DatabaseSync(process.argv[1]);
             db.exec('BEGIN IMMEDIATE');
             db.prepare('INSERT INTO tiingo_requests (at, ticker) VALUES (?, ?)').run(Number(process.argv[2]), 'OTHER');
             process.stdout.write('locked');
             setTimeout(() => { db.exec('COMMIT'); db.close(); }, 500);`,
            db.file,
            String(NOW),
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = once(other, 'exit');
    await once(other.stdout, 'data');
    const tiingo = new FakeTiingo();
    const filler = new TiingoFiller({ apiKey: KEY, fetchDaily: tiingo.fetchDaily, now: () => NOW, limits: { hour: 1, day: 10, month: 10 } });
    await filler.fill(db, 'AAPL', sym, () => true);
    assert.deepEqual(tiingo.calls, []);
    assert.equal(db.prehistoryState(sym)?.state, 'limited');
    assert.equal(db.tiingoUsage('AAPL', NOW).hour, 1);
    assert.equal((await exited)[0], 0);
});

test('several server processes together never pass a Tiingo limit nor repeat a ticker', async () => {
    const db = tempDb();
    const first = new FakeAlpaca().d1.slice(0, 30);
    const tickers = Array.from({ length: 30 }, (_, i) => `T${String.fromCharCode(65 + (i % 26))}${i < 26 ? 'A' : 'B'}`);
    for (const t of tickers) db.extend(db.symbolId('alpaca', t, true)!, '1Day', first, { lo: 0, hi: NOW, complete: true, refreshedAt: NOW });
    const script = `
        const [server, file, now, startAt, tickers] = process.argv.slice(1);
        const { HistoryDb } = await import(server + 'history.ts');
        const { TiingoFiller } = await import(server + 'tiingo.ts');
        const db = new HistoryDb(file);
        db.open();
        const fetchDaily = async (t) => {
            process.stdout.write(t + ' ');
            await new Promise((r) => setTimeout(r, 30));
            return { status: 404, body: null };
        };
        const filler = new TiingoFiller({ apiKey: 'k', fetchDaily, now: () => Number(now), limits: { hour: 7, day: 100, month: 100 } });
        while (Date.now() < Number(startAt));
        await Promise.all(tickers.split(',').map((t) => filler.fill(db, t, db.symbolId('alpaca', t, false), () => true)));
        db.close();`;
    const startAt = String(Date.now() + 1000);
    const asked = await Promise.all(
        Array.from({ length: 4 }, async () => {
            const args = ['--no-warnings', '--experimental-strip-types', '--input-type=module', '-e', script, new URL('../../server/', import.meta.url).href, db.file, String(NOW), startAt, tickers.join(',')];
            const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
            let out = '';
            child.stdout.on('data', (d) => (out += d));
            assert.equal((await once(child, 'close'))[0], 0);
            return out.split(' ').filter(Boolean);
        }),
    );
    const all = asked.flat();
    assert.equal(all.length, 7);
    assert.equal(new Set(all).size, 7);
    assert.equal(db.tiingoUsage('TAA', NOW).hour, 7);
});

for (const back of [true, false]) {
    test(`a split invalidation during a request: no second request meanwhile, and the ticker is not written off (daily bars ${back ? 'already back' : 'still missing'})`, async () => {
        const { db, sym } = await withoutTiingo();
        const other = secondDb(db);
        const tiingo = new FakeTiingo();
        let now = NOW;
        let release = (): void => {};
        const gate = new Promise<void>((r) => (release = r));
        const slow = async (ticker: string): Promise<{ status: number; body: unknown }> => {
            const r = await tiingo.fetchDaily(ticker);
            await gate;
            return r;
        };
        // The other server detects the split, so this one still believes its request is current.
        const first = new TiingoFiller({ apiKey: KEY, fetchDaily: slow, now: () => now }).fill(db, 'AAPL', sym, () => !back);
        const days = db.allRows(sym, '1Day');
        const restore = (): boolean => other.extend(sym, '1Day', days, { lo: 0, hi: NOW, complete: true, refreshedAt: NOW });
        const second = new TiingoFiller({ apiKey: KEY, fetchDaily: tiingo.fetchDaily, now: () => now });
        other.clearSymbol(sym);
        if (back) {
            restore();
            assert.ok((await second.fill(other, 'AAPL', sym, () => true))! > NOW);
        }
        assert.deepEqual(tiingo.calls, ['AAPL']);
        release();
        await first;
        if (!back) restore();
        now += 3 * MIN;
        assert.equal(await second.fill(other, 'AAPL', sym, () => true), null);
        assert.equal(db.prehistoryState(sym)?.state, 'done');
        assert.equal(tiingo.calls.length, 2);
    });
}

for (const [status, state, reason] of [
    [429, 'limited', /429/],
    [401, 'pending', /rejected the key/],
    [403, 'pending', /rejected the key/],
] as const) {
    test(`Tiingo answering ${status} while the daily bars were dropped still waits an hour and says why`, async () => {
        const { db, sym } = await withoutTiingo();
        const tiingo = new FakeTiingo();
        tiingo.status = status;
        const fetchDaily = async (ticker: string): Promise<{ status: number; body: unknown }> => {
            secondDb(db).clearSymbol(sym); // another server detects a split meanwhile
            return tiingo.fetchDaily(ticker);
        };
        const retryAt = await new TiingoFiller({ apiKey: KEY, fetchDaily, now: () => NOW }).fill(db, 'AAPL', sym, () => true);
        assert.equal(retryAt, NOW + HOUR);
        const row = db.prehistoryState(sym);
        assert.equal(row?.state, state);
        assert.equal(row?.retryAt, NOW + HOUR);
        assert.match(row?.reason ?? '', reason);
    });
}

test('a retry that falls due while the same ticker is still backfilling is not lost', async () => {
    const { db, sym } = await withoutTiingo();
    let now = NOW + 5 * MIN; // new minutes to download
    const due = now + 1000;
    db.setPrehistoryState(sym, { state: 'pending', earliest: null, bars: 0, overlap: null, reason: 'left by a crash', retryAt: due, updatedAt: NOW });
    const upstream = new FakeAlpaca();
    const tiingo = new FakeTiingo();
    const cache = new AlpacaCache({
        db: getter(db),
        // The 1-minute part of the backfill outlasts the retry timer (1 s).
        fetchPage: async (t, tf, q) => {
            if (tf === '1Min') {
                await new Promise((r) => setTimeout(r, 1500));
                now = due + 1000;
            }
            return upstream.fetchPage(t, tf, q);
        },
        now: () => now,
        pause: 0,
        busyWait: 0,
        prehistory: new TiingoFiller({ apiKey: KEY, fetchDaily: tiingo.fetchDaily, now: () => now }),
    });
    cache.ensureBackfill('AAPL');
    await cache.idle();
    assert.deepEqual(tiingo.calls, ['AAPL']);
    assert.equal(db.prehistoryState(sym)?.state, 'done');
});

test('a claim that cannot be released does not hide the result of the request', async () => {
    const { db, sym } = await withoutTiingo();
    const tiingo = new FakeTiingo();
    tiingo.status = 500;
    db.releaseTiingoClaim = () => {
        throw new Error('database is locked');
    };
    const filler = new TiingoFiller({ apiKey: KEY, fetchDaily: tiingo.fetchDaily, now: () => NOW });
    assert.equal(await filler.fill(db, 'AAPL', sym, () => true), NOW + 30 * MIN);
    assert.equal(db.prehistoryState(sym)?.state, 'pending');
});

test('an exclusive step that throws discards its writes and frees the lock', () => {
    const db = tempDb();
    assert.throws(() =>
        db.exclusive(() => {
            db.tiingoRecord('AAPL', NOW);
            throw new Error('boom');
        }),
    );
    const other = secondDb(db);
    assert.equal(other.tiingoUsage('AAPL', NOW).hour, 0);
    other.exclusive(() => other.tiingoRecord('AAPL', NOW));
    assert.equal(db.tiingoUsage('AAPL', NOW).hour, 1);
});

// ── Key handling ────────────────────────────────────────────────────────────────────────

test('the key never reaches a status message or a log line', async () => {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
    try {
        const t500 = new FakeTiingo();
        t500.status = 500;
        const a = setup({ tiingo: t500 });
        await open(a.cache);
        const failed = new FakeTiingo();
        failed.fail = new Error(`connect failed with Authorization: Token ${KEY}`);
        const b = setup({ tiingo: failed });
        await open(b.cache);
        for (const st of [a.cache.status('AAPL'), b.cache.status('AAPL')]) {
            assert.equal(st.tiingo?.state, 'pending');
            assert.ok(st.tiingo?.reason);
            assert.ok(!JSON.stringify(st).includes(KEY));
        }
        assert.match(b.cache.status('AAPL').tiingo!.reason!, /\*\*\*/);
        assert.equal(a.filler.scrub(`x ${KEY} y`), 'x *** y');
        assert.ok(warnings.every((w) => !w.includes(KEY)));
    } finally {
        console.warn = warn;
    }
});

test('without a key Tiingo is skipped silently: Alpaca-only history and configured:false', async () => {
    const { db, tiingo, cache } = setup({ key: '' });
    await open(cache);
    assert.equal(tiingo.calls.length, 0);
    const st = cache.status('AAPL');
    assert.equal(st.tiingo?.configured, false);
    assert.equal(st.earliest, ALPACA_FIRST);
    assert.equal(st.complete, true);
    assert.equal(db.tiingoUsage('AAPL', NOW).day, 0);
});
