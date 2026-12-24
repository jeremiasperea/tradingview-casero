# history-cache

Local SQLite cache of the price history of every stock the user views, served by the dev server.
Branch: feat/history-cache. Design notes: Engram odd/stock-data/tasks (merge entry) and the Log below.

## Specs

- S1: "cuan costoso seria tener una base de datos en local con toda la info historica de las acciones en las distintas temporalidades de las acciones que vaya viendo". Every `ALPACA:` and `BYMA:` symbol the user opens is stored in a local SQLite database on the server side (built-in `node:sqlite`, no new dependency), in a git-ignored file. Only symbols the user views are stored (lazy), not a bulk download of the market.
- S2: "de un minuto tambien, y quiero tada la info que se tenga de esa accion no limitarnos a un corte en 2016". For `ALPACA:` store 1-minute bars (including pre-market and after-hours) and daily bars, backfilled to the earliest date the source has; no app-imposed start date (the current `HISTORY_START` 2016 constant must not limit the cache beyond what Alpaca itself returns). Other intraday/weekly/monthly timeframes are aggregated from the stored 1m/1D bars instead of being stored separately. For `BYMA:` store the full daily history data912 provides.
- S3: Incremental updates: after the first backfill, only bars newer than the last stored one are requested. The forming (not yet closed) bar is never stored. Backfill runs in the background without blocking the chart (the chart shows what is available and fills in), and respects Alpaca's 200 req/min limit (the server budget is 150/min).
- S4: Splits and other corporate actions must not mix pre- and post-adjustment prices in the cache. Charts keep showing the same adjustment they show today (Alpaca `adjustment=split`).
- S5: The cache is rebuildable: deleting the database file loses nothing that cannot be downloaded again. The database location is documented in the README, with its expected size (about 60-80 MB per stock with 1m since 2016, about 120 KB per stock daily-only).
- S6: Pre-2016 US daily history: research a free source; integrate it only if one is found that is free, allowed for personal use, and reliable. Otherwise document that US history starts where Alpaca's does.

## Tasks

- T1 [S1-S5] worker — SQLite cache for ALPACA (1m + 1D, backfill, incremental, aggregation, splits) and BYMA daily — commits: a8dabd6, 44f40f4; unit 7/7, full suite 62/62
- T2 [S6] explore — research free pre-2016 US daily source — commit: none (research)
- T3 [S6] worker — integrate Tiingo daily history before Alpaca's first bar (key TIINGO_API_KEY in .env, server-only; split-only adjustment to match Alpaca; stitch + overlap check) — commit: e6a7ccf; unit 17/17, full suite 62/63 (test 28 flaky, passes alone)

## Log

- L1: "algo que estaba pensando, cuan costoso seria tener una base de datos en local con toda la info historica de las acciones en las distintas temporalidades de las acciones que vaya viendo, tipo cookis"
- L2: Parent's answer: server-side SQLite, store 1m + 1D and aggregate, lazy, incremental, never store the forming bar, handle splits, personal use only. User: "me parece bien la recomendacion".
- L3: "de un minuto tambien, y quiero tada la info que se tenga de esa accion no limitarnos a un corte en 2016"
- L4: Alpaca Basic history starts in 2016 (server/alpaca.ts:39-40 `HISTORY_START`); bars are requested with `adjustment: 'split'` (server/alpaca.ts:193). node:sqlite works on the installed Node (v22, experimental warning).
- L5: T2 research: only free pre-2016 US daily source is Tiingo Starter (free account + token; daily since ~1962 for active tickers, delisted only since ~2014; raw + adjusted with splitFactor/divCash; 500 unique symbols/month, 50 req/hour, 1,000/day; "Internal / personal use only... Do not display or share"). Stooq now needs an API key (direct fetch denied). EODHD/FMP/marketstack/Alpha Vantage free tiers too shallow. Tiingo facts from tiingo.com/llms-full.txt, not a live call.
- L6: User chose "Sí, sumamos Tiingo" for pre-2016 US daily history.
- L7: T1 real backfill: Alpaca IEX returns AAPL daily and 1m only from 2020-07-27 (not 2016): 627,283 1m + 1,611 daily bars in 122 s, ~41 MB. So without Tiingo, US daily history starts mid-2020 on IEX. BYMA:GGAL 6,348 daily bars since 2001. No unit-level RED was observed for server/history.ts (written before its unit tests); e2e RED observed.
- L8: Tiingo overlap (median close diff vs Alpaca): AAPL 0.045%, KO 0.026%, SPY 0.014%, BRK.B 0.028%. Request has no endDate (needs split factors after the seam; AAPL 4:1 on 2020-08-31).
- L9: Verifier found S4 gap (split within 12 h of last check mixed prices); fixed d8d9b1e with RED->GREEN unit test; unit 18/18, stocks spec 16/16. Native review blocked by claude-bridge transport failure (not retried).
