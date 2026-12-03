# Limitations and honest boundaries

This plugin deliberately does **less** than other "orchestrator" plugins. It routes models inside one session; it does not manage sub-sessions, tasks, worktrees, or a ledger. Understand the following boundaries before relying on it.

## Planning & Final Review read-only is a soft guard

- It is a **prompt constraint plus `tools.guard` interception** of mutating tool names and a lexical scan of shell commands (redirection, `tee`/`rm`/`sed -i`/`curl -X POST`/`git commit`/`git pull`/`git stash`, `find -delete`/`-exec`, recursive unwrapping for `bash -c`/`sh -c`/`eval`/`xargs`, command substitution `$(...)`/backticks, inline Python/Node/Ruby/Perl writes & subprocesses, plus PowerShell cmdlets/aliases) during both `planning` and `reviewing`.
- It is **not** a sandbox permission lock. `blockShellInPlan` is off by default; with it off, read-only shell commands are allowed. Lexical scanning can still miss shell variable indirection (`$CMD`) and arbitrary external scripts or task runners (`npx`, `make`, `python3 script.py`).
- Do not treat this as a security boundary for untrusted content. The guard is about *focus and cost*, not isolation.

## Cost quantification is partly estimated

- Actual token usage and `byRoleModel` breakdown are measured from DSH step events; the counterfactual Planner-only baseline is **estimated** (same-trajectory token/output volume, steady-state cache ratio applied to switch steps, 98% cap / 90% fallback, evaluated against the session's current `planner` route) and does not account for step-count inflation or reduction across models. Direct-mode `single` steps are excluded from orchestrated savings.
- **No tool-exit silent logic catch without tests**: `smart` final review catches missed/failed `verifyCommand` and `>= 3` unverified file writes, but 1–2 small edits without a `verifyCommand` still rely on Executor accuracy unless `review: "required"` or `finalReview: "always"` is set.
- Unpriced models count as **$0**; a warning is shown but savings can still be misleading. Set custom rates for any non-standard model.
- The break-even badge uses fixed illustrative parameters (95% hit, 5% uncached, 600 output at 100K context, 0.6/0.4 ratio weights). It is not a forecast of your workload.
- Pricing table entries are a convenience snapshot without a guaranteed refresh date.
- See [DETAIL.md](DETAIL.md#cost-model-and-assumptions-read-before-trusting-the-numbers) for the full model.

## Cold restart and persistence

- Global/session settings and history are JSON files with atomic writes and caps (200 sessions / 50 history entries). Corrupt files fall back to clean defaults. Failed persistence writes propagate errors to RPC callers and roll back the in-memory mutation instead of silently succeeding.
- Single-session RPCs (`getState(sessionId)`, `getTelemetry(sessionId)`, `updateSession`, `resetSession`, `forceHandback`) return only the requested session's state without embedding other sessions' plans/histories; global list/impact reads filter sessions through `ctx.remoteAccess.allows({ kind: 'session', id })` when present.
- Runtime-only counters (checkpoint schedule, consecutive tool errors, pending review, final-review round count) are **not** persisted. On startup a persisted `executing` or `reviewing` phase is reset to `planning` with an audit entry — interrupted work is **not** resumed automatically.
- Telemetry saving is debounced (~250ms) and flushed on shutdown. A hard crash can lose the last few steps of telemetry.

## Model routing

- `validateRouteAvailable` checks provider registration and, when a catalog is available, the model's supported thinking efforts. A model absent from the catalog is **custom** or **unverified**, not equal to "valid": the UI only offers catalog entries, while `/orchestrator planner|executor|reviewer|pair ... --custom` explicitly acknowledges unknown IDs. An unsupported effort on a known model is rejected.
- If a dedicated `reviewer` route becomes unavailable at review time, the controller warns and falls back to Planner; dedicated Final Review loops back to Executor are capped at 2 rounds per turn (`maxFinalReviewRounds`).
- Switching provider/model mid-session preserves conversation history but cold-start cache misses on the first switch step are expected and measured as `switchUncachedTokens`.
- If the runtime advertises only one model, no "suggested pair" is offered (a Planner equal to the Executor would be a no-op). Pair suggestions are name-based and never auto-enable. The composer suggestion renders only when **both** routes are unset, so an explicit choice is never overwritten; saving routes as global defaults is a separate explicit action that does not enable orchestration.
- A registered provider whose model listing failed is `unverified`; a model absent from a successfully listed catalog is `custom`. **Both require an explicit `--custom`** before the CLI writes a route — saying "we could not verify it" is not consent to use it. Classification keeps the distinct status so the confirmation message is honest about which case applies.
- `requireUserApproval` fails closed: a missing answerer or a `NO_PROVIDER` reply refuses the handoff instead of reporting cancellation. After the awaited approval the plugin rechecks the abort signal, the session record identity, the planner/executor routes, the handoff budget, and the user-turn counter; any change discards the approval and no handoff occurs.
- When a `verifyCommand` is supplied, the plugin does **not** execute it. Evidence is associated when a shell tool call matches the planned `verifyCommand` exactly or when all of its top-level subcommands (split on `&&`/`;`, ignoring `cd`) belong to `verifyCommand`, consuming one call id per matching run; a new user turn clears prior evidence. Host repair results (`ToolOutcomeUnknownError` / `ToolNotStartedError`) are treated as unknown, not as a failed command. The host exposes failure state, not a universal exit code, so a result without an error is reported as `unconfirmed` — never `succeeded`. The prompt shows the status only (no raw command or error text). The Sessions panel surfaces the same status.

## UI

- The control panel and composer pill are Web-client slots. The desktop profile loads them through the same module loader; layout is inherited from host theme tokens.
- Auto-refresh runs every 15s while the tab is visible; numeric inputs are debounced. A 15s RPC timeout is applied to panel calls.
- Telemetry failures are surfaced as a banner instead of silently leaving the waterfall empty (fixed in v0.3.1).

## Compatibility

- Requires DSH `>=0.2.2-rc.2 <0.3.0-0` and Node.js `>=22` (declared in `engines`). Hosts outside that range are refused by DSH at install/startup.
- Isolated Worker mode (`executionMode: 'isolated'` or `auto` isolated handoffs) requires the host `ctx.subagents` service with a registered `spawn` provider; if unavailable, the controller falls back cleanly to `inline` same-session execution.
- Native pre-return idle compaction requires the host `ctx.compaction` service (resolved dynamically via `ctx.get('compaction')`). Availability of both host services is surfaced in the Control Center and right sidebar.
- The plugin uses `@deepseek-ai/cordis` `~4.1.0` and `@deepseek-ai/dsh-typert-protocol` range `>=0.2.2-rc.2 <0.3.0-0`; an upstream breaking change to the typert remote protocol surface would require a plugin update.
