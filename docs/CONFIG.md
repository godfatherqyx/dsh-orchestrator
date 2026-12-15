# Configuration reference

All values below are defined once in [`src/config-fields.js`](../src/config-fields.js) and derived into the plugin's schemastery `Config`, the persisted global defaults, and per-session overrides. `scripts/check-docs.mjs` asserts every policy key appears in this file.

## Policy fields

Keys marked `yes` in **Session override** can be overridden per session: the composer pill exposes common session controls (`executionMode`, `finalReview`, `enforceReadOnlyInPlan`, plus routes and `enabled`/`directExecutor`), while other overridable keys (including `contractMode`, `sessionBudgetUsd`, `compactBeforePlannerTokens`, `failoverConsecutiveErrors`, `reviewEverySteps`, `requireUserApproval`, etc.) are configured via `/orchestrator ...` slash commands and/or `updateSession` RPC. `defaultEnabled` is global-only (`Session override: no`). The "Global default" column is used when no session override exists.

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
| `maxHandoffsPerTurn` | `20` | 1–50 | yes | Circuit breaker for Planner/Reviewer → Executor handoffs per turn (dedicated Reviewer is also capped at 2 review rounds per turn). |
| `compactBeforePlannerTokens` | `120000` | `0` (= off), or `20,000–500,000` (values `1–19,999` clamp to `20,000`) | yes | Programmatically run host compaction (`ctx.compaction.compactNow`) on idle Executor before switching back to Planner/Reviewer at this context size. |
| `failoverConsecutiveErrors` | `3` | 0–10 (`0` = off) | yes | Auto-handback to Planner after N consecutive Executor tool errors. |
| `billingMode` | `'auto'` | `auto` / `api` / `token-plan` / `free` | yes | Billing perspective for cost panels: `auto` (detect free/token-plan), `api`, `token-plan`, or `free`. |
| `sessionBudgetUsd` | `0` | 0–10000 (`0` = off) | yes | Soft per-session USD budget cap (set via `/orchestrator budget` CLI, Control Center, or `updateSession` RPC; viewed via `/orchestrator status`; warns at 80% and alerts at 100% in UI); when `contractMode === 'on'` and `sessionBudgetUsd > 0`, also checks currently recorded session spend in exact decimal fixed-point (`10^-12 USD`) before `orchestrator_contract submit` dispatch (not pre-reservation or a per-request hard cap). |
| `sessionBudgetPlannerSteps` | `0` | 0–5000 (`0` = off) | yes | Soft per-session Planner step budget cap for subscription/quota users. |
| `contractMode` | `'off'` | `off` / `record` / `on` | yes | Contract & evidence verification mode (configured via `/orchestrator contract <off\|record\|on\|reconcile>` or `updateSession` RPC; not in composer pill): `off` (default, legacy handoff; stops new contract dispatches immediately), `record` (attribution logging only from next new task, zero behavior change), or `on` (eligible sessions activate `orchestrator_contract` from next new task, with pause & human `/orchestrator contract reconcile`). |

## Host-only config fields

These come from `cordis.patch.yml` / schemastery config and are not persisted policies. They supply fallback Planner/Executor/Reviewer routes when no persisted route exists.

| Key | Meaning |
|---|---|
| `plannerProvider`, `plannerModel`, `plannerReasoningEffort` | Fallback Planner route. |
| `executorProvider`, `executorModel`, `executorReasoningEffort` | Fallback Executor route. |
| `fallbackExecutorProvider`, `fallbackExecutorModel`, `fallbackExecutorReasoningEffort` | Optional secondary Executor route when primary Executor hits an upstream error (e.g. HTTP 429). |
| `reviewerProvider`, `reviewerModel`, `reviewerReasoningEffort` | Optional fallback Reviewer route for Final Review (defaults to Planner when unset). |
| `overridePersisted` | When true, host config overrides persisted global settings at startup. |
| `storageDir` | Override the JSON storage directory (default `$DSH_HOME/storages/dsh-orchestrator`). |

## Saving and effect

- Global settings are saved by `updateGlobal` (UI: Control Center) and flushed atomically to `state.json`.
- Session overrides are saved by `updateSession` (composer pill for exposed controls, `/orchestrator ...` slash commands, or direct RPC) into the same file.
- `contractMode: "on"` setting vs activation: `record`/`on` apply from the next new task, while `off` disables new contract dispatches immediately. Before contract activation, `on` requires an eligible session (`enabled` + `planner` + `executor`, `executionMode === 'auto'`, non-`direct`, zero active workers, context `< autoIsolatedContextTokens`, and `hostCapabilities.contractReady !== false`); Ready sessions that do not meet contract activation criteria fall back to legacy `orchestrator_handoff_to_executor` (a handoff cannot execute while not ready; previously entered sessions may still list legacy tools); normal in-loop actions settle within the contract loop, whereas stalled/leftover unresolved `pendingActionId`s block new dispatches until resolved via `/orchestrator contract reconcile` (run read-only preview first, then supply exact `--task`, `--gen`, and `--action` to `--settle` only when matching terminal evidence exists, or `--abandon` after human inspection of workspace side effects, archiving as `abandoned_unverified` rather than acceptance pass).
- `reset` (slash command / UI) removes **all** session-overridable policy keys as well as session route overrides (`planner`, `executor`, `reviewer`).
- Changing routes or enabling a session immediately re-syncs any idle agent's model.
- Pricing overrides are kept separately in `state.json` under `pricingOverrides`; keys `__proto__`, `constructor`, and `prototype` are rejected.
