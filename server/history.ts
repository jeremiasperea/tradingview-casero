// Local price-history cache for `ALPACA:` and `BYMA:` symbols: one SQLite database (built-in
// `node:sqlite`, no dependency) in a git-ignored file, `.cache/history.sqlite` at the project
// root. It only holds the symbols the user opens (lazy) and can be deleted at any time: every
// bar in it can be downloaded again.
//
// ALPACA: stores 1-minute bars (pre-market and after-hours included) and daily bars, both
// split-adjusted exactly as the charts show them (`adjustment=split`). Every other timeframe is
// aggregated here from those two, on Alpaca's own bucket boundaries (checked against Alpaca's
// responses): minutes and hours on UTC epoch multiples, weeks from Monday 00:00 New York, months
// from the 1st 00:00 New York. Like Alpaca, a window [start, end] holds the buckets that START
// inside it, each with its full content.
//   - Coverage: per symbol and base timeframe the database keeps `[lo, hi)`, the span in which
//     every closed bar is stored (`complete` = nothing older exists upstream). Requests inside
//     it are answered from the database; newer bars are fetched incrementally (only after `hi`).
//   - The forming bar (the current minute, plus one minute of grace; today's daily bar until
//     00:00 New York) is never stored: it is fetched each time and merged into the answer.
//   - Backfill: after the first request a background worker walks each symbol back to the
//     earliest bar Alpaca returns (no app-imposed start date), one symbol at a time, with the
//     lower priority of the shared request budget. Progress lives in the database, so it
//     resumes after a restart.
//   - Splits: once per symbol every 12 hours the newest stored daily bars are compared with fresh
//     upstream ones; if the prices moved (a split since they were stored) the symbol's cache is
//     dropped and downloaded again, so adjusted and unadjusted prices never mix.
//   - Pre-history: once a symbol's daily backfill is complete, an optional `Prehistory` source
//     (server/tiingo.ts) may add split-adjusted daily bars strictly before Alpaca's first daily
//     bar. Its state per symbol lives in `tiingo_state` (dropped with the symbol's bars) and its
//     request counters in `tiingo_requests` / `tiingo_symbols`.
// BYMA: stores data912's full daily history (one request returns all of it), adding only the new
// closed days; a changed past (a corporate action applied retroactively) replaces the symbol.
//
// Any database problem degrades to upstream-only behaviour with a warning; an unreadable or
// corrupt file is deleted and recreated.
import { mkdirSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Plugin } from 'vite';

/** `[openTimeUtcMs, open, high, low, close, volume]`. */
export type Bar = [number, number, number, number, number, number];
export type Base = '1Min' | '1Day';

const MIN = 60_000;
const HOUR = 60 * MIN;
export const HOUR_MS = HOUR;
/** The earliest date ever asked upstream: the source decides where history really starts. */
export const HISTORY_EARLY = Date.UTC(1990, 0, 1);
/** Bars per upstream page (Alpaca's maximum). */
export const PAGE = 10_000;
/** Pages an interactive request may spend catching up before it falls back to upstream only. */
const INTERACTIVE_PAGES = 3;
const VERIFY_EVERY = 12 * HOUR;
/** Relative price change that means the stored bars no longer match upstream (a split). */
const SPLIT_TOLERANCE = 0.002;
const CHUNK = 5000;
const SCHEMA_VERSION = 1;
const DB_RETRY = 5 * MIN;

/** Upstream refused a background request: the budget is reserved for interactive ones. */
export class Busy extends Error {}
/** A database operation failed; callers fall back to upstream only. */
export class DbError extends Error {}

const warned = new Map<string, number>();
/** Warn at most once a minute per message key. Messages never carry secrets (no URLs or keys). */
function warn(key: string, message: string): void {
    const now = Date.now();
    if (now - (warned.get(key) ?? 0) < MIN) return;
    warned.set(key, now);
    console.warn(`[history] ${message}`);
}

// ── Tickers ─────────────────────────────────────────────────────────────────────────────

/** One US ticker as Alpaca writes it: AAPL, BRK.B, SPY… Upper case only. */
export function validAlpacaTicker(raw: string): string | null {
    return raw.length <= 12 && /^[A-Z][A-Z0-9]{0,9}(?:\.[A-Z]{1,2})?$/.test(raw) ? raw : null;
}

/** One BYMA ticker as data912 writes it: GGAL, YPFD, BMA.D, BRK.B… */
export function validBymaTicker(raw: string): string | null {
    const t = raw.trim().toUpperCase();
    return t.length <= 10 && /^[A-Z0-9]+(?:\.[A-Z0-9]+)*$/.test(t) ? t : null;
}

// ── Time and buckets ────────────────────────────────────────────────────────────────────

const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
const BA = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' });
const WEEKDAY: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function nyParts(t: number): { y: number; m: number; d: number; hour: number; minute: number; wd: number } {
    const p: Record<string, string> = {};
    for (const x of NY.formatToParts(t)) if (x.type !== 'literal') p[x.type] = x.value;
    return { y: +p.year!, m: +p.month!, d: +p.day!, hour: +p.hour!, minute: +p.minute!, wd: WEEKDAY[p.weekday!] ?? 0 };
}

/** 00:00 New York of a calendar date (month 1-12; day or month may overflow). */
export function nyMidnightOf(y: number, m: number, d: number): number {
    // 05:00 UTC is 00:00 EST or 01:00 EDT of the same date: step back by the clock shown.
    const guess = Date.UTC(y, m - 1, d, 5);
    const p = nyParts(guess);
    return guess - (p.hour * 60 + p.minute) * MIN;
}

/** 00:00 New York of the day containing `t`. */
export function nyMidnight(t: number): number {
    const p = nyParts(t);
    return nyMidnightOf(p.y, p.m, p.d);
}

/** Today's date in Buenos Aires as 00:00 UTC (how BYMA daily bars are stamped). */
export function baToday(now: number): number {
    const p: Record<string, string> = {};
    for (const x of BA.formatToParts(now)) if (x.type !== 'literal') p[x.type] = x.value;
    return Date.UTC(+p.year!, +p.month! - 1, +p.day!);
}

const STEP_MINUTES: Record<string, number> = { '1Min': 1, '3Min': 3, '5Min': 5, '15Min': 15, '30Min': 30, '1Hour': 60, '2Hour': 120, '4Hour': 240, '6Hour': 360, '8Hour': 480, '12Hour': 720 };

/** The stored timeframe a request is built from. */
export function baseOf(tf: string): Base {
    return tf in STEP_MINUTES ? '1Min' : '1Day';
}

/** Start of the bucket of timeframe `tf` that contains `t` (Alpaca's boundaries). */
export function bucketStart(tf: string, t: number): number {
    const step = STEP_MINUTES[tf];
    if (step) return Math.floor(t / (step * MIN)) * step * MIN;
    const p = nyParts(t);
    if (tf === '1Week') return nyMidnightOf(p.y, p.m, p.d - p.wd);
    if (tf === '1Month') return nyMidnightOf(p.y, p.m, 1);
    return nyMidnightOf(p.y, p.m, p.d);
}

/** Start of the bucket after the one starting at `start`. */
export function nextBucket(tf: string, start: number): number {
    const step = STEP_MINUTES[tf];
    if (step) return start + step * MIN;
    const p = nyParts(start);
    if (tf === '1Week') return nyMidnightOf(p.y, p.m, p.d + 7);
    if (tf === '1Month') return nyMidnightOf(p.y, p.m + 1, 1);
    return nyMidnightOf(p.y, p.m, p.d + 1);
}

/** The first bucket starting at or after `t`. */
function ceilBucket(tf: string, t: number): number {
    const s = bucketStart(tf, t);
    return s === t ? s : nextBucket(tf, s);
}

/** Groups ascending base bars into `tf` buckets (open of the first, close of the last). */
export function aggregate(bars: readonly Bar[], tf: string): Bar[] {
    if (tf === '1Min' || tf === '1Day') return bars.map((b) => [...b] as Bar);
    const out: Bar[] = [];
    let last: Bar | undefined;
    for (const b of bars) {
        const slot = bucketStart(tf, b[0]);
        if (last && last[0] === slot) {
            last[2] = Math.max(last[2], b[2]);
            last[3] = Math.min(last[3], b[3]);
            last[4] = b[4];
            last[5] += b[5];
        } else {
            last = [slot, b[1], b[2], b[3], b[4], b[5]];
            out.push(last);
        }
    }
    return out;
}

/**
 * Bars opening before this instant are closed and may be stored. 1-minute bars get one extra
 * minute of grace (late trades); a daily bar closes at the next 00:00 New York.
 */
export function closedBefore(base: Base, now: number): number {
    return base === '1Min' ? Math.floor(now / MIN) * MIN - MIN : nyMidnight(now);
}

/** The upstream range an incremental update asks for: only after the stored coverage. */
export function incrementalRange(hi: number | null, upTo: number): { start: number; end: number } | null {
    return hi === null || upTo < hi ? null : { start: hi, end: upTo };
}

// ── Database ────────────────────────────────────────────────────────────────────────────

type Sqlite = typeof import('node:sqlite');
let sqliteModule: Sqlite | null | undefined;
function sqlite(): Sqlite | null {
    if (sqliteModule === undefined) {
        try {
            sqliteModule = createRequire(import.meta.url)('node:sqlite') as Sqlite;
        } catch {
            sqliteModule = null;
            warn('sqlite', 'node:sqlite is not available in this Node version; price history is not cached');
        }
    }
    return sqliteModule;
}

const TABLE: Record<Base, string> = { '1Min': 'bars_1m', '1Day': 'bars_1d' };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS symbols (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,          -- 'alpaca', 'byma-stocks' or 'byma-cedears'
    ticker TEXT NOT NULL,
    adjustment TEXT NOT NULL,      -- price adjustment of every stored bar ('split' or 'none')
    UNIQUE (source, ticker)
);
CREATE TABLE IF NOT EXISTS coverage (
    symbol INTEGER NOT NULL REFERENCES symbols(id),
    base TEXT NOT NULL,            -- '1Min' or '1Day'
    lo INTEGER NOT NULL,           -- every closed bar in [lo, hi) is stored
    hi INTEGER NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,  -- 1: nothing older than lo exists upstream
    refreshed_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (symbol, base)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bars_1m (
    symbol INTEGER NOT NULL, t INTEGER NOT NULL,
    o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL, v REAL NOT NULL,
    PRIMARY KEY (symbol, t)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bars_1d (
    symbol INTEGER NOT NULL, t INTEGER NOT NULL,
    o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL, v REAL NOT NULL,
    PRIMARY KEY (symbol, t)
) WITHOUT ROWID;
`;

/** Pre-history tables: created on every open, so an existing cache keeps its bars. */
const PREHISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS tiingo_state (
    symbol INTEGER PRIMARY KEY,    -- symbols.id
    state TEXT NOT NULL,           -- 'pending', 'done', 'mismatch', 'limited' or 'unavailable'
    earliest INTEGER,              -- first stored pre-history bar
    bars INTEGER NOT NULL DEFAULT 0,
    overlap REAL,                  -- median relative close difference against Alpaca
    reason TEXT,                   -- why it is not done (never a secret)
    retry_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tiingo_requests (at INTEGER NOT NULL, ticker TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tiingo_requests_at ON tiingo_requests (at);
CREATE TABLE IF NOT EXISTS tiingo_symbols (
    month TEXT NOT NULL,           -- 'YYYY-MM' (UTC)
    ticker TEXT NOT NULL,
    PRIMARY KEY (month, ticker)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tiingo_claims (
    symbol INTEGER PRIMARY KEY,    -- symbols.id; a request for it is in flight in some server
    until INTEGER NOT NULL         -- ignored after this time (that server died)
);
`;

export type PrehistoryState = 'pending' | 'done' | 'mismatch' | 'limited' | 'unavailable';
export interface PrehistoryRow {
    state: PrehistoryState;
    earliest: number | null;
    bars: number;
    overlap: number | null;
    reason: string | null;
    retryAt: number;
    updatedAt: number;
}
/** Pre-history requests made recently, for the source's limits. */
export interface PrehistoryUsage {
    /** Requests in the last hour and the oldest of them. */
    hour: number;
    hourOldest: number | null;
    /** Requests in the last 24 hours and the oldest of them. */
    day: number;
    dayOldest: number | null;
    /** Distinct tickers asked this calendar month (UTC) and whether `ticker` is one of them. */
    monthSymbols: number;
    known: boolean;
}
const monthOf = (t: number): string => new Date(t).toISOString().slice(0, 7);

export interface Coverage {
    lo: number;
    hi: number;
    complete: boolean;
    refreshedAt: number;
}

const CORRUPT = /malformed|not a database|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB|disk image/i;
/** Wait for a locked file when opening it, in ms: short, because it blocks the whole server. */
const OPEN_WAIT = 1000;
/** Another process holds the file: never a reason to delete it. */
const LOCKED = /database (?:\w+ )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i;

export class HistoryDb {
    readonly file: string;
    private db: DatabaseSync | null = null;
    private readonly stmts = new Map<string, StatementSync>();
    private failedAt = 0;

    constructor(file: string) {
        this.file = file;
    }

    get ready(): boolean {
        return this.db !== null;
    }

    /** Opens (or creates) the database; an unreadable file is deleted and created again, a locked one is left alone. */
    open(): boolean {
        if (this.db) return true;
        if (Date.now() - this.failedAt < DB_RETRY) return false;
        const S = sqlite();
        if (!S) return false;
        try {
            this.db = this.openFile(S);
            return true;
        } catch (err) {
            if (LOCKED.test(reason(err))) {
                this.failedAt = Date.now();
                warn(`locked:${this.file}`, `cache file in use by another process, serving upstream only for now (${reason(err)})`);
                return false;
            }
            warn(`open:${this.file}`, `cache file unreadable, recreating it (${reason(err)})`);
        }
        try {
            this.removeFiles();
            this.db = this.openFile(S);
            return true;
        } catch (err) {
            this.failedAt = Date.now();
            warn(`disabled:${this.file}`, `cache disabled, serving upstream only (${reason(err)})`);
            return false;
        }
    }

    private openFile(S: Sqlite): DatabaseSync {
        mkdirSync(dirname(this.file), { recursive: true });
        const db = new S.DatabaseSync(this.file);
        try {
            db.exec(`PRAGMA busy_timeout = ${OPEN_WAIT}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`);
            const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
            if (version !== SCHEMA_VERSION) {
                db.exec('DROP TABLE IF EXISTS bars_1m; DROP TABLE IF EXISTS bars_1d; DROP TABLE IF EXISTS coverage; DROP TABLE IF EXISTS symbols; DROP TABLE IF EXISTS tiingo_state;');
                db.exec(SCHEMA);
                db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
            }
            db.exec(PREHISTORY_SCHEMA);
            db.prepare('SELECT count(*) FROM coverage').get();
            db.exec('PRAGMA busy_timeout = 5000');
            return db;
        } catch (err) {
            db.close();
            throw err;
        }
    }

    private removeFiles(): void {
        for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(this.file + suffix, { force: true });
    }

    close(): void {
        try {
            this.db?.close();
        } catch {
            /* already closed */
        }
        this.db = null;
        this.stmts.clear();
    }

    /** Run `fn` against the open database; failures become DbError (corruption recreates the file). */
    private run<T>(fn: (db: DatabaseSync) => T): T {
        if (!this.db && !this.open()) throw new DbError('cache unavailable');
        try {
            return fn(this.db!);
        } catch (err) {
            if (CORRUPT.test(reason(err))) {
                warn('corrupt', `cache file corrupt, recreating it (${reason(err)})`);
                this.close();
                try {
                    this.removeFiles();
                } catch {
                    /* open() reports it */
                }
                this.open();
            }
            throw new DbError(reason(err));
        }
    }

    private stmt(db: DatabaseSync, sql: string): StatementSync {
        let s = this.stmts.get(sql);
        if (!s) this.stmts.set(sql, (s = db.prepare(sql)));
        return s;
    }

    symbolId(source: string, ticker: string, create: boolean, adjustment = 'split'): number | null {
        return this.run((db) => {
            const row = this.stmt(db, 'SELECT id FROM symbols WHERE source = ? AND ticker = ?').get(source, ticker) as { id: number } | undefined;
            if (row) return Number(row.id);
            if (!create) return null;
            this.stmt(db, 'INSERT INTO symbols (source, ticker, adjustment) VALUES (?, ?, ?)').run(source, ticker, adjustment);
            return Number((this.stmt(db, 'SELECT id FROM symbols WHERE source = ? AND ticker = ?').get(source, ticker) as { id: number }).id);
        });
    }

    coverage(symbol: number, base: Base): Coverage | null {
        return this.run((db) => {
            const r = this.stmt(db, 'SELECT lo, hi, complete, refreshed_at FROM coverage WHERE symbol = ? AND base = ?').get(symbol, base) as
                | { lo: number; hi: number; complete: number; refreshed_at: number }
                | undefined;
            return r ? { lo: Number(r.lo), hi: Number(r.hi), complete: !!r.complete, refreshedAt: Number(r.refreshed_at) } : null;
        });
    }

    /**
     * Stores `bars` and widens the coverage to `range` (merged with the stored one) in one
     * transaction. A range disjoint from the stored coverage is refused (returns false).
     */
    extend(symbol: number, base: Base, bars: readonly Bar[], range: Coverage): boolean {
        return this.run((db) => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const cur = this.coverage(symbol, base);
                if (cur && (range.hi < cur.lo || range.lo > cur.hi)) {
                    db.exec('ROLLBACK');
                    return false;
                }
                const next: Coverage = cur
                    ? { lo: Math.min(cur.lo, range.lo), hi: Math.max(cur.hi, range.hi), complete: cur.complete || range.complete, refreshedAt: Math.max(cur.refreshedAt, range.refreshedAt) }
                    : range;
                const insert = this.stmt(db, `INSERT OR REPLACE INTO ${TABLE[base]} (symbol, t, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?)`);
                for (const b of bars) insert.run(symbol, b[0], b[1], b[2], b[3], b[4], b[5]);
                this.stmt(db, 'INSERT OR REPLACE INTO coverage (symbol, base, lo, hi, complete, refreshed_at) VALUES (?, ?, ?, ?, ?, ?)').run(
                    symbol,
                    base,
                    next.lo,
                    next.hi,
                    next.complete ? 1 : 0,
                    next.refreshedAt,
                );
                db.exec('COMMIT');
                return true;
            } catch (err) {
                if (db.isTransaction) db.exec('ROLLBACK');
                throw err;
            }
        });
    }

    /** Up to `n` stored bars at or before `upper`, newest first. */
    rowsDesc(symbol: number, base: Base, upper: number, n: number): Bar[] {
        return this.run((db) =>
            (this.stmt(db, `SELECT t, o, h, l, c, v FROM ${TABLE[base]} WHERE symbol = ? AND t <= ? ORDER BY t DESC LIMIT ?`).all(symbol, upper, n) as Array<Record<string, number>>).map(toBar),
        );
    }

    /** Up to `n` stored bars at or after `lower`, oldest first. */
    rowsAsc(symbol: number, base: Base, lower: number, n: number): Bar[] {
        return this.run((db) =>
            (this.stmt(db, `SELECT t, o, h, l, c, v FROM ${TABLE[base]} WHERE symbol = ? AND t >= ? ORDER BY t LIMIT ?`).all(symbol, lower, n) as Array<Record<string, number>>).map(toBar),
        );
    }

    /** Every stored bar of a symbol, oldest first. */
    allRows(symbol: number, base: Base): Bar[] {
        return this.run((db) => (this.stmt(db, `SELECT t, o, h, l, c, v FROM ${TABLE[base]} WHERE symbol = ? ORDER BY t`).all(symbol) as Array<Record<string, number>>).map(toBar));
    }

    stats(symbol: number, base: Base): { count: number; earliest: number | null; latest: number | null } {
        return this.run((db) => {
            const r = this.stmt(db, `SELECT count(*) AS n, min(t) AS lo, max(t) AS hi FROM ${TABLE[base]} WHERE symbol = ?`).get(symbol) as { n: number; lo: number | null; hi: number | null };
            return { count: Number(r.n), earliest: r.lo === null ? null : Number(r.lo), latest: r.hi === null ? null : Number(r.hi) };
        });
    }

    /** Forgets every bar and the coverage of a symbol (its id stays). */
    clearSymbol(symbol: number): void {
        this.run((db) => {
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const table of Object.values(TABLE)) this.stmt(db, `DELETE FROM ${table} WHERE symbol = ?`).run(symbol);
                this.stmt(db, 'DELETE FROM coverage WHERE symbol = ?').run(symbol);
                // The pre-history goes with the bars: the next backfill asks for it again.
                this.stmt(db, 'DELETE FROM tiingo_state WHERE symbol = ?').run(symbol);
                db.exec('COMMIT');
            } catch (err) {
                if (db.isTransaction) db.exec('ROLLBACK');
                throw err;
            }
        });
    }

    // ── Pre-history (server/tiingo.ts) ──

    prehistoryState(symbol: number): PrehistoryRow | null {
        return this.run((db) => {
            const r = this.stmt(db, 'SELECT state, earliest, bars, overlap, reason, retry_at, updated_at FROM tiingo_state WHERE symbol = ?').get(symbol) as
                | { state: PrehistoryState; earliest: number | null; bars: number; overlap: number | null; reason: string | null; retry_at: number; updated_at: number }
                | undefined;
            return r
                ? {
                      state: r.state,
                      earliest: r.earliest === null ? null : Number(r.earliest),
                      bars: Number(r.bars),
                      overlap: r.overlap === null ? null : Number(r.overlap),
                      reason: r.reason,
                      retryAt: Number(r.retry_at),
                      updatedAt: Number(r.updated_at),
                  }
                : null;
        });
    }

    setPrehistoryState(symbol: number, row: PrehistoryRow): void {
        this.run((db) => this.writeState(db, symbol, row));
    }

    private writeState(db: DatabaseSync, symbol: number, row: PrehistoryRow): void {
        this.stmt(db, 'INSERT OR REPLACE INTO tiingo_state (symbol, state, earliest, bars, overlap, reason, retry_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            symbol,
            row.state,
            row.earliest,
            row.bars,
            row.overlap,
            row.reason,
            row.retryAt,
            row.updatedAt,
        );
    }

    /**
     * Stores pre-history daily bars (all strictly before the stored ones), lowers the complete
     * daily coverage to the first of them and records `row`, in one transaction. Refused (false)
     * when the symbol's daily coverage is gone or incomplete (dropped meanwhile).
     */
    storePrehistory(symbol: number, bars: readonly Bar[], row: PrehistoryRow): boolean {
        return this.run((db) => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const cov = this.coverage(symbol, '1Day');
                const first = this.stats(symbol, '1Day').earliest;
                if (!cov?.complete || first === null || bars.some((b) => b[0] >= first)) {
                    db.exec('ROLLBACK');
                    return false;
                }
                const insert = this.stmt(db, 'INSERT OR REPLACE INTO bars_1d (symbol, t, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?)');
                for (const b of bars) insert.run(symbol, b[0], b[1], b[2], b[3], b[4], b[5]);
                if (bars.length && bars[0]![0] < cov.lo) this.stmt(db, "UPDATE coverage SET lo = ? WHERE symbol = ? AND base = '1Day'").run(bars[0]![0], symbol);
                this.writeState(db, symbol, row);
                db.exec('COMMIT');
                return true;
            } catch (err) {
                if (db.isTransaction) db.exec('ROLLBACK');
                throw err;
            }
        });
    }

    /**
     * Runs `fn` holding the database's write lock, in one transaction: what it reads cannot change
     * under it, even when another process (dev and preview together) uses the same file.
     */
    exclusive<T>(fn: () => T): T {
        return this.run((db) => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const out = fn();
                db.exec('COMMIT');
                return out;
            } catch (err) {
                if (db.isTransaction) db.exec('ROLLBACK');
                throw err;
            }
        });
    }

    /** Until when a server has claimed the pre-history request of `symbol`; null when none has. */
    tiingoClaim(symbol: number): number | null {
        return this.run((db) => {
            const r = this.stmt(db, 'SELECT until FROM tiingo_claims WHERE symbol = ?').get(symbol) as { until: number } | undefined;
            return r ? Number(r.until) : null;
        });
    }

    setTiingoClaim(symbol: number, until: number): void {
        this.run((db) => this.stmt(db, 'INSERT OR REPLACE INTO tiingo_claims (symbol, until) VALUES (?, ?)').run(symbol, until));
    }

    /** Drops the claim taken until `until` (not a later one of another server). */
    releaseTiingoClaim(symbol: number, until: number): void {
        this.run((db) => this.stmt(db, 'DELETE FROM tiingo_claims WHERE symbol = ? AND until = ?').run(symbol, until));
    }

    /** Counts one pre-history request for `ticker` at `at` (and forgets requests older than 2 days). */
    tiingoRecord(ticker: string, at: number): void {
        this.run((db) => {
            this.stmt(db, 'INSERT INTO tiingo_requests (at, ticker) VALUES (?, ?)').run(at, ticker);
            this.stmt(db, 'INSERT OR IGNORE INTO tiingo_symbols (month, ticker) VALUES (?, ?)').run(monthOf(at), ticker);
            this.stmt(db, 'DELETE FROM tiingo_requests WHERE at < ?').run(at - 2 * 24 * HOUR);
        });
    }

    tiingoUsage(ticker: string, now: number): PrehistoryUsage {
        return this.run((db) => {
            const win = (since: number): { n: number; oldest: number | null } => {
                const r = this.stmt(db, 'SELECT count(*) AS n, min(at) AS oldest FROM tiingo_requests WHERE at > ? AND at <= ?').get(since, now) as { n: number; oldest: number | null };
                return { n: Number(r.n), oldest: r.oldest === null ? null : Number(r.oldest) };
            };
            const hour = win(now - HOUR);
            const day = win(now - 24 * HOUR);
            const month = monthOf(now);
            const symbols = this.stmt(db, 'SELECT count(*) AS n FROM tiingo_symbols WHERE month = ?').get(month) as { n: number };
            const known = !!this.stmt(db, 'SELECT 1 AS x FROM tiingo_symbols WHERE month = ? AND ticker = ?').get(month, ticker);
            return { hour: hour.n, hourOldest: hour.oldest, day: day.n, dayOldest: day.oldest, monthSymbols: Number(symbols.n), known };
        });
    }

    /** Tickers of `source` whose pre-history is still to be fetched (pending or deferred). */
    prehistoryPending(source: string): string[] {
        return this.run((db) =>
            (
                this.stmt(db, "SELECT s.ticker AS ticker FROM symbols s JOIN tiingo_state p ON p.symbol = s.id WHERE s.source = ? AND p.state IN ('pending', 'limited') ORDER BY s.ticker").all(source) as Array<{
                    ticker: string;
                }>
            ).map((r) => r.ticker),
        );
    }

    /** Tickers of `source` whose backfill has not finished. */
    unfinished(source: string): string[] {
        return this.run((db) =>
            (
                this.stmt(db, 'SELECT DISTINCT s.ticker AS ticker FROM symbols s JOIN coverage c ON c.symbol = s.id WHERE s.source = ? AND c.complete = 0 ORDER BY s.ticker').all(source) as Array<{
                    ticker: string;
                }>
            ).map((r) => r.ticker),
        );
    }
}

const toBar = (r: Record<string, number>): Bar => [Number(r.t), Number(r.o), Number(r.h), Number(r.l), Number(r.c), Number(r.v)];
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 160);

// The database of this server: opened on first use, at the path the Vite plugin sets.
let dbFile = join(process.cwd(), '.cache', 'history.sqlite');
let shared: HistoryDb | null = null;

/** Where the cache lives (relative to the project root). */
export function setHistoryFile(file: string): void {
    if (shared && shared.file !== file) {
        shared.close();
        shared = null;
    }
    dbFile = file;
}

/** The shared database, or null when it cannot be used (upstream-only mode). */
export function historyDb(): HistoryDb | null {
    shared ??= new HistoryDb(dbFile);
    return shared.open() ? shared : null;
}

// ── Upstream request counters (exposed by the status route) ─────────────────────────────

const counters = new Map<string, { interactive: number; background: number }>();

/** Count one upstream bars/history request for `symbol` (e.g. `ALPACA:AAPL`). */
export function countUpstream(symbol: string, background: boolean): void {
    let c = counters.get(symbol);
    if (!c) counters.set(symbol, (c = { interactive: 0, background: 0 }));
    if (background) c.background++;
    else c.interactive++;
}

export function upstreamCount(symbol: string): { interactive: number; background: number } {
    return { ...(counters.get(symbol) ?? { interactive: 0, background: 0 }) };
}

// ── ALPACA ──────────────────────────────────────────────────────────────────────────────

export interface PageQuery {
    start: number;
    end: number;
    limit: number;
    sort: 'asc' | 'desc';
    pageToken?: string;
}
export interface Page {
    /** In any order; normalised by the cache. */
    bars: Bar[];
    next: string | null;
}
/** One upstream bars page (Alpaca `/v2/stocks/{t}/bars`), `adjustment=split`. */
export type FetchPage = (ticker: string, timeframe: string, q: PageQuery, background: boolean) => Promise<Page>;

export interface AlpacaCacheOptions {
    db: () => HistoryDb | null;
    fetchPage: FetchPage;
    now?: () => number;
    /** Pause between background requests (ms). */
    pause?: number;
    /** Wait after the budget refused a background request (ms). */
    busyWait?: number;
    /** Start the background backfill after a request (default true). */
    backfill?: boolean;
    /** Called when a symbol's cache is dropped (split detected). */
    onInvalidate?: (ticker: string) => void;
    /** Daily bars before Alpaca's first one (server/tiingo.ts); none when absent. */
    prehistory?: Prehistory;
}

/** A source of daily bars older than Alpaca's first daily bar. */
export interface Prehistory {
    /** Whether the source can be asked at all (its key is set). */
    readonly configured: boolean;
    /**
     * Called once the symbol's daily backfill is complete. Fetches and stores the pre-history
     * when it is still due; returns when to try again (deferred by a limit or a failure) or null.
     * `current()` turns false when the symbol's cache was dropped meanwhile.
     */
    fill(db: HistoryDb, ticker: string, symbol: number, current: () => boolean): Promise<number | null>;
}

export interface PrehistoryStatus {
    configured: boolean;
    earliest: number | null;
    bars: number;
    state: PrehistoryState;
    /** Median relative close difference against Alpaca on the overlap (null before the check). */
    overlap: number | null;
    /** Why the state is not 'done' (never a secret). */
    reason: string | null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const byTime = (bars: Iterable<Bar>): Bar[] => {
    const m = new Map<number, Bar>();
    for (const b of bars) m.set(b[0], b);
    return [...m.values()].sort((a, b) => a[0] - b[0]);
};

export class AlpacaCache {
    private readonly opts: Required<Omit<AlpacaCacheOptions, 'onInvalidate' | 'prehistory'>> & Pick<AlpacaCacheOptions, 'onInvalidate' | 'prehistory'>;
    private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly queue: string[] = [];
    private running: string | null = null;
    private worker: Promise<void> | null = null;
    private readonly verified = new Map<string, number>();
    private readonly verifying = new Map<string, Promise<void>>();
    private readonly generation = new Map<string, number>();
    private readonly failedAt = new Map<string, number>();

    constructor(opts: AlpacaCacheOptions) {
        this.opts = { now: Date.now, pause: 1000, busyWait: 5000, backfill: true, ...opts };
    }

    private now(): number {
        return this.opts.now();
    }

    private gen(ticker: string): number {
        return this.generation.get(ticker) ?? 0;
    }

    private page(ticker: string, tf: string, q: PageQuery, background: boolean): Promise<Page> {
        countUpstream(`ALPACA:${ticker}`, background);
        return this.opts.fetchPage(ticker, tf, q, background);
    }

    /** The newest `limit` bars in [start, end] straight from upstream (newest pages first). */
    async downloadDesc(ticker: string, tf: string, start: number | null, end: number, limit: number): Promise<{ bars: Bar[]; exhausted: boolean }> {
        const got = new Map<number, Bar>();
        let token = '';
        let exhausted = false;
        for (let page = 0; page < INTERACTIVE_PAGES && got.size < limit; page++) {
            const r = await this.page(ticker, tf, { start: start ?? HISTORY_EARLY, end, limit: Math.min(PAGE, limit - got.size), sort: 'desc', ...(token ? { pageToken: token } : {}) }, false);
            for (const b of r.bars) got.set(b[0], b);
            token = r.next ?? '';
            if (!token) {
                exhausted = true;
                break;
            }
        }
        return { bars: byTime(got.values()).slice(-limit), exhausted };
    }

    /**
     * Bars of `tf` in [start ?? earliest, end ?? now], the newest `limit` buckets, exactly as
     * Alpaca would answer: from the cache when it covers the window, otherwise from upstream.
     */
    async bars(ticker: string, tf: string, start: number | null, end: number | null, limit: number): Promise<Bar[]> {
        const now = this.now();
        const reqEnd = Math.min(end ?? now, now);
        const db = this.opts.db();
        if (db) {
            try {
                return await this.cached(db, ticker, tf, start, reqEnd, limit, now);
            } catch (err) {
                if (!(err instanceof DbError)) throw err;
                warn('fallback', `cache unavailable for ALPACA:${ticker}, serving upstream only (${err.message})`);
            }
        }
        return (await this.downloadDesc(ticker, tf, start, reqEnd, limit)).bars;
    }

    private async cached(db: HistoryDb, ticker: string, tf: string, start: number | null, reqEnd: number, limit: number, now: number): Promise<Bar[]> {
        const base = baseOf(tf);
        let sym = db.symbolId('alpaca', ticker, false);
        if (sym !== null) await this.verify(db, ticker, sym);
        let cov = sym === null ? null : db.coverage(sym, base);
        // The window ends with the full bucket that starts at or before its end.
        const upTo = Math.min(now, nextBucket(tf, bucketStart(tf, reqEnd)) - 1);
        let tail: Bar[] = [];
        if (sym !== null && cov) {
            const range = incrementalRange(cov.hi, upTo);
            if (range) {
                const fresh = await this.forward(db, ticker, sym, base, range.start, range.end, false, INTERACTIVE_PAGES);
                if (fresh === null) {
                    // Too far behind to catch up now: the background worker does it.
                    this.ensureBackfill(ticker);
                    return (await this.downloadDesc(ticker, tf, start, reqEnd, limit)).bars;
                }
                tail = fresh;
                cov = db.coverage(sym, base);
            }
            if (cov) {
                const served = this.fromDb(db, sym, tf, base, start, upTo, limit, cov, tail);
                if (served) {
                    this.ensureBackfill(ticker);
                    return served;
                }
            }
        }
        const direct = await this.downloadDesc(ticker, tf, start, reqEnd, limit);
        if (direct.bars.length) {
            if (tf === base) this.absorb(db, ticker, base, direct, start, reqEnd, now);
            this.ensureBackfill(ticker);
        }
        return direct.bars;
    }

    /** Stores a direct base-timeframe answer when it touches the stored coverage (or there is none). */
    private absorb(db: HistoryDb, ticker: string, base: Base, r: { bars: Bar[]; exhausted: boolean }, start: number | null, reqEnd: number, now: number): void {
        const hi = Math.min(reqEnd + 1, closedBefore(base, now));
        const lo = r.exhausted ? (start ?? HISTORY_EARLY) : r.bars[0]![0];
        if (hi <= lo) return;
        // Bars just downloaded need no split check in this session.
        if (db.symbolId('alpaca', ticker, false) === null) this.verified.set(ticker, now);
        const sym = db.symbolId('alpaca', ticker, true)!;
        db.extend(
            sym,
            base,
            r.bars.filter((b) => b[0] >= lo && b[0] < hi),
            { lo, hi, complete: r.exhausted && (start === null || start <= HISTORY_EARLY), refreshedAt: now },
        );
    }

    /**
     * Fetches base bars in [from, upTo] (ascending pages), stores the closed ones and returns the
     * forming ones; null when `maxPages` ran out first (what was fetched is stored anyway).
     */
    private async forward(db: HistoryDb, ticker: string, sym: number, base: Base, from: number, upTo: number, background: boolean, maxPages: number): Promise<Bar[] | null> {
        const gen = this.gen(ticker);
        const got: Bar[] = [];
        let token = '';
        let done = false;
        for (let page = 0; page < maxPages; page++) {
            const r = await this.page(ticker, base, { start: from, end: upTo, limit: PAGE, sort: 'asc', ...(token ? { pageToken: token } : {}) }, background);
            got.push(...r.bars);
            token = r.next ?? '';
            if (!token) {
                done = true;
                break;
            }
        }
        const bars = byTime(got);
        const now = this.now();
        const cutoff = closedBefore(base, now);
        const hi = Math.min(done ? upTo + 1 : (bars.at(-1)?.[0] ?? from) + 1, cutoff);
        if (this.gen(ticker) === gen && hi > from) {
            db.extend(
                sym,
                base,
                bars.filter((b) => b[0] < hi),
                { lo: from, hi, complete: false, refreshedAt: now },
            );
        }
        return done ? bars.filter((b) => b[0] >= cutoff) : null;
    }

    /** Builds the answer from stored bars (plus the forming `tail`); null when not covered. */
    private fromDb(db: HistoryDb, sym: number, tf: string, base: Base, start: number | null, upTo: number, limit: number, cov: Coverage, tail: readonly Bar[]): Bar[] | null {
        const out: Bar[] = []; // finished buckets, newest first
        // Base bars of the current bucket only, newest first: a long window of 1-minute bars is
        // never held whole in memory.
        let pending: Bar[] = [];
        const flush = (): void => {
            if (pending.length) out.push(aggregate(pending.reverse(), tf)[0]!);
            pending = [];
        };
        let buckets = 0;
        let current = NaN;
        let stopped = false;
        const take = (bar: Bar): boolean => {
            const slot = bucketStart(tf, bar[0]);
            if (start !== null && slot < start) return false;
            if (slot !== current) {
                if (buckets === limit) return false;
                flush();
                buckets++;
                current = slot;
            }
            pending.push(bar);
            return true;
        };
        for (let i = tail.length - 1; i >= 0 && !stopped; i--) if (tail[i]![0] <= upTo && !take(tail[i]!)) stopped = true;
        let upper = Math.min(upTo, cov.hi - 1);
        while (!stopped) {
            const chunk = db.rowsDesc(sym, base, upper, CHUNK);
            for (const bar of chunk) {
                if (!take(bar)) {
                    stopped = true;
                    break;
                }
            }
            if (chunk.length < CHUNK) break;
            upper = chunk[chunk.length - 1]![0] - 1;
        }
        // Stopping early proves the older bucket boundary lies inside the coverage. Running out of
        // stored bars only answers when the coverage reaches the first wanted bucket.
        if (!stopped) {
            const need = start === null ? -Infinity : ceilBucket(tf, start);
            if (!cov.complete && cov.lo > need) return null;
        }
        flush();
        return out.reverse();
    }

    /** Split check: the newest stored daily bars must still match upstream. */
    private verify(db: HistoryDb, ticker: string, sym: number): Promise<void> {
        const at = this.verified.get(ticker);
        // Re-check every 12 h and also on each new New York day, so a split that lands within
        // 12 h of the last check is caught before the new session's bars are stored.
        if (at !== undefined && this.now() - at < VERIFY_EVERY && nyMidnight(this.now()) === nyMidnight(at)) return Promise.resolve();
        let job = this.verifying.get(ticker);
        if (!job) {
            job = (async () => {
                const base: Base = db.stats(sym, '1Day').count ? '1Day' : '1Min';
                const stored = db.rowsDesc(sym, base, Number.MAX_SAFE_INTEGER, 10).reverse();
                if (!stored.length) return void this.verified.set(ticker, this.now());
                const r = await this.page(ticker, base, { start: stored[0]![0], end: stored.at(-1)![0], limit: 100, sort: 'asc' }, false);
                const fresh = new Map(r.bars.map((b) => [b[0], b]));
                const moved = (a: number, b: number): boolean => Math.abs(a - b) > SPLIT_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));
                const changed = stored.some((s) => {
                    const u = fresh.get(s[0]);
                    return !!u && (moved(s[1], u[1]) || moved(s[4], u[4]));
                });
                this.verified.set(ticker, this.now());
                if (changed) this.invalidate(db, ticker, sym);
            })().finally(() => this.verifying.delete(ticker));
            this.verifying.set(ticker, job);
        }
        // A failed check (upstream down) does not block serving what is stored.
        return job.catch((err: unknown) => {
            if (err instanceof DbError) throw err;
        });
    }

    private invalidate(db: HistoryDb, ticker: string, sym: number): void {
        this.generation.set(ticker, this.gen(ticker) + 1);
        db.clearSymbol(sym);
        warn(`split-${ticker}`, `ALPACA:${ticker} prices changed upstream (split or adjustment); its cached history was dropped and is downloaded again`);
        this.opts.onInvalidate?.(ticker);
    }

    // ── Background backfill ──

    /** Queue `ticker` for the background worker (no-op if queued, running or done). */
    ensureBackfill(ticker: string): void {
        if (!this.opts.backfill || this.running === ticker || this.queue.includes(ticker)) return;
        if (this.now() - (this.failedAt.get(ticker) ?? -Infinity) < 2 * MIN) return;
        this.queue.push(ticker);
        this.worker ??= this.work().finally(() => {
            this.worker = null;
        });
    }

    /** Resume unfinished backfills (after a restart). */
    resume(): void {
        try {
            const db = this.opts.db();
            if (db) for (const t of db.unfinished('alpaca')) this.ensureBackfill(t);
            if (db && this.opts.prehistory?.configured) for (const t of db.prehistoryPending('alpaca')) this.ensureBackfill(t);
        } catch (err) {
            warn('resume', `could not resume backfills (${reason(err)})`);
        }
    }

    backfilling(ticker: string): boolean {
        return this.running === ticker || this.queue.includes(ticker);
    }

    /** Resolves when the worker has nothing left to do (tests). */
    async idle(): Promise<void> {
        while (this.worker) await this.worker;
    }

    private async work(): Promise<void> {
        for (let ticker = this.queue.shift(); ticker !== undefined; ticker = this.queue.shift()) {
            this.running = ticker;
            const began = Date.now();
            try {
                const did = await this.backfill(ticker);
                if (did) console.info(`[history] ALPACA:${ticker} backfill finished in ${Math.round((Date.now() - began) / 1000)} s`);
            } catch (err) {
                this.failedAt.set(ticker, this.now());
                warn(`backfill-${ticker}`, `ALPACA:${ticker} backfill paused (${reason(err)}); it resumes on the next request`);
            } finally {
                this.running = null;
            }
        }
    }

    /** Fills one ticker back to the earliest upstream bar; returns whether anything was fetched. */
    private async backfill(ticker: string): Promise<boolean> {
        const gen = this.gen(ticker);
        let did = false;
        for (const base of ['1Day', '1Min'] as const) {
            let forwarded = false;
            for (;;) {
                if (this.gen(ticker) !== gen) return did;
                const db = this.opts.db();
                if (!db) return did;
                const sym = db.symbolId('alpaca', ticker, true)!;
                const cov = db.coverage(sym, base);
                const now = this.now();
                const cutoff = closedBefore(base, now);
                try {
                    if (!cov) {
                        // Nothing stored yet: the newest page of closed bars.
                        const r = await this.page(ticker, base, { start: HISTORY_EARLY, end: cutoff - 1, limit: PAGE, sort: 'desc' }, true);
                        const bars = byTime(r.bars);
                        if (this.gen(ticker) !== gen) return did;
                        const more = !!r.next && bars.length > 0;
                        db.extend(sym, base, bars, { lo: more ? bars[0]![0] : HISTORY_EARLY, hi: cutoff, complete: !more, refreshedAt: now });
                        forwarded = true;
                    } else if (!forwarded && cov.hi < cutoff) {
                        forwarded = true;
                        await this.forward(db, ticker, sym, base, cov.hi, now, true, Infinity);
                    } else if (!cov.complete) {
                        const r = await this.page(ticker, base, { start: HISTORY_EARLY, end: cov.lo - 1, limit: PAGE, sort: 'desc' }, true);
                        const bars = byTime(r.bars).filter((b) => b[0] < cov.lo);
                        if (this.gen(ticker) !== gen) return did;
                        const lo = r.next && bars.length ? bars[0]![0] : HISTORY_EARLY;
                        db.extend(sym, base, bars, { lo: Math.min(lo, cov.lo), hi: cov.lo, complete: !r.next || !bars.length, refreshedAt: now });
                    } else break;
                    did = true;
                } catch (err) {
                    if (!(err instanceof Busy)) throw err;
                    await sleep(this.opts.busyWait);
                    continue;
                }
                await sleep(this.opts.pause);
            }
            // The daily history is complete: the pre-history source may extend it backwards.
            if (base === '1Day') await this.prehistory(ticker, gen);
        }
        return did;
    }

    private async prehistory(ticker: string, gen: number): Promise<void> {
        const pre = this.opts.prehistory;
        const db = this.opts.db();
        if (!pre?.configured || !db || this.gen(ticker) !== gen) return;
        const sym = db.symbolId('alpaca', ticker, true)!;
        const retryAt = await pre.fill(db, ticker, sym, () => this.gen(ticker) === gen);
        if (retryAt === null || this.retries.has(ticker)) return;
        // Deferred (a limit or a failure): queue the symbol again when it is due.
        const delay = Math.min(Math.max(retryAt - this.now(), 1000), 2 ** 31 - 1);
        const timer = setTimeout(() => {
            this.retries.delete(ticker);
            // Still backfilling (its pre-history step already passed): go through it once more.
            if (this.running === ticker && !this.queue.includes(ticker)) this.queue.push(ticker);
            else this.ensureBackfill(ticker);
        }, delay);
        timer.unref?.();
        this.retries.set(ticker, timer);
    }

    /** What the status route reports for one ticker. */
    status(ticker: string): StatusBody {
        const db = this.opts.db();
        const body = statusOf(db, [['alpaca', ticker]], `ALPACA:${ticker}`, this.backfilling(ticker));
        const configured = !!this.opts.prehistory?.configured;
        const tiingo: PrehistoryStatus = { configured, earliest: null, bars: 0, state: configured ? 'pending' : 'unavailable', overlap: null, reason: null };
        try {
            const sym = db?.symbolId('alpaca', ticker, false) ?? null;
            const row = db && sym !== null ? db.prehistoryState(sym) : null;
            if (row) Object.assign(tiingo, { earliest: row.earliest, bars: row.bars, state: row.state, overlap: row.overlap, reason: row.reason });
        } catch {
            /* the bars part already reports the database as unavailable */
        }
        return { ...body, tiingo };
    }
}

// ── BYMA ────────────────────────────────────────────────────────────────────────────────

export class BymaCache {
    private readonly db: () => HistoryDb | null;
    private readonly now: () => number;

    constructor(opts: { db: () => HistoryDb | null; now?: () => number }) {
        this.db = opts.db;
        this.now = opts.now ?? Date.now;
    }

    /** Stored bars, oldest first, and when they were last refreshed; null when none. */
    load(kind: string, ticker: string): { bars: Bar[]; refreshedAt: number } | null {
        try {
            const db = this.db();
            const sym = db?.symbolId(`byma-${kind}`, ticker, false) ?? null;
            if (!db || sym === null) return null;
            const cov = db.coverage(sym, '1Day');
            const bars = db.allRows(sym, '1Day');
            return cov && bars.length ? { bars, refreshedAt: cov.refreshedAt } : null;
        } catch (err) {
            warn('byma-load', `cache unavailable for BYMA:${ticker} (${reason(err)})`);
            return null;
        }
    }

    /**
     * Stores the closed days of a full upstream history: only the days after the newest stored
     * one, unless a stored day changed (then the symbol is replaced). Today's bar is never stored.
     */
    save(kind: string, ticker: string, bars: readonly Bar[]): { added: number; replaced: boolean } {
        try {
            const db = this.db();
            if (!db) return { added: 0, replaced: false };
            const now = this.now();
            const cutoff = baToday(now);
            const closed = bars.filter((b) => b[0] < cutoff);
            if (!closed.length) return { added: 0, replaced: false };
            const sym = db.symbolId(`byma-${kind}`, ticker, true, 'none')!;
            const stored = db.allRows(sym, '1Day');
            const fresh = new Map(closed.map((b) => [b[0], b]));
            const differs = (a: number, b: number): boolean => Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
            const replaced = stored.some((s) => {
                const u = fresh.get(s[0]);
                return !!u && s.some((v, i) => i > 0 && differs(v, u[i]!));
            });
            if (replaced) db.clearSymbol(sym);
            const latest = replaced || !stored.length ? -Infinity : stored.at(-1)![0];
            const added = closed.filter((b) => b[0] > latest);
            db.extend(sym, '1Day', added, { lo: closed[0]![0], hi: cutoff, complete: true, refreshedAt: now });
            return { added: added.length, replaced };
        } catch (err) {
            warn('byma-save', `could not cache BYMA:${ticker} (${reason(err)})`);
            return { added: 0, replaced: false };
        }
    }
}

// ── Status route: GET /api/history/status?symbol=ALPACA:AAPL ────────────────────────────

export interface StatusBody {
    symbol: string;
    /** Whether the cache database is usable. */
    enabled: boolean;
    earliest: number | null;
    latest: number | null;
    complete: boolean;
    bars1m: number;
    bars1d: number;
    backfilling: boolean;
    upstream: { interactive: number; background: number };
    /** ALPACA: only: the Tiingo daily pre-history (server/tiingo.ts). */
    tiingo?: PrehistoryStatus;
}

function statusOf(db: HistoryDb | null, keys: Array<[string, string]>, symbol: string, backfilling: boolean): StatusBody {
    const body: StatusBody = { symbol, enabled: !!db, earliest: null, latest: null, complete: false, bars1m: 0, bars1d: 0, backfilling, upstream: upstreamCount(symbol) };
    if (!db) return body;
    try {
        for (const [source, ticker] of keys) {
            const sym = db.symbolId(source, ticker, false);
            if (sym === null) continue;
            const bases: Base[] = source === 'alpaca' ? ['1Min', '1Day'] : ['1Day'];
            let complete = true;
            for (const base of bases) {
                const s = db.stats(sym, base);
                if (base === '1Min') body.bars1m += s.count;
                else body.bars1d += s.count;
                if (s.earliest !== null) body.earliest = Math.min(body.earliest ?? Infinity, s.earliest);
                if (s.latest !== null) body.latest = Math.max(body.latest ?? -Infinity, s.latest);
                complete &&= !!db.coverage(sym, base)?.complete;
            }
            body.complete ||= complete;
        }
    } catch {
        body.enabled = false;
    }
    return body;
}

let alpacaCache: AlpacaCache | null = null;

/** The ALPACA cache of this server (set by server/alpaca.ts), for the status route. */
export function registerAlpacaCache(cache: AlpacaCache): void {
    alpacaCache = cache;
}

function handler(req: IncomingMessage, res: ServerResponse): void {
    const send = (status: number, body: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'Método no permitido' });
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/status') return send(404, { error: 'Ruta desconocida' });
    const m = /^(ALPACA|BYMA):(.+)$/.exec(url.searchParams.get('symbol') ?? '');
    const ticker = m ? (m[1] === 'ALPACA' ? validAlpacaTicker(m[2]!) : validBymaTicker(m[2]!)) : null;
    if (!m || !ticker || (m[1] === 'BYMA' && ticker !== m[2])) return send(400, { error: 'Símbolo no válido (ALPACA:<TICKER> o BYMA:<TICKER>)' });
    if (m[1] === 'ALPACA') {
        // Without an Alpaca key nothing is backfilled, so Tiingo is never asked either.
        const unused: PrehistoryStatus = { configured: false, earliest: null, bars: 0, state: 'unavailable', overlap: null, reason: null };
        return send(200, alpacaCache ? alpacaCache.status(ticker) : { ...statusOf(historyDb(), [['alpaca', ticker]], `ALPACA:${ticker}`, false), tiingo: unused });
    }
    send(
        200,
        statusOf(
            historyDb(),
            [
                ['byma-stocks', ticker],
                ['byma-cedears', ticker],
            ],
            `BYMA:${ticker}`,
            false,
        ),
    );
}

/** Places the cache under the project root and serves /api/history/status (dev and preview). */
export function historyData(): Plugin {
    return {
        name: 'oc-history-cache',
        configResolved(config) {
            setHistoryFile(join(config.root, '.cache', 'history.sqlite'));
        },
        configureServer(server) {
            server.middlewares.use('/api/history', handler);
        },
        configurePreviewServer(server) {
            server.middlewares.use('/api/history', handler);
        },
    };
}
