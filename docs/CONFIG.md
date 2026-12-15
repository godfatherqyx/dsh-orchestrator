# Configuration reference

All values below are defined once in [`src/config-fields.js`](../src/config-fields.js) and derived into the plugin's schemastery `Config`, the persisted global defaults, and per-session overrides. `scripts/check-docs.mjs` asserts every policy key appears in this file.

## Policy fields

Every key can be overridden per session from the composer pill; the "Global default" column is the value used when no session override exists.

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
| `sessionBudgetUsd` | `0` | 0–10000 (`0` = off) | yes | Soft per-session USD budget cap (warns at 80%, alerts at 100%); also enforced fail-closed in exact decimal fixed-point (`10^-12 USD`) before `orchestrator_contract submit` dispatch when `contractMode === 'on'`. |
| `sessionBudgetPlannerSteps` | `0` | 0–5000 (`0` = off) | yes | Soft per-session Planner step budget cap for subscription/quota users. |
| `contractMode` | `'off'` | `off` / `record` / `on` | yes | Contract & evidence verification mode: `off` (default, legacy handoff), `record` (attribution logging only, zero behavior change), or `on` (`orchestrator_contract` verification with pause & human `/orchestrator contract reconcile`). |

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
- Session overrides are saved by `updateSession` (UI: composer pill) into the same file.
- `reset` (slash command / UI) removes **all** session-overridable policy keys as well as session route overrides (`planner`, `executor`, `reviewer`).
- Changing routes or enabling a session immediately re-syncs any idle agent's model.
- Pricing overrides are kept separately in `state.json` under `pricingOverrides`; keys `__proto__`, `constructor`, and `prototype` are rejected.
