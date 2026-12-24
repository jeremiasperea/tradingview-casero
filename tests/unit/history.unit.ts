// Unit tests for the local price-history cache (server/history.ts): bucket boundaries, forming
// bars, incremental ranges, backfill, split invalidation and a corrupt database file. Each test
// uses its own SQLite file in a temp directory and a fake upstream that answers like Alpaca.
// Run: npm run test:unit
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
    AlpacaCache,
    BymaCache,
    Busy,
    HISTORY_EARLY,
    HistoryDb,
    aggregate,
    baToday,
    baseOf,
    bucketStart,
    closedBefore,
    incrementalRange,
    nyMidnightOf,
    type Bar,
    type PageQuery,
} from '../../server/history.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (t: number): string => new Date(t).toISOString();

const dirs: string[] = [];
const opened: HistoryDb[] = [];
after(() => {
    for (const db of opened) db.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDb(): HistoryDb {
    const dir = mkdtempSync(join(tmpdir(), 'oc-history-'));
    dirs.push(dir);
    return track(new HistoryDb(join(dir, 'history.sqlite')));
}
const track = (db: HistoryDb): HistoryDb => (opened.push(db), db);
const getter = (db: HistoryDb) => (): HistoryDb | null => (db.open() ? db : null);

const price = (t: number): number => 100 + ((t / MIN) % 997) / 100;
const bar = (t: number, scale = 1): Bar => [t, price(t) * scale, (price(t) + 0.5) * scale, (price(t) - 0.5) * scale, (price(t) + 0.1) * scale, 10];

/** An upstream that answers like Alpaca: buckets starting in [start, end], full content, paged. */
class FakeAlpaca {
    m1: Bar[] = [];
    d1: Bar[] = [];
    calls: Array<{ tf: string; q: PageQuery; background: boolean }> = [];
    busy = 0;
    failAfter = Infinity;

    fetchPage = async (_ticker: string, tf: string, q: PageQuery, background: boolean): Promise<{ bars: Bar[]; next: string | null }> => {
        if (background && this.busy > 0) {
            this.busy--;
            throw new Busy('busy');
        }
        if (this.calls.length >= this.failAfter) throw new Error('upstream down');
        this.calls.push({ tf, q, background });
        const rows = aggregate(baseOf(tf) === '1Min' ? this.m1 : this.d1, tf).filter((b) => b[0] >= q.start && b[0] <= q.end);
        if (q.sort === 'desc') rows.reverse();
        const offset = q.pageToken ? Number(q.pageToken) : 0;
        const next = offset + q.limit < rows.length ? String(offset + q.limit) : null;
        return { bars: rows.slice(offset, offset + q.limit), next };
    };
}

/** 1-minute bars every minute in [from, to]. */
const minutes = (from: number, to: number, scale = 1): Bar[] => {
    const out: Bar[] = [];
    for (let t = from; t <= to; t += MIN) out.push(bar(t, scale));
    return out;
};
/** Daily bars at 00:00 New York, Monday to Friday, in [from, to]. */
const days = (from: number, to: number, scale = 1): Bar[] => {
    const out: Bar[] = [];
    for (let d = new Date(from); d.getTime() <= to; d = new Date(d.getTime() + DAY)) {
        const wd = d.getUTCDay();
        if (wd === 0 || wd === 6) continue;
        out.push(bar(nyMidnightOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()), scale));
    }
    return out;
};

// ── Aggregation ─────────────────────────────────────────────────────────────────────────

test('1m → 5m/1h/4h: buckets on UTC epoch multiples, OHLCV merged', () => {
    const t = (h: number, m: number): number => Date.UTC(2025, 2, 4, h, m);
    const src: Bar[] = [
        [t(15, 58), 10, 12, 9, 11, 1],
        [t(15, 59), 11, 13, 10, 12, 2],
        [t(16, 0), 12, 14, 8, 13, 3],
        [t(16, 4), 13, 15, 12, 14, 4],
        [t(16, 5), 14, 14, 14, 14, 5],
    ];
    assert.deepEqual(aggregate(src, '5Min'), [
        [t(15, 55), 10, 13, 9, 12, 3],
        [t(16, 0), 12, 15, 8, 14, 7],
        [t(16, 5), 14, 14, 14, 14, 5],
    ]);
    assert.deepEqual(aggregate(src, '1Hour'), [
        [t(15, 0), 10, 13, 9, 12, 3],
        [t(16, 0), 12, 15, 8, 14, 12],
    ]);
    // 4-hour buckets start at 12:00 and 16:00 UTC in winter and in summer alike.
    assert.deepEqual(
        aggregate(src, '4Hour').map((b) => iso(b[0])),
        ['2025-03-04T12:00:00.000Z', '2025-03-04T16:00:00.000Z'],
    );
    assert.equal(iso(bucketStart('4Hour', Date.UTC(2025, 6, 1, 13, 30))), '2025-07-01T12:00:00.000Z');
    assert.equal(iso(bucketStart('8Hour', Date.UTC(2025, 2, 3, 13, 17))), '2025-03-03T08:00:00.000Z');
    assert.equal(iso(bucketStart('12Hour', Date.UTC(2025, 2, 3, 13, 17))), '2025-03-03T12:00:00.000Z');
});

test('1D → 1W from Monday 00:00 New York (holiday Mondays and DST included), 1M from the 1st', () => {
    const ny = (y: number, m: number, d: number): number => nyMidnightOf(y, m, d);
    assert.equal(iso(ny(2025, 3, 7)), '2025-03-07T05:00:00.000Z'); // EST
    assert.equal(iso(ny(2025, 3, 10)), '2025-03-10T04:00:00.000Z'); // EDT
    const daily: Bar[] = [
        [ny(2024, 1, 16), 1, 5, 1, 2, 10], // MLK Monday 15th is a holiday
        [ny(2024, 1, 19), 2, 6, 0.5, 3, 20],
        [ny(2025, 3, 7), 3, 3, 3, 3, 1],
        [ny(2025, 3, 10), 4, 4, 4, 4, 1],
        [ny(2025, 3, 14), 5, 5, 5, 5, 1],
    ];
    assert.deepEqual(
        aggregate(daily, '1Week').map((b) => [iso(b[0]), ...b.slice(1)]),
        [
            ['2024-01-15T05:00:00.000Z', 1, 6, 0.5, 3, 30],
            ['2025-03-03T05:00:00.000Z', 3, 3, 3, 3, 1],
            ['2025-03-10T04:00:00.000Z', 4, 5, 4, 5, 2],
        ],
    );
    assert.deepEqual(
        aggregate(daily, '1Month').map((b) => iso(b[0])),
        ['2024-01-01T05:00:00.000Z', '2025-03-01T05:00:00.000Z'],
    );
    // A month that starts in summer time and ends in winter time.
    assert.equal(iso(bucketStart('1Month', ny(2025, 11, 20))), '2025-11-01T04:00:00.000Z');
    assert.equal(iso(bucketStart('1Day', Date.UTC(2025, 2, 4, 21))), '2025-03-04T05:00:00.000Z');
});

// ── Forming bars and incremental ranges ─────────────────────────────────────────────────

test('the forming bar is never stored but is served', async () => {
    assert.equal(iso(closedBefore('1Min', Date.UTC(2025, 2, 12, 15, 30, 30))), '2025-03-12T15:29:00.000Z');
    assert.equal(iso(closedBefore('1Day', Date.UTC(2025, 2, 12, 15, 30))), '2025-03-12T04:00:00.000Z');
    const now = Date.UTC(2025, 2, 12, 15, 30, 30);
    const up = new FakeAlpaca();
    up.m1 = minutes(now - 200 * MIN - 30_000, now - 30_000);
    up.d1 = days(Date.UTC(2025, 1, 1), now);
    const db = tempDb();
    const cache = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, backfill: false });
    const served = await cache.bars('AAPL', '1Min', null, null, 50);
    assert.equal(served.at(-1)![0], Date.UTC(2025, 2, 12, 15, 30)); // the forming minute
    const daily = await cache.bars('AAPL', '1Day', null, null, 1000);
    assert.equal(daily.at(-1)![0], nyMidnightOf(2025, 3, 12)); // today's forming day
    const s = cache.status('AAPL');
    assert.ok(s.bars1m > 0 && s.bars1d > 0);
    // Stored: every minute before 15:29 (grace minute) and every day before today.
    const sym = db.symbolId('alpaca', 'AAPL', false)!;
    assert.ok(db.stats(sym, '1Min').latest! < Date.UTC(2025, 2, 12, 15, 29));
    assert.ok(db.stats(sym, '1Day').latest! < nyMidnightOf(2025, 3, 12));

    // BYMA: today's bar (Buenos Aires date) is not stored; only new days are added later.
    const byma = new BymaCache({ db: getter(db), now: () => now });
    const today = baToday(now);
    assert.equal(iso(today), '2025-03-12T00:00:00.000Z');
    const hist: Bar[] = [0, 1, 2, 3].map((k) => [today - (3 - k) * DAY, 10 + k, 11 + k, 9 + k, 10.5 + k, 100]);
    assert.deepEqual(byma.save('stocks', 'GGAL', hist), { added: 3, replaced: false });
    assert.deepEqual(byma.load('stocks', 'GGAL')!.bars.map((b) => b[0]), hist.slice(0, 3).map((b) => b[0]));
    const later = new BymaCache({ db: getter(db), now: () => now + DAY });
    assert.deepEqual(later.save('stocks', 'GGAL', hist), { added: 1, replaced: false });
    // A changed past replaces the stored history.
    const adjusted = hist.map((b) => [b[0], b[1] / 2, b[2] / 2, b[3] / 2, b[4] / 2, b[5]] as Bar);
    assert.deepEqual(later.save('stocks', 'GGAL', adjusted), { added: 4, replaced: true });
    assert.deepEqual(later.load('stocks', 'GGAL')!.bars, adjusted);
});

test('incremental updates only ask for bars after the stored coverage', async () => {
    assert.equal(incrementalRange(null, 100), null);
    assert.equal(incrementalRange(200, 100), null);
    assert.deepEqual(incrementalRange(100, 250), { start: 100, end: 250 });

    let now = Date.UTC(2025, 2, 12, 15, 30, 30);
    const up = new FakeAlpaca();
    up.m1 = minutes(now - 400 * MIN - 30_000, now - 30_000);
    const db = tempDb();
    const cache = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, backfill: false });
    await cache.bars('AAPL', '1Min', null, null, 300);
    const hi = db.coverage(db.symbolId('alpaca', 'AAPL', false)!, '1Min')!.hi;
    assert.equal(hi, closedBefore('1Min', now));

    now += 10 * MIN;
    up.m1 = minutes(up.m1[0]![0], now - 30_000);
    up.calls = [];
    const served = await cache.bars('AAPL', '5Min', null, null, 20);
    assert.deepEqual(
        up.calls.map((c) => [c.tf, c.q.sort, c.q.start]),
        [['1Min', 'asc', hi]],
    );
    assert.deepEqual(served, aggregate(up.m1, '5Min').slice(-20));

    // A past window inside the coverage asks nothing.
    up.calls = [];
    const start = Date.UTC(2025, 2, 12, 12, 0);
    const end = Date.UTC(2025, 2, 12, 13, 59);
    assert.deepEqual(await cache.bars('AAPL', '1Hour', start, end, 1000), aggregate(up.m1, '1Hour').filter((b) => b[0] >= start && b[0] <= end));
    assert.deepEqual(await cache.bars('AAPL', '15Min', start + 7 * MIN, end, 3), aggregate(up.m1, '15Min').filter((b) => b[0] >= start + 7 * MIN && b[0] <= end).slice(-3));
    assert.deepEqual(up.calls, []);
});

test('cached windows longer than one database read equal aggregating every bar at once', async () => {
    const now = Date.UTC(2025, 2, 12, 15, 30, 30);
    const up = new FakeAlpaca();
    // Uneven minutes and fractional volumes over about 5 weeks: several 5,000-row reads.
    up.m1 = minutes(Date.UTC(2025, 1, 5), now - 30_000)
        .filter((b) => (b[0] / MIN) % 7 !== 3)
        .map((b) => [b[0], b[1], b[2], b[3], b[4], 0.1 + ((b[0] / MIN) % 13) / 7]);
    up.d1 = days(Date.UTC(2010, 0, 4), now);
    const cache = new AlpacaCache({ db: getter(tempDb()), fetchPage: up.fetchPage, now: () => now, pause: 0, busyWait: 0 });
    await cache.bars('AAPL', '1Day', null, null, 10);
    await cache.idle();
    assert.equal(cache.status('AAPL').complete, true);
    up.calls = [];
    for (const tf of ['1Min', '5Min', '1Hour', '4Hour', '12Hour', '1Day', '1Week', '1Month']) {
        const all = aggregate(baseOf(tf) === '1Min' ? up.m1 : up.d1, tf);
        for (const start of [null, Date.UTC(2025, 1, 10, 3, 7)]) {
            for (const limit of [1, 37, 10_000]) {
                const expected = all.filter((b) => start === null || b[0] >= start).slice(-limit);
                assert.deepEqual(await cache.bars('AAPL', tf, start, null, limit), expected, `${tf} start=${start} limit=${limit}`);
            }
        }
    }
    assert.ok(up.calls.every((c) => c.q.sort === 'asc')); // only the forming bars came from upstream
});

// ── Backfill ────────────────────────────────────────────────────────────────────────────

test('backfill reaches the earliest upstream bar, survives budget refusals and resumes after a restart', async () => {
    const now = Date.UTC(2025, 2, 12, 15, 30, 30);
    const up = new FakeAlpaca();
    up.m1 = minutes(Date.UTC(2025, 1, 20), now - 30_000); // about 30 000 bars: several pages
    up.d1 = days(Date.UTC(2016, 0, 4), now);
    up.busy = 2;
    up.failAfter = 4;
    const db = tempDb();
    const first = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, pause: 0, busyWait: 0 });
    await first.bars('AAPL', '1Day', null, null, 10);
    await first.idle();
    const paused = first.status('AAPL');
    assert.equal(paused.complete, false);
    assert.ok(up.calls.filter((c) => c.background).every((c) => c.q.start === HISTORY_EARLY));

    // A new server session: the progress is read back from the file and the backfill resumes.
    db.close();
    up.failAfter = Infinity;
    const reopened = track(new HistoryDb(db.file));
    const second = new AlpacaCache({ db: getter(reopened), fetchPage: up.fetchPage, now: () => now, pause: 0, busyWait: 0 });
    second.resume();
    await second.idle();
    const done = second.status('AAPL');
    assert.equal(done.complete, true);
    assert.equal(done.earliest, up.d1[0]![0]);
    assert.equal(done.bars1d, up.d1.filter((b) => b[0] < closedBefore('1Day', now)).length);
    assert.equal(done.bars1m, up.m1.filter((b) => b[0] < closedBefore('1Min', now)).length);
    const sym = reopened.symbolId('alpaca', 'AAPL', false)!;
    assert.equal(reopened.coverage(sym, '1Min')!.complete, true);
    // Every weekly bar now comes from the cache.
    up.calls = [];
    const weeks = await second.bars('AAPL', '1Week', null, Date.UTC(2024, 11, 31), 10_000);
    assert.deepEqual(weeks, aggregate(up.d1, '1Week').filter((b) => b[0] <= Date.UTC(2024, 11, 31)));
    assert.equal(up.calls.length, 1); // only the once-per-session split check
});

// ── Splits ──────────────────────────────────────────────────────────────────────────────

test('a split upstream drops the cached history instead of mixing prices', async () => {
    const now = Date.UTC(2025, 2, 12, 15, 30, 30);
    const up = new FakeAlpaca();
    up.m1 = minutes(now - 100 * MIN - 30_000, now - 30_000);
    up.d1 = days(Date.UTC(2024, 0, 2), now);
    const db = tempDb();
    const before = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, backfill: false });
    await before.bars('AAPL', '1Day', null, null, 1000);
    await before.bars('AAPL', '1Min', null, null, 1000);
    const sym = db.symbolId('alpaca', 'AAPL', false)!;
    assert.ok(db.stats(sym, '1Day').count > 200);

    // A 4-for-1 split: upstream now answers every past price divided by four.
    up.m1 = minutes(now - 100 * MIN - 30_000, now - 30_000, 0.25);
    up.d1 = days(Date.UTC(2024, 0, 2), now, 0.25);
    const dropped: string[] = [];
    const after = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, backfill: false, onInvalidate: (t) => dropped.push(t) });
    const daily = await after.bars('AAPL', '1Day', null, null, 1000);
    assert.deepEqual(dropped, ['AAPL']);
    assert.deepEqual(daily, up.d1.slice(-1000));
    // Nothing stored keeps the old scale.
    const stored = db.allRows(sym, '1Day');
    assert.ok(stored.length > 200);
    for (const b of stored) assert.equal(b[4], up.d1.find((u) => u[0] === b[0])![4]);
    assert.equal(db.stats(sym, '1Min').count, 0);

    // Unchanged prices keep the cache.
    const again = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, backfill: false, onInvalidate: (t) => dropped.push(t) });
    await again.bars('AAPL', '1Day', null, null, 1000);
    assert.deepEqual(dropped, ['AAPL']);
});

test('a split less than 12 h after the last check is still caught on the next trading day', async () => {
    // Checked late on Tuesday (23:00 New York); the split shows up on Wednesday's session.
    let now = Date.UTC(2025, 2, 12, 3, 0); // 2025-03-11 23:00 New York
    const up = new FakeAlpaca();
    up.d1 = days(Date.UTC(2024, 0, 2), now);
    const db = tempDb();
    const dropped: string[] = [];
    const cache = new AlpacaCache({ db: getter(db), fetchPage: up.fetchPage, now: () => now, backfill: false, onInvalidate: (t) => dropped.push(t) });
    await cache.bars('AAPL', '1Day', null, null, 1000);

    now += 11 * 60 * MIN; // 2025-03-12 10:00 New York: under 12 h, but a new trading day
    up.d1 = days(Date.UTC(2024, 0, 2), now, 0.25);
    const daily = await cache.bars('AAPL', '1Day', null, null, 1000);
    assert.deepEqual(dropped, ['AAPL']);
    for (const b of daily) assert.equal(b[4], up.d1.find((u) => u[0] === b[0])![4]);
});

// ── Robustness ──────────────────────────────────────────────────────────────────────────

test('a corrupt database file is recreated; an unusable path falls back to upstream', async () => {
    const db = tempDb();
    writeFileSync(db.file, 'this is not a database, just garbage '.repeat(200));
    assert.equal(db.open(), true);
    assert.equal(db.symbolId('alpaca', 'AAPL', true), 1);

    // A file that claims to be SQLite but is damaged.
    const damaged = tempDb();
    writeFileSync(damaged.file, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 0xab)]));
    assert.equal(damaged.open(), true);
    assert.equal(damaged.coverage(1, '1Min'), null);

    // The path is a directory: no cache, but bars are still served (and the directory survives).
    const dir = mkdtempSync(join(tmpdir(), 'oc-history-dir-'));
    dirs.push(dir);
    const broken = track(new HistoryDb(dir));
    const now = Date.UTC(2025, 2, 12, 15, 30, 30);
    const up = new FakeAlpaca();
    up.m1 = minutes(now - 30 * MIN, now - 30_000);
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: string) => void warnings.push(m);
    try {
        const cache = new AlpacaCache({ db: getter(broken), fetchPage: up.fetchPage, now: () => now, backfill: false });
        assert.deepEqual(await cache.bars('AAPL', '1Min', null, null, 10), up.m1.slice(-10));
        assert.equal(cache.status('AAPL').enabled, false);
    } finally {
        console.warn = warn;
    }
    assert.ok(warnings.some((w) => w.startsWith('[history] ')));
});

// The Tiingo pre-history tests run with this file (npm run test:unit runs only this entry point).

test('a database locked by another process is not deleted', () => {
    const db = tempDb();
    assert.equal(db.open(), true);
    const sym = db.symbolId('alpaca', 'AAPL', true);
    db.close();
    const holder = new DatabaseSync(db.file);
    holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;');
    assert.equal(track(new HistoryDb(db.file)).open(), false);
    holder.close();
    const again = track(new HistoryDb(db.file));
    assert.equal(again.open(), true);
    assert.equal(again.symbolId('alpaca', 'AAPL', false), sym);
});
