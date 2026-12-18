# security-hardening

Fork baseline and security fixes from the read-only audit (Engram: tradingview_casero/security-audit).
Branch: feat/security-hardening. CSP (audit M1) is deferred to the stock-data feature, since connect-src depends on the new sources.

## Specs

- S1: Baseline. `npm ci`, `npm run typecheck` and `npm run test:e2e` results are recorded before any change.
- S2: D1. `npm audit` reports "dompurify <=3.4.18 Severity: high ... SAFE_FOR_TEMPLATES bypass" via monaco-editor. Fix without downgrading monaco-editor (do not use `npm audit fix --force`, which "Will install monaco-editor@0.53.0, which is a breaking change").
- S3: M2. "An imported backup is written to storage almost unchecked" (src/app/backup.ts:52-76). Validate each store with its sanitize-style function and only accept known keys.
- S4: L1. "The sandbox has no memory or message limit" (src/pine/sandbox.ts:94-99, :135). Cap messages per second and message size; kill the worker when exceeded.
- S5: L2. "Upstream download size is not limited (server/macro.ts)". Stop reading the stream past about 20 MB.
- S6: L3. INICIAR.bat uses `npm install`; use `npm ci`.
- S7: L4. vite.config.ts:35 evaluates package code with `runInNewContext`; parse the string literal instead of executing it.
- S8: L5. src/app/ui.ts:14 unused innerHTML `html` branch in `h()`; remove it.
- S9: Verify after install: whether Vela renders toast/drawing/label text as HTML, and Vite 8 allowedHosts / DNS-rebinding behaviour.

## Tasks

- T1 [S1] inline — baseline install, typecheck, e2e — commit: none (no source change); result: typecheck OK, e2e 38/39, test 28 flaky on live data (passes alone)
- T2 [S2] inline — dompurify override — commit: ffca018
- T3 [S3] inline — backup import validation (Risk: item 1, stored data) — commit: c8825e8
- T4 [S4] inline — sandbox message limits (Risk: item 2, sandbox) — commit: bb4460e; message size not capped (legit models are multi-MB), worker memory cannot be capped from the browser
- T5 [S5, S6, S7, S8] inline — low-severity hardening — commit: 287e40e; S5 cap path checked by review only (no unit-test runner), S7 verified by identical base/new builds
- T6 [S9] inline — verify unverified audit items — commit: this one (test 25c); Vite allowedHosts returns 403 for foreign Host (DNS rebinding blocked); script title/label/plot text renders as text (25c)

## Log

- L1: "esto es un proyecto publico que crear para tener un tradingview local propio, quiero hacer un fork para mi, revisar cosas de seguridad y seguir los estandares de calidad que siempre segimos, ademas por lo que conto quien lo creo usa binance para el tema de cripto, a mi me interesan acciones asi necesitamos extraerlas de algun lugar o hacer webscriping a traidingview"
- L2: Markets: US and Argentina ("Ambos"). Standards: "ODD completo".
- L3: Fork remote: git@github.com:jeremiasperea/tradingview-casero.git (origin); upstream kept as `upstream`.
- L4: Baseline e2e 38/39; test 28 failed once on live data and passed alone (flaky, upstream). After T2-T6: e2e 41/41 (+25c), npm audit 0 vulnerabilities.
- L5: Open follow-ups: CSP (audit M1) moves to the stock-data feature; macro 20 MB cap path has no automated test (no unit runner).
- L6: Independent verifier: S2-S8 pass (S9 confirmed by inline runs of 25c and the 403 Host check). Native review lineage review-0b819f112e577fc3 blocked twice by pi-host-relay-transport-failure (claude-bridge prompt-capture mismatch, 0 tokens); the single user-approved retry is used.
