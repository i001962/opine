# Probility step 1: implied distribution from the Derive options book

Design: [docs/DESIGN.md](../docs/DESIGN.md).

## Plan refinement

- **Objective:** A new local repo, Probility, whose landing page lets a user pick an asset and an expiry and shows the probability distribution of the price on that date as implied by Derive's options book, in Metalog's chart; success is a live chart for ETH, BTC, SOL and HYPE with the at-or-above question answering correctly, and Metalog's repos untouched. Step 2 (user shape to orders) is out of scope and gets its own design.
- **System fit:** Outcome (see the implied distribution) → capability (`src/domain/implied.ts`) → evidence (Derive public tickers via `src/lib/derive.ts`, strike quote coverage shown on the page) → display (`DistributionChart`); there is no prepared action, authority or execution link in step 1 because nothing is signed or sent, and no existing consumer is affected because the repo is new.
- **Reuse and simplicity:** Metalog's `distribution.ts` is copied verbatim and `PositionChart` is cut down rather than rewritten; no wallet, SDK, wagmi, react-query, API routes or deploy files; pickers are native selects, the server reads once and the browser socket keeps it current; the copy is recorded in the design with the shared-package path if the experiment graduates.
- **Evidence and unknowns:** Verified live on 2026-12-04: `api.derive.xyz/v3` public endpoints answer without auth, send no CORS allow-origin, and return bid, ask and vols per strike (fixture saved from ETH 25 Dec); unverified: quote quality on SOL and HYPE wings, and Next 16 fetch caching for POST, which is why the cache is a small in-memory map.
- **Verification:** `npm run check` (lint, typecheck, vitest, build); vitest covers flat-vol shares against the lognormal closed form, the live fixture (shares sum to 1, non-decreasing cumulative chance, quoted-strike count) and Derive response parsing; the running page is loaded in a browser for each asset and a failed read is shown as an error; Codex reviews the plan and the result.
- **Resource budget:** One session, one new repo, about ten source files; live Derive reads are bounded to one instruments call per asset and one tickers call per expiry viewed; replan if the fitted curve misrepresents the bars or Derive's data is too sparse to show honestly.

## Plan

- [x] Recon: Metalog chart and math, noop-c Derive patterns, live Derive probe
- [x] Design written
- [x] Codex review of the plan and design (verdict "fix first"; findings folded in, see Review)
- [x] Scaffold: package.json, Next config, styles, layout
- [x] `src/domain/implied.ts` with tests
- [x] `src/lib/derive.ts` and `src/lib/derive-wire.ts` with parsing tests
- [x] `DistributionChart` adapted from Metalog's `PositionChart`
- [x] Landing page: asset and date selects in the headline, chart, facts line
- [x] jango, mid-build: continuous tails instead of overflow columns
- [x] jango, mid-build: live spot and distribution over Derive's socket
- [x] jango, mid-build: asset and date as dropdowns in the headline
- [x] jango, mid-build: every Derive option asset
- [x] `npm run check` green
- [x] Browser check on every asset, desktop and phone width
- [ ] Codex review of the result, fixes applied

## Review

(pending the Codex result review)
