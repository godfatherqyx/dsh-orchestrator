# Changelog

All notable changes to DSH-Orchestrator are documented here. Versions follow semantic versioning.

## 0.3.1 — Engineering hardening

- **Fixed**: `getTelemetry(sessionId)` threw `ReferenceError` because `computeSteadyStateHitRate` was used but not imported; the UI silently swallowed the error, leaving Sessions telemetry blank.
- **Fixed**: `finalReview` config schema was `z.boolean()` while storage/UI used `'smart'|'always'|'off'`; the schema now accepts both canonical strings and legacy booleans.
- **Fixed**: `resetSessionOverrides` did not clear `compactBeforePlannerTokens` / `failoverConsecutiveErrors`; overrides are now derived from a single field table.
- **Fixed**: `validateRouteAvailable` now checks the model's supported thinking efforts when a catalog is available, and the "suggested pair" is suppressed when only one model exists.
- **Fixed**: cold restart resets a persisted `executing` phase to `planning` with an audit entry (runtime counters are not persisted).
- **Hardened**: stored pricing overrides reject `__proto__` / `constructor` / `prototype` keys and use a null-prototype map.
- **Hardened**: Planning shell guard also detects `ed`/`ex`, `awk -i inplace`, `ruby -i`, and `git config --global/--local/--system`.
- **Honesty**: unpriced models are surfaced in the Impact panel; `DETAIL.md` documents all counterfactual assumptions; `LIMITATIONS.md` added.
- **UI**: telemetry errors surfaced as a banner; monotonic sequence guards prevent stale responses overwriting newer state; numeric inputs debounced; auto-refresh 5s → 15s and skipped when the tab is hidden; RPC calls have a 15s timeout.
- **Manifest**: added `engines.dsh`/`engines.node`, relaxed the typert peer range, removed the ineffective `dsh.compatibility.dshReleases`, added `scripts.check` and CI workflow; locale metadata now uses the official `meta.*` shape with `meta.detail`.
- **Tests**: added real RPC/Route/config/cold-restart/static-import/unpriced-propagation tests; added `scripts/check-docs.mjs` doc-vs-code consistency guard.

## 0.3.0

- Fast-failover after N consecutive Executor tool errors, first-pass rate tracking, structured handoff (`targetFiles`/`verifyCommand`/`replanIf`), pair-economics guard.

## 0.2.3

- Fixed switch-token display and steady-state cacheWrite counterfactual; effort/role switch detection.

## 0.2.2

- Executor pre-return compaction before Planner; stronger batching nudges.

## 0.2.1

- Smart final review, switch-tax-adjusted savings, transparent cache metrics.

## 0.1.0

- Initial Planner ↔ Executor single-session orchestration with handoff tools and impact panel.
