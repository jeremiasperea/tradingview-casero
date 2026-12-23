# stock-data

Adds free stock data: US via Alpaca Basic, Argentina (BYMA) via data912. Branch: feat/stock-data.
Research: Engram tradingview_casero/stock-data-research. Also closes audit M1 (CSP) from security-hardening.

## Specs

- S1: User constraint: "quiero algo gratuito". Only free sources: Alpaca Basic (free account, key) for US and data912 (no auth) for Argentina. No scraping of TradingView.
- S2: Argentina source `BYMA:<ticker>` (e.g. `BYMA:GGAL`, CEDEARs like `BYMA:AAPL`) backed by data912 through a server-side proxy in the Vite plugin (same pattern as server/macro.ts): live prices from `/live/arg_stocks` and `/live/arg_cedears` (snapshots ~20 s, not realtime; respect 120 req/min and cache), daily OHLCV from `/historical/stocks/{t}` and `/historical/cedears/{t}`. Intraday timeframes are not offered for BYMA (superseded by S8: the chart falls back to 1D). An unknown ticker (data912 returns 200 with `{"Error":...}`) must surface as a clear "not available" message, not a crash.
- S3: US source `ALPACA:<ticker>` (e.g. `ALPACA:AAPL`) backed by Alpaca Market Data Basic: historical bars (1m to 1d) via REST and live prices via Alpaca's realtime WebSocket (IEX feed, max 30 symbols), both through the server. The key and secret live only in a git-ignored `.env` read by the server; they never reach the browser. Without a key, `ALPACA:` symbols show a clear message explaining how to configure it; the rest of the app works.
- S4: CSP (audit M1): strict Content-Security-Policy for the app: `script-src 'self'`, `connect-src` limited to `'self'` and the data sources in use, `frame-src 'self'`, `object-src 'none'`. Existing features (Pine sandbox, Monaco, crypto feeds, macro) keep working.
- S5: Watchlists «Acciones EE.UU.» and «Argentina» added to the defaults, and also added for existing users who do not have them yet (without touching their own lists).
- S6: Docs: README explains the new sources, their limits (IEX partial volume; data912 ~20 s snapshots, no intraday history, community-run, no SLA) and how to set up `.env` for Alpaca.
- S7: "si quiero que incluya pre y after market". `ALPACA:` candles include US pre-market (04:00-09:30 America/New_York) and after-hours (16:00-20:00) trades from the IEX feed, not only the regular session; the regular session stays visually distinguishable if Vela supports it.
- S8: Opening a `BYMA:` symbol while the chart is on an intraday timeframe (1m to 4h) showed an empty chart (one flat bar; data912 has daily history only). Chosen behaviour: "Pasar solo a diario" — the chart switches to 1D automatically and shows a notice explaining why.

## Tasks

- T1 [S1, S2] worker — data912 proxy + BYMA source + intraday candles from polls — commits: 1ffe499 (server), c2fa8b1 (client+tests 40-42); e2e 45/45. Slice boundary: 783 lines, past ~400
- T2 [S1, S3] worker — Alpaca proxy (.env key) + ALPACA source REST bars + live WS relay (Risk: item 2, credentials) — commit: e4bc237; full suite 56/56 (US market closed: live path via snapshot)
- T3 [S4] worker — CSP (Risk: item 2) — commit: c02e09d; combined suite 50/50
- T4 [S5, S6] inline — watchlists + README + BYMA labels in src/app/status.ts PROVIDER map and src/watchlist/panel.ts venue/footer/suggestions; add *.swp to .gitignore — commit: 6af4568; combined suite 50/50

- T5 [S7] worker — Alpaca extended hours in candles — commit: see git log (feat(alpaca): include pre-market); stocks spec 14/14

- T6 [S8] worker — BYMA auto-switch to daily with notice — commit: see git log (fix(byma)); tests 40-42b 4/4

## Log

- L1: "esto es un proyecto publico que crear para tener un tradingview local propio, quiero hacer un fork para mi, revisar cosas de seguridad y seguir los estandares de calidad que siempre segimos, ademas por lo que conto quien lo creo usa binance para el tema de cripto, a mi me interesan acciones asi necesitamos extraerlas de algun lugar o hacer webscriping a traidingview"
- L2: Markets: US and Argentina ("Ambos"). Standards: "ODD completo".
- L3: "quiero algo gratuito y estas opciones hasta donde se se pagan" → plan Alpaca Basic + data912 approved ("Sí, arrancá").
- L4: User .env verified with their own script: both ALPACA vars present, Alpaca HTTP 200 (paper key, IEX).
- L5: Open: rerun Alpaca tests (a),(b) during US market hours to observe live IEX trades and confirm feed=iex avoids the 15-min SIP restriction.
- L6: "si quiero que incluya pre y after market, pero mi pregunta iba para poder acceder a acciones de la bolsa de NY". NYSE tickers already work via ALPACA: (checked JPM, KO, XOM, BRK.B, DIS daily bars, 2026-12-23).
- L7: "pongo la seccion de acciones y no muestra nada". Reproduced 2026-12-23: watchlists show prices; BYMA:GGAL chart at 4h shows a single flat bar. User chose "Pasar solo a diario (recomendado)".
