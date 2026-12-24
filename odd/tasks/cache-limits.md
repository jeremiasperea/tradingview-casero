# cache-limits

Guard the Tiingo free-tier counters across two server processes and reduce memory for large aggregated windows.
Branch: fix/cache-limits. Follow-up of history-cache.md (open advisories).

## Specs

- S1: "proteger los contadores de Tiingo si corrés dev y preview a la vez". Two server processes sharing `.cache/history.sqlite` never exceed the hourly, daily or monthly limits together and never request the same ticker at the same time.
- S2: "bajar el uso de memoria con temporalidades grandes". Aggregated windows are built without holding every base bar in memory; the served bars stay identical.
- S3: Found while testing S1: a database locked by another process when opening must not be deleted.

## Tasks

- T1 [S1, S3] inline: atomic check, count and claim (`HistoryDb.exclusive`); a locked file is kept
- T2 [S2] inline: aggregate bucket by bucket in `fromDb`

## Log

- L1: "3. Opcionales: bajar el uso de memoria con temporalidades grandes, proteger los contadores de Tiingo si corrés dev y preview a la vez, y reportar el defecto de la revisión externa."
- L2: User selected all four offered items: Tiingo counters, memory, defect report draft, full e2e suite.
- L3: T1 RED observed for the three new tests (same ticker asked twice, uncommitted count ignored, locked file deleted), then GREEN. T2 is a characterization test (passes before and after); no deterministic RED for memory.
- L4: T2 measured with a synthetic DB (630,000 1m bars to 4h, 2,626 buckets), peak RSS: 208-210 MB before, 164 MB after, small-window baseline 97-98 MB; same output hash.
- L5: Not changed: the in-memory response cache in server/alpaca.ts still holds up to 300 answers regardless of their size.
- L6: The review failure came from pi-claude-bridge (third party, text matches 0.9.3), not from Gentle AI; the installed 0.13.4 no longer has the failing check, so there is nothing to report to Gentle AI.
