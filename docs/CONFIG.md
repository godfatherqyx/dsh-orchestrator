# Configuration reference

[`src/config-fields.js`](../src/config-fields.js) defines the plugin's schemastery `Config`. Only policy fields feed persisted defaults and eligible session overrides. `scripts/check-docs.mjs` checks both policy and host keys.

## Policy fields

Keys marked `yes` in **Session override** can be changed per session. The composer exposes common controls, including routes, execution mode and contracts. Additional settings are available through [chat commands](DETAIL.md#commands) or the `updateSession` RPC. `defaultEnabled` is global-only. Global defaults apply where a session has no override.

| Key | Global default | Range / values | Session override | Meaning |
|---|---|---|---|---|
| `defaultEnabled` | `false` | boolean | no | Enable orchestration in new sessions by default. |
| `executionMode` | `'auto'` | `auto` / `inline` / `isolated` | yes | Execution mode: `auto` lets Planner pick `inline` or `isolated`; `isolated` spawns clean subagent Workers via `ctx.subagents` (`spawn`). |
| `maxParallelWorkers` | `3` | 1–5 | yes | Maximum concurrent Isolated Workers per session. |
| `reviewEverySteps` | `0` | 0–100 | yes | Periodic Planner checkpoint every N Executor steps; `0` = event-driven (recommended). |
| `finalReview` | `'smart'` | `smart` / `always` / `off` (legacy booleans accepted) | yes | Final review policy. `smart` triggers on handbacks, tool errors, or multi-handoff turns; uses the dedicated `reviewer` route if set, otherwise Planner. |
| `requireUserApproval` | `false` | boolean | yes | Ask for user approval before a handoff to the Executor. |
| `enforceReadOnlyInPlan` | `true` | boolean | yes | Block mutating file tools and shell writes during Planning and Final Review (`reviewing`). |
| `blockShellInPlan` | `false` | boolean | yes | Block **all** shell tools during Planning and Final Review (`reviewing`), including read-only ones. |
| `stopTurnOnGuardViolation` | `false` | boolean | yes | Abort the active turn immediately when a phase or contract guard blocks a disallowed tool call (ordinary mode unlocks cleanly on the next user turn; configurable via UI or `/orchestrator guard-stop <on\|off>`). |
| `hideDisallowedToolsInPlan` | `false` | boolean | yes | Hide mutating file tools, CUA tools, and (when `blockShellInPlan` is `true`) shell tools from the visible tool catalog and prompt assembly during read-only Planning and Final Review (configurable via UI or `/orchestrator hide-plan-tools <on\|off>`). |
| `maxHandoffsPerTurn` | `20` | 1–50 | yes | Circuit breaker for Planner/Reviewer → Executor handoffs per turn (dedicated Reviewer is also capped at 2 review rounds per turn). |
| `compactBeforePlannerTokens` | `120000` | `0` (= off), or `20,000–500,000` (values `1–19,999` clamp to `20,000`) | yes | Programmatically run host compaction (`ctx.compaction.compactNow`) on idle Executor before switching back to Planner/Reviewer at this context size. |
| `failoverConsecutiveErrors` | `3` | 0–10 (`0` = off) | yes | Auto-handback to Planner after N consecutive Executor tool errors. |
| `billingMode` | `'auto'` | `auto` / `api` / `token-plan` / `free` | yes | Billing perspective for cost panels: `auto` (detect free/token-plan), `api`, `token-plan`, or `free`. |
| `sessionBudgetUsd` | `0` | 0–10000 (`0` = off) | yes | Soft per-session USD budget cap (set via `/orchestrator budget` CLI, Control Center, or `updateSession` RPC; viewed via `/orchestrator status`; warns at 80% and alerts at 100% in UI); when `contractMode === 'on'` and `sessionBudgetUsd > 0`, also checks currently recorded session spend in exact decimal fixed-point (`10^-12 USD`) before `orchestrator_contract submit` dispatch (not pre-reservation or a per-request hard cap). |
| `sessionBudgetPlannerSteps` | `0` | 0–5000 (`0` = off) | yes | Soft per-session Planner step budget cap for subscription/quota users. |
| `contractMode` | `'off'` | `off` / `record` / `on` | yes | Contract & evidence verification mode (configurable via Control Center, composer popover, right sidebar, `/orchestrator contract <off\|record\|on\|reconcile>`, or `updateSession` RPC): `off` (default, legacy handoff; stops new contract dispatches immediately), `record` (attribution logging only from next new task, zero behavior change), or `on` (eligible `auto`/`inline` sessions activate `orchestrator_contract` from next new task, with pause & human `/orchestrator contract reconcile`). |

## Host-only config fields

These fields come from host configuration, not persisted policies or session overrides. Route fields supply fallbacks when no persisted route exists. **`maxHostModelAttempts` and `createOnlyTarget` are both off by default.** Omit either field to leave that control off; do not substitute zero, null or an empty path.

| Key | Meaning |
|---|---|
| `plannerProvider`, `plannerModel`, `plannerReasoningEffort` | Fallback Planner route. |
| `executorProvider`, `executorModel`, `executorReasoningEffort` | Fallback Executor route. |
| `fallbackExecutorProvider`, `fallbackExecutorModel`, `fallbackExecutorReasoningEffort` | Optional secondary Executor route when primary Executor hits an upstream error (e.g. HTTP 429). |
| `reviewerProvider`, `reviewerModel`, `reviewerReasoningEffort` | Optional fallback Reviewer route for Final Review (defaults to Planner when unset). |
| `overridePersisted` | When true, host config overrides persisted global settings at startup. |
| `storageDir` | Override the JSON storage directory (default `$DSH_HOME/storages/dsh-orchestrator`). |
| `maxHostModelAttempts` | Optional positive safe integer. Caps `llm/stream` admissions across all sessions on this Cordis host. Omit for no plugin cap. By default the count lasts one plugin lifetime; see `persistHostQuota`. Does not enable strict mode or cap other hosts. |
| `persistHostQuota` | Optional boolean (default `false`). When enabled alongside `maxHostModelAttempts`, persists `used`/`blocked`/recent events to `<storageDir>/host-quota.json` across restarts, preserves unreadable original files via a sidecar `.fault.json`, and fails closed until explicitly recovered by the host owner (`/orchestrator quota recover --confirm [--used N] <reason>`, which preserves historical `used`). |
| `strictAdmissionGate` | Optional boolean (default `false`). Dedicated host only: requires `maxHostModelAttempts` and `persistHostQuota`, enforces synchronous confirmation of quota/audit/receipt persistence before upstream dispatch, tracks controlled-session admission lifecycle, and locks the controlled session on fault or cold restart until explicitly recovered. |
| `controlledSessionId` | Optional string. Dedicated host only: binds `strictAdmissionGate` pre-dispatch persistence and cold-start locking to a single controlled session ID while keeping global `used` shared across independent sessions. |
| `createOnlyTarget` | Optional fixed canonical local absolute file path. Enables dedicated strict mode; omit for ordinary tool policy. Only native `write` may create this one target with `createIfAbsent`. Use the exact absolute path, or the bare basename only from its parent directory. No overwrite, edit, delete, move, patch, shell, remote tools or aliases. |

### Dedicated strict mode

Use only a trusted blank host with one main Agent, one session and one request at a time. No interfering plugins, children, external connections or automatic restarts. For strict acceptance verify **both** fields, a stable exclusive directory without symlinks, a read-only sandbox and per-write approval separate from plan approval. Without a sandbox, ordinary `write` may create exclusively without prompting. Neither field grants access or confines reads, searches or internal host I/O. The separate host template is not part of this package or permission to load it.

- Inherit exactly native `read`, `glob`, `grep` and `write`. Add `orchestrator_contract` only at Agent scope when admitted for the actual role. No legacy handoff, handback or planning nudges, even if ordinary eligibility would fall back. Confirm `contractMode: on`, `executionMode: auto`, both routes and the actual declarations. An approved `submit` does not let the planning batch write. Execution requires a fresh step and tool snapshot.
- The [LLM peer](LIMITATIONS.md#compatibility) must be the same instance used by the loop. Check scoped tool objects, schemas and rendered instructions, not just names. Visible contamination can reject before a step; final schema or history drift can reject at stream entry **after** step start but before the quota gate.
- A recognized live-batch violation locks dispatch for this plugin lifetime, even if cancellation or saving fails. This is **not** a promise that every refusal stops a turn. See [stop and recovery boundaries](LIMITATIONS.md#strict-file-acceptance).

### Reading the host limit

The existing `getState(sessionId)` and global `getState()` RPC replies can include two read-only fields. The caller must be the host owner at entry and return, with the same invocation, peer and principal and two distinct, live abort signals (peer and request). Session access is checked independently. Missing authorization, revocation, invalid signals or a retired binding prevent disclosure; absence is not a zero count. No new RPC, model call or catalog lookup is needed for these fields. Existing `getState` pricing may still consult the provider catalog on a cold cache; do not assume zero network activity.

| Field | Interpretation |
|---|---|
| `hostLlmStreamAttempts` | `enabled`, `limit`, `used`, `remaining`, `blocked`. When disabled, `enabled: false` and all four numbers are `null`. Normally `remaining = max(0, limit - used)`. A corrupt ledger or write-fault lock also sets it to zero. `blocked` counts refusals at this gate, including storage faults, not exhaustion alone. |
| `hostLlmStreamEvents` | Up to 20 sanitized entries, oldest first, each with `code` (`ADMITTED` or `LIMIT_REJECTED`), `used`, `remaining`, `blocked`. Entries can reflect earlier limits. Empty when disabled. Not an audit log. |

Strict stream validation runs first. Earlier refusals increment neither `used` nor `blocked`. Retries, auxiliary and child streams count **if admitted at this gate**. A failed quota save before dispatch rolls back the proposed `used` increment and blocks admission. An upstream failure after admission does not refund the slot. Counts are not adapter calls, HTTP requests, billed attempts, steps or costs.

The host owner can see a summary in `/orchestrator status` when identity is verified and the limit is enabled. With `persistHostQuota: true`, counters and recent events can survive reloads via `host-quota.json`. Do not restart to clear a stop or replenish quota. See [sidebar examples](TASK-PROGRESS.en.md).

**Contract checks.** With no supported shell (including create-only mode), or when `self` stays in Planning with `blockShellInPlan` enabled, reject infeasible checks, including plans awaiting binding and `verifyCommand`. Do not drop or weaken checks. Withdraw undispatched work and preserve earlier pending actions for reconciliation.

## Saving and effect

- Only the host owner can change global settings (`updateGlobal` in Control Center) or model pricing (`updatePricingOverride`). Global settings are flushed atomically to `state.json`.
- Session overrides are saved by `updateSession` (composer pill for exposed controls, `/orchestrator ...` slash commands, or direct RPC) into the same file.
- `contractMode: "on"` setting vs activation: `record`/`on` apply from the next new task, while `off` disables new contract dispatches immediately. Before contract activation, `on` requires an eligible session (`enabled` + `planner` + `executor`, `executionMode` is `'auto'` or `'inline'`, non-`direct`, zero active workers, context `< autoIsolatedContextTokens`, and `hostCapabilities.contractReady !== false`). Only ordinary mode allows ready but ineligible sessions to fall back to legacy `orchestrator_handoff_to_executor`.
- Normal in-loop actions settle within the contract loop. Stalled/leftover unresolved `pendingActionId`s block new dispatches. Preview `/orchestrator contract reconcile` read-only first. Where permitted, use the exact `--task`, `--gen` and `--action` for `--settle` only with matching terminal evidence, or `--abandon` after human inspection of workspace side effects (`abandoned_unverified`, not acceptance). A guard stop requires manual review, not a forced settlement or restart.
- `reset` (slash command / UI) removes **all** session-overridable policy keys as well as session route overrides (`planner`, `executor`, `reviewer`).
- Changing routes or enabling a session immediately re-syncs any idle agent's model.
- Pricing overrides are kept separately in `state.json` under `pricingOverrides`; keys `__proto__`, `constructor`, and `prototype` are rejected.
