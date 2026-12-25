# cache-limits

Guard the Tiingo free-tier counters across two server processes and reduce memory for large aggregated windows.
Branch: fix/cache-limits. Follow-up of history-cache.md (open advisories).

## Specs

- S1: "proteger los contadores de Tiingo si corrés dev y preview a la vez". Two server processes sharing `.cache/history.sqlite` never exceed the hourly, daily or monthly limits together and never request the same ticker at the same time.
- S2: "bajar el uso de memoria con temporalidades grandes". Aggregated windows are built without holding every base bar in memory; the served bars stay identical.
- S3: Found while testing S1: a database locked by another process when opening must not be deleted.

## Tasks

- T1 [S1, S3] inline: atomic check, count and claim (`HistoryDb.exclusive`); a locked file is kept — commit: 33312a4
- T2 [S2] inline: aggregate bucket by bucket in `fromDb` — commit: ce81a10
- T3 [S1, S3] inline: findings of the verifier and the review: claim survives a split invalidation, retry not lost while backfilling, shorter wait when opening a locked file — commit: 3ad5e40, plus the follow-up that keeps the result when a claim cannot be released
- T4 [R1 in L9] inline: a `mismatch` is asked again after 24 h instead of being final (branch fix/tiingo-mismatch-retry)
- T5 [S2, L5] inline: bound the in-memory answer cache by total bars (`server/answer-cache.ts`)
- T6 [L10, R2 in L9] inline: Tiingo refusals are handled before the changed-bars check, which now runs after parsing

## Log

- L1: "3. Opcionales: bajar el uso de memoria con temporalidades grandes, proteger los contadores de Tiingo si corrés dev y preview a la vez, y reportar el defecto de la revisión externa."
- L2: User selected all four offered items: Tiingo counters, memory, defect report draft, full e2e suite.
- L3: T1 RED observed for the three new tests (same ticker asked twice, uncommitted count ignored, locked file deleted), then GREEN. T2 is a characterization test (passes before and after); no deterministic RED for memory.
- L4: T2 measured with a synthetic DB (630,000 1m bars to 4h, 2,626 buckets), peak RSS: 208-210 MB before, 164 MB after, small-window baseline 97-98 MB; same output hash.
- L5: Not changed: the in-memory response cache in server/alpaca.ts still holds up to 300 answers regardless of their size.
- L6: The review failure came from pi-claude-bridge (third party, text matches 0.9.3), not from Gentle AI; the installed 0.13.4 no longer has the failing check, so there is nothing to report to Gentle AI.
- L7: Full e2e suite on main (876c264) with PW_CHANNEL=chromium: 63/63 (Google Chrome is not installed here, so the default channel cannot launch).
- L8: Verifier on 33312a4 and ce81a10: limits hold with 4-6 real processes, S2 and S3 met; found that a split mid-request freed the claim and that a retry falling due during a backfill was lost. Native review approved the range (review-d9112a51665c74ea) with two advisories: untested rollback, and a 5 s blocking wait on open. All addressed in T3; the tests were RED first, except the rollback test and the multi-process limit test, which already passed.
- L9: Second verification (3ad5e40): S1-S3 met, no blockers. Fixed: a failed claim release hid the result. Open, all rare: R1 (medium, already in 876c264) after a split, a Tiingo answer that does not include it yet leaves a permanent `mismatch`; R2 the changed-bars check runs before parsing; R4 a retry is lost if it falls due within 2 minutes of a failed backfill; R5 the first open of an older database needs the write lock once.
- L10: User on the split retry (R1): "hacelo ahora". RED then GREEN for both tests. Rows stored as `mismatch` by older versions (no retry date) are asked again the next time the ticker is viewed. Still open from the second review: a Tiingo 429/401/403 that coincides with dropped daily bars retries after 1 minute instead of 1 hour.
- L11: "vamos con las dos mejoras" (cache limited by size; wait an hour after a Tiingo refusal during a split). Branch fix/response-cache-and-refusals. RED then GREEN, unit 37/37. Cache full of the largest answers (10,000 bars each), synthetic heap measurement: 301 MB with 300 answers, 33 MB at the new limit of 300,000 bars. 300 answers of the default size (1,000 bars) still fit.
