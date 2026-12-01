# Limitations and honest boundaries

This plugin deliberately does **less** than other "orchestrator" plugins. It routes models inside one session; it does not manage sub-sessions, tasks, worktrees, or a ledger. Understand the following boundaries before relying on it.

## Planning-phase read-only is a soft guard

- It is a **prompt constraint plus `tools.guard` interception** of mutating tool names and a lexical scan of shell commands (redirection, `tee`/`rm`/`sed -i`/`curl -X POST`/`git commit`, inline Python/Node file writes, etc.).
- It is **not** a sandbox permission lock. `blockShellInPlan` is off by default; with it off, read-only shell commands are allowed. Lexical scanning can miss unusual write commands, shell variable indirection, or command substitution.
- Do not treat this as a security boundary for untrusted content. The Planner phase is about *focus and cost*, not isolation.

## Cost quantification is partly estimated

- Actual token usage is measured from DSH step events; the counterfactual Planner-only baseline is **estimated** (same token/output volume, steady-state cache ratio applied to switch steps, 98% cap / 90% fallback).
- Unpriced models count as **$0**; a warning is shown but savings can still be misleading. Set custom rates for any non-standard model.
- The break-even badge uses fixed illustrative parameters (95% hit, 5% uncached, 600 output at 100K context, 0.6/0.4 ratio weights). It is not a forecast of your workload.
- Pricing table entries are a convenience snapshot without a guaranteed refresh date.
- See [DETAIL.md](DETAIL.md#cost-model-and-assumptions-read-before-trusting-the-numbers) for the full model.

## Cold restart and persistence

- Global/session settings and history are JSON files with atomic writes and caps (200 sessions / 50 history entries). Corrupt files fall back to clean defaults.
- Runtime-only counters (checkpoint schedule, consecutive tool errors, pending review) are **not** persisted. On startup a persisted `executing` phase is reset to `planning` with an audit entry — interrupted work is **not** resumed automatically.
- Telemetry saving is debounced (~250ms) and flushed on shutdown. A hard crash can lose the last few steps of telemetry.

## Model routing

- `validateRouteAvailable` checks provider registration and, when a catalog is available, the model's supported thinking efforts. Custom model IDs not present in the catalog are accepted (vendors can advertise dynamic models).
- Switching provider/model mid-session preserves conversation history but cold-start cache misses on the first switch step are expected and measured as `switchUncachedTokens`.
- If the runtime advertises only one model, no "suggested pair" is offered (a Planner equal to the Executor would be a no-op).

## UI

- The control panel and composer pill are Web-client slots. The desktop profile loads them through the same module loader; layout is inherited from host theme tokens.
- Auto-refresh runs every 15s while the tab is visible; numeric inputs are debounced. A 15s RPC timeout is applied to panel calls.
- Telemetry failures are surfaced as a banner instead of silently leaving the waterfall empty (fixed in v0.3.1).

## Compatibility

- Requires DSH `>=0.2.2-rc.2 <0.3.0-0` and Node.js `>=22` (declared in `engines`). Hosts outside that range are refused by DSH at install/startup.
- The plugin uses `@deepseek-ai/cordis` `~4.1.0` and `@deepseek-ai/dsh-typert-protocol` range `>=0.2.2-rc.2 <0.3.0-0`; an upstream breaking change to the typert remote protocol surface would require a plugin update.
