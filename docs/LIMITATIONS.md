# Limitations and honest boundaries

DSH-Orchestrator routes models inside a single session (`inline`) and optionally spawns lightweight `maxDepth: 1` **Isolated Workers** (`ctx.subagents` `spawn` provider) for heavy execution waves without creating worktrees or an external task ledger. Understand the following boundaries before relying on it.

## Planning & Final Review read-only is a soft guard

- It is a **prompt constraint plus `tools.guard` interception** of mutating tool names, tool metadata, and structural shell segment scanning (redirection, flow/grouping unwrapping such as `if`/`for`/`(...)`/`{...}`, transparent wrappers `env`/`command`/`nohup`/`timeout`, recursive `bash -c`/`sh -c`/`eval`/`xargs`/`find -exec`, pipe-to-shell, command substitution `$(...)`/backticks, inline Python/Node/Ruby/Perl writes, PowerShell cmdlets/aliases, plus a strict read-only shell command allow-list and fail-closed unparseable shell argument handling) during both `planning` and `reviewing`.
- It is **not** a sandbox permission lock. `blockShellInPlan` is off by default; with it off, read-only shell commands on the allow-list are permitted. Shell variable indirection (`$CMD`) and arbitrary external scripts (`python3 script.py`) remain outside static analysis.
- **Planner Self-Execute (`mode: "self"`)**: unlocks mutating file/shell tools for that single `planning` turn only (while still blocking `compress`, `orchestrator_handback_to_planner`, and respecting explicit `blockShellInPlan: true`), resets automatically at turn end or handoff, and emits a one-time runtime scope notice if edits exceed `5` files or `12` steps. This too is a soft guardrail, not a hard sandbox lock.
- Do not treat this as a security boundary for untrusted content. The guard is about *focus and cost*, not isolation.

## Cost quantification is partly estimated

- Actual token usage and `byRoleModel` breakdown are measured from DSH step events; the counterfactual Planner-only baseline is **estimated** (same-trajectory input volume, steady-state cache ratio applied to switch steps and low-hit Executor steps, 98% cap / 90% fallback, Executor counterfactual output capped at `1.5×` observed Planner average output when `>= 3` Planner steps exist, evaluated against the session's current `planner` route) and does not account for step-count inflation or reduction across models. Direct-mode `single` steps are excluded from orchestrated savings.
- **No tool-exit silent logic catch without tests**: `smart` final review catches missed/failed `verifyCommand` and `>= 3` unverified file writes, but 1–2 small edits without a `verifyCommand` still rely on Executor accuracy unless `review: "required"` or `finalReview: "always"` is set.
- Unpriced models count as **$0** in display/analytics (with explicit `unpricedModels` warnings, including `'unknown'` when usage arrives without a model route); under `contractMode: "on"` with `sessionBudgetUsd > 0`, unpriced/invalid-precision steps fail closed and pause paid `orchestrator_contract submit` dispatch. Set custom rates for any non-standard model.
- The break-even badge uses measured session/global cache hit rates, output tokens, and first-pass rates when available, falling back to illustrative defaults (95% hit, 600 output at 100K context) when telemetry is sparse. It remains an estimate of future steps.
- Pricing table entries are a convenience snapshot without a guaranteed refresh date.
- See [DETAIL.md](DETAIL.md#cost-model-and-assumptions-read-before-trusting-the-numbers) for the full model.

## Cold restart and persistence

- Global/session settings and history are JSON files with atomic writes, serialized per-session RPC mutations, corrupt-file `.corrupt-<ts>` backups, future-version write protection, and caps (200 sessions / 50 history entries). Failed persistence writes propagate errors to RPC callers and roll back the in-memory mutation instead of silently succeeding.
- Single-session RPCs (`getState(sessionId)`, `getTelemetry(sessionId)`, `updateSession`, `resetSession`, `forceHandback`, `stopWorker`) validate session IDs against prototype pollution, return only the requested session's state, and filter global lists/impact via `ctx.remoteAccess.allows({ kind: 'session', id })` when present. Global/pricing mutations assume a trusted local single-user DSH desktop host when no `remoteAccess` policy is attached.
- Runtime-only counters (checkpoint schedule, consecutive tool errors, pending review, final-review round count) are **not** persisted across restarts; persisted `executing` or `reviewing` phases reset to `planning` with an audit entry. Running **Isolated Workers** (`activeWorkers`) ARE persisted and reconciled on startup against `ctx.subagents` (reattaching live workers or marking lost ones `interrupted_restart`).
- Step telemetry enqueues an immediate async append to an append-only JSONL WAL (`telemetry.json.wal.jsonl`, without per-step `fsync`) before the debounced (~250ms) `telemetry.json` snapshot compaction, so completed WAL appends survive process crashes and replay on next startup, while a tiny in-flight queue / OS power-loss window remains.

## Model routing

- `validateRouteAvailable` checks provider registration and, when a catalog is available, the model's supported thinking efforts. A model absent from the catalog is **custom** or **unverified**, not equal to "valid": the UI only offers catalog entries, while `/orchestrator planner|executor|reviewer|pair ... --custom` explicitly acknowledges unknown IDs. An unsupported effort on a known model is rejected.
- If a dedicated `reviewer` route becomes unavailable at review time, the controller warns and falls back to Planner; Final Review loops back to Executor are capped at 2 rounds per turn (`maxFinalReviewRounds`) for both dedicated Reviewer and Planner self-review.
- Switching provider/model mid-session preserves conversation history but cold-start cache misses on the first switch step are expected and measured as `switchUncachedTokens`.
- If the runtime advertises only one model, no "suggested pair" is offered (a Planner equal to the Executor would be a no-op). Pair suggestions are name-based and never auto-enable. The composer suggestion renders only when **both** routes are unset, so an explicit choice is never overwritten; saving routes as global defaults is a separate explicit action that does not enable orchestration.
- A registered provider whose model listing failed is `unverified`; a model absent from a successfully listed catalog is `custom`. **Both require an explicit `--custom`** before the CLI writes a route — saying "we could not verify it" is not consent to use it. Classification keeps the distinct status so the confirmation message is honest about which case applies.
- `requireUserApproval` fails closed: a missing answerer or a `NO_PROVIDER` reply refuses the handoff instead of reporting cancellation. After the awaited approval the plugin rechecks the abort signal, the session record identity, the planner/executor routes, the handoff budget, and the user-turn counter; any change discards the approval and no handoff occurs.
- When a `verifyCommand` is supplied, the plugin does **not** execute it. Evidence is associated when a shell tool call matches `verifyCommand`, consuming one call id per matching run. Structured foreground Bash exit codes are captured via `tools/post-execute` (nonzero `exitCode`, signal, or timeout marks verification `failed` even when `isError` is `false`; exit code `0` marks `passed`; `TOOL_NOT_STARTED` stays `not-observed` and `TOOL_OUTCOME_UNKNOWN` stays `unconfirmed`). Without a structured exit code, an error-free result is reported conservatively as `unconfirmed`.

## UI

- The control panel and composer pill are Web-client slots. The desktop profile loads them through the same module loader; layout is inherited from host theme tokens.
- Auto-refresh runs every 15s in the Control Center and every 8s in the per-session right sidebar while visible; numeric inputs are debounced. A 15s RPC timeout is applied to panel calls.
- Telemetry failures are surfaced as a banner instead of silently leaving the waterfall empty (fixed in v0.3.1).

## Execution governance & soft budgets

- Built-in anti-thrashing thresholds (`45`-step Inline efficiency checkpoints, Isolated Worker `25`/`40`-step pacing/wrap-up nudges and `50`-step per-wave hard ceiling with up to `3` `resumeWorkerId` waves, `>=8×` single-file micro-edit alerts, and `5` planning nudges escalating at step `15`) are internal safety defaults designed to prevent runaway loops; legitimate long Isolated tasks interrupted at `50` steps can be continued cleanly via `resumeWorkerId` after Planner review.
- Per-session budgets (`sessionBudgetUsd`, `sessionBudgetPlannerSteps`) act as **soft** mid-turn guardrails (set via `/orchestrator budget` CLI or Control Center, viewed via `/orchestrator status`, and surfacing 80% warning / 100% alert indicators in UI without hard-killing an active turn mid-edit); under `contractMode: "on"`, `sessionBudgetUsd > 0` is additionally checked fail-closed in exact decimal fixed-point (`10^-12 USD`) prior to `orchestrator_contract submit` dispatch.

## Contract mode (`contractMode`)

- `contractMode` defaults to `"off"`. `"record"` captures shadow contract snapshots without changing legacy handoff/handback routing; `"on"` routes eligible `self` / `inline` turns through `orchestrator_contract` (`submit` / `bind` / `review`) while remaining an opt-in workflow guardrail, not an OS sandbox or security boundary.
- Automated verification depends on the host shell tool actually executing bound check commands and returning structured exit codes. If the host environment blocks shell execution (for example, a sandbox backend failure), checks remain unobserved and the decision engine fails closed (`paused` / `unverified`) rather than marking the task verified.
- `writeTargets` enforcement is an in-process contract boundary (`out_of_bounds` freezes and escalates instead of accepting unverified scope drift), not an OS filesystem isolation lock.
- Isolated workers (`mode: "isolated"`), direct mode, and explicit `/orchestrator off` remain on their documented legacy paths (see [CONFIG.md](CONFIG.md)).
- The single-use plan applies to local foreground `npm test` for a supported plain Jest coverage script, not arbitrary commands, nested scripts or concurrent writers. The Windows planner refuses this POSIX command form. The host tool's input is not rewritten. An explicit report path is not permission to overwrite existing reports or to add an entire report tree.
- In this `on` / `auto` path, a recognized instruction to keep the command literal or add no arguments prevents changed plans at submission and late binding. Recognition covers common English and Chinese phrasing, not all natural language. A scope decision is not command approval. Pending, refused or expired plans do not grant a fallback shell command in the same task. After an ordinary refusal, a fresh confirmed and durably bound plan is required. Change an explicit command constraint in a new user request, not in generated plan prose.
- Artifact checks read local project metadata and selected report bytes. They are not a transactional file monitor. A detected violation or insufficient evidence blocks verification; neither undoes writes. `off` and `record` do not remove side effects of the original command. Local initialization and bookkeeping may still write files. See [upgrade and rollback (Chinese)](UPGRADE-0.9.1.zh.md).

## Compatibility

- Requires DSH `>=0.2.2-rc.2 <0.4.0-0` and Node.js `>=22` (declared in `engines`). Hosts outside that range are refused by DSH at install/startup.
- Isolated Worker mode (`executionMode: 'isolated'` or `auto` isolated handoffs) requires the host `ctx.subagents` service with a registered `spawn` provider; if unavailable, the controller falls back cleanly to `inline` same-session execution.
- Native pre-return idle compaction requires the host `ctx.compaction` service (resolved dynamically via `ctx.get('compaction')`). Availability of both host services is surfaced in the Control Center and right sidebar.
- The plugin uses `@deepseek-ai/cordis` (`>=4.1.0 <5.0.0`), `@deepseek-ai/dsh-tools` (`>=0.2.2-rc.2 <0.4.0-0`), `@deepseek-ai/dsh-typert-protocol` (`>=0.2.2-rc.2 <0.4.0-0`), and `@deepseek-ai/schemastery` (`>=3.19.0 <4.0.0`); an upstream breaking change to the typert remote protocol or tool schema surface would require a plugin update.
