# DSH-Orchestrator (v1.1.2)

> **`dsh-orchestrator v1.1.2`** 遵循[项目目标与取舍原则](../docs/strategy/PROJECT-GOALS.zh.md)，提供双层模型编排（`auto` / `inline` / `isolated` / `self`）、要求变更任务具备当前修订 `after` 证据并诚实标注摘要范围、严格首步与返回规划前工具快照同步、单一检查命令身份（含模拟 Windows `pwsh` 与 `pytest` 幂等隔离）、独立 `writeFault` 锁与动态调限宿主额度卡片、统一四存储健康监控（非 Owner 仅返回安全摘要）。[安装指南](INSTALL.md) · [快速上手](../README.md#快速上手) · [Quick start](../README_en.md#quick-start)

规划者提出方案，执行者交付，获授权的角色终审。对明确只需文字、无目标文件和检查项、由评审验收的同会话契约，执行者只交付正文，由宿主自动回交。执行者不得自审。文件任务仍要核对实物；仅有批准或 `1/1` 不能证明已完成结算。

The Planner proposes a plan, the Executor delivers, and an authorized role reviews. For an inline, reviewer-verified text-only contract with no file targets or checks, the Executor returns the text and the host hands back automatically. The Executor cannot self-review. For file tasks, inspect the actual deliverable. Approval or a `1/1` count alone does not prove settlement.

**执行边界。** 无可用 Shell 或 `self` 在规划阶段禁用 Shell 时，拒绝不可执行的契约检查，不删减要求。[宿主参数](CONFIG.md#host-only-config-fields) `maxHostModelAttempts` 和 `createOnlyTarget` 默认均关闭，分别限制模型入场次数和文件创建范围，不能替代上游限额、沙箱或审批。

**Execution limits.** Without a supported shell, or when shell use is blocked for `self` in Planning, infeasible contract checks are rejected rather than dropped. The [host fields](CONFIG.md#host-only-config-fields) `maxHostModelAttempts` and `createOnlyTarget` default to off and restrict model admissions and file creation respectively. They cannot replace upstream caps, sandboxing or approval.

**RC10 专用模式。** `createOnlyTarget` 仅适用于可信空白宿主。四项原生文件工具之外仅按角色提供本层契约，不用旧交接或子 Agent；获批后另起执行步。越界锁停后即使满数，`guard_stopped` 仍是未完成，数量可未知。人工核对副作用和未决动作，勿自动重试。所有者可在会话侧栏查看共享的 `llm/stream` 额度，状态命令不显示全局计数。

**RC10 dedicated mode.** `createOnlyTarget` requires a trusted blank host. Beyond four native file tools, only a role-specific local contract is offered. No legacy handoffs or child Agents. Execution needs a new step after approval. `guard_stopped` is incomplete even at full count; counts may be unknown. Check side effects and pending actions manually, without automatic retries. The owner can inspect shared `llm/stream` quota in the session sidebar. Status does not print global counts.

**历史证据。** RC9 一次仅评审、无命令的文件任务达到 `3/3`。越界工具被拒后整轮未按约停止，该次例外不代表合规。[严格验收尚未放行](LIMITATIONS.md#strict-file-acceptance)。

**Historical evidence.** One reviewer-only RC9 file task without commands reached `3/3`. Denying a prohibited tool did not stop the turn as required. That one-time exception does not establish compliance. [Strict acceptance is not cleared](LIMITATIONS.md#strict-file-acceptance).

**RC8 实机记录。** 混合 4+1 达到 `4/5`，仍待人工，未完成。仅评审项场景未确认完成结算。

**RC8 live results.** The mixed 4+1 case reached `4/5`, awaiting human confirmation, not complete. The reviewer-only case did not establish verified completion and settlement.

**RC7 实机未通过，不可回退。** 单次接手中模型自动切换成功，文件达标，但终审被跳过，同轮进度丢失。

**RC7 failed live testing. Do not roll back to it.** In one handoff, the model switched automatically and the file met requirements, but final review was skipped and progress was lost in the same turn.

**证据范围。** 原 RC6 的 QA4 只见证过一次真实纯文字交接。后续同版本号的第二份修复包仅做了离线复验，选模和审查决定由脚本控制。原 RC6 有已知阻断，不可用作生产回退版本。

**Evidence scope.** QA4 covered one live text-only task on the original RC6. The second repair carrying the same RC6 version had offline checks with scripted model selection and review decisions. The original RC6 has known blockers and is not a production rollback target.

[核实进度和交接](TASK-PROGRESS.zh.md) · [Check task and handoff status](TASK-PROGRESS.en.md) · [升级与回退边界](UPGRADE-1.0.0.zh.md) · [Upgrade and rollback limits](UPGRADE-1.0.0.en.md)

## Activation and isolation / 激活与隔离

宿主须提供权限服务 `remoteAccess`。激活会读取已有存储、回放遥测日志并核对上次运行状态；即使默认关闭编排，也不能共用旧配置、存储或工作区。补丁仅在发现同名、不同标识且未禁用的条目时禁用本条目，不是安全开关。

The host must provide `remoteAccess`. Activation reads stored state, replays telemetry and reconciles prior work. Even with orchestration off by default, never share existing profiles, storage or workspaces. The bundle patch disables its own entry only when it finds an enabled entry with the same package name and a different ID. It is not a safety switch.

## How it works

This describes ordinary routing. The [strict host controls](CONFIG.md#host-only-config-fields) override the ordinary tool and fallback paths, including legacy handoff when a contract is ineligible.

1. **Planning (`planning`, Planner model)**: the session starts on your high-tier Planner with its configured thinking effort. A read-only guard can block mutating file tools and shell writes (`enforceReadOnlyInPlan`).
2. **Handoff (`orchestrator_handoff_to_executor`)**: the Planner submits a concise plan with optional `mode` (`auto`/`inline`/`isolated`/`self`), `targetFiles`, `verifyCommand`, and `replanIf` triggers. Under `auto`, compact scope (`<=4` files, `<2,500` chars, normal context) routes `inline` while larger/high-context scope routes `isolated`; `mode: "self"` lets the Planner execute subjective aesthetic/UI taste or `<=5`-file tweaks directly for that single turn (with a runtime scope guardrail at `5` files / `12` steps).
3. **Execution & Anti-Thrashing Governance (`executing`, Executor model / Isolated Worker)**: the Executor carries out the plan. On a blocker or `Re-plan if:` trigger it calls `orchestrator_handback_to_planner`; after `failoverConsecutiveErrors` consecutive tool errors it auto-fails over to the Planner; on upstream model errors (e.g. HTTP 429), it auto-switches to `fallbackExecutor` if configured (or awaits manual Executor swap); at `compactBeforePlannerTokens`, when `ctx.compaction` is available, it runs host compaction on idle while still on the Executor before returning. Inline runs audit repeated micro-edits (`>=8×` on one file) and 45-step `efficiency_checkpoint` returns; Isolated Workers receive runtime pacing/wrap-up steers (`25`/`40` steps) and a `50`-step hard ceiling (`interruptByUser`).
4. **Checkpoints / Final Review (`planning` or `reviewing`)**: periodic checkpoints (`reviewEverySteps`) return to the Planner. When `finalReview` triggers (`smart` or `always`), if a dedicated `reviewer` route is configured and available, the session enters read-only `reviewing` on the Reviewer model to inspect `git diff`/files and verification evidence (and can hand concrete fixes directly back to Executor via `orchestrator_handoff_to_executor`); otherwise it falls back to Planner. Final review loops are capped at 2 rounds per turn (`maxFinalReviewRounds`) for **both** dedicated Reviewer and Planner self-review. Natural-language `verifyCommand` strings are classified as `criteria-only`, and Isolated `final_review` notices require spot-checking actual workspace diffs/outputs instead of trusting Worker self-reports. Under `smart`, review triggers on handbacks, tool errors, multi-handoff turns, unobserved/failed/unstarted/criteria-only `verifyCommand`, `>= 3` unverified write calls, thrashing/hard-cap, missed/out-of-bounds/test edits, or explicit `review: "required"` on handoff.
5. **Direct Executor (`direct`)**: optional same-session bypass via `/orchestrator exec [once]` or the composer/session UI toggle. It keeps the system prompt and tool admission stable, but cannot guarantee cache hits. Steps count as `single`, outside orchestrated savings. A handback, consecutive errors or a repeated failure loop can return control to `planning`.
6. **Cold restart**: runtime counters are process-local. A persisted `executing`, `reviewing`, or one-shot `direct` (`directOnce`) phase is conservatively reset to `planning` at startup with an audit entry (sticky `direct` remains `direct`).

## Interface reference

- **Composer Pill**: click the **Orchestrator** chip in the chat input bar to configure Planner ↔ Executor ↔ optional Reviewer per session, or open the per-session Side Panel.
- **Per-Session Right Sidebar Panel**: click the **Orchestrator** icon in the conversation top-right header (or open via the right sidebar `+` guide / composer popover) to monitor the active session's phase, toggle Direct Executor mode, hand back to Planner, and inspect its plan, verification evidence, cost breakdown, and timeline.
- **Sidebar Control Center**: **Control Center**, **Impact**, **Sessions & Timeline**, **Models & Pricing** (including per-role × per-model token & cost breakdown tables).
- **Permissions**: Only the host owner can change global settings or model pricing. Session access alone is not sufficient.
- **Slash commands**: `/orchestrator status | usage | on | off | mode <auto|inline|isolated> | stop-worker <workerId> | exec [once] | plan | pair <planner> <executor> [--custom] | planner <model> | executor <model> | fallback <model|off> | reviewer <model|planner|off> | set <role> <model> | models | review <N|off> | final-review <smart|always|off> | compact <120k|off> | slim | brief | export [json|csv] | budget <usd|off> [plannerSteps] | failover <N|off> | approve <on|off> | contract <off|record|on|reconcile> | handback | reset`.
- **Typert RPC methods (12)**: `getCatalog`, `getState`, `updateGlobal`, `updateSession`, `resetSession`, `forceHandback`, `getTelemetry`, `updatePricingOverride`, `stopWorker`, `compactSession`, `generateBrief`, `exportReport`.
- **Owner-only stream data**: existing session and global `getState` replies can include `hostLlmStreamAttempts` and `hostLlmStreamEvents`. These require live, distinct peer and invocation signals and a rechecked owner identity. The quota adds no catalog query or model call; existing pricing logic can still access the catalog on a cold cache.
- Full configuration reference: [CONFIG.md](CONFIG.md).

## Cost model and assumptions (read before trusting the numbers)

The **Impact** panel estimates mixed-model costs from host usage records and prices, then compares them with a hypothetical Planner-only run. Neither figure is a provider invoice or a spending limit.

- **Actually measured** from DSH step usage (`assistant/message` + billed `assistant/attempt` retries + embedded `stream` usage): per-step input / cache-read / cache-write / output tokens, role (`planner`/`executor`/`reviewer`/`single`), model, `byRoleModel` breakdown, logical `stepCount` vs billed `attemptCount`, per-session switch count (parent and isolated workers are analyzed independently without cross-session interleaving), and `switchUncachedTokens`. Counterfactual Executor steps cap output at `1.5×` observed Planner average output (when `>= 3` Planner steps with output exist) and normalize lower Executor cache hits to the Planner's steady-state cache hit.
- **Break-even badge** (computed on the server) models the **round trip** (Planner → Executor cold prefill + Executor → Planner return prefill with 12% Executor delta, reporting warm-cache, cold-cache, and rework-adjusted break-even steps) using **empirical session/global hit-rate, output tokens, and first-pass rate** when telemetry exists, falling back to illustrative defaults (**95% hit, 600 output tokens at 100K context**) otherwise.
- **Orchestration Tax & Cost per Completed Turn**: explicitly breaks out `orchestrationTaxUsd = switchTaxUsd + reviewerUsd + reworkUsd`, and tracks `costPerCompletedTurn = actualUsd / completedTurns` (`null` / blank when `completedTurns === 0`, while USD spend still accumulates normally). `completedTurns` excludes zero-handoff `self` turns and `paused` / `partial` / aborted contract turns (`0, 0, 0`): non-pure-`self` turns that actually enter contract execution require `deliver_done` (`verified`) to increment `completedTurns`, whereas turns on the legacy path (including fallback when `contractMode: "on"` does not activate) count finalized non-`self` executed turns without guaranteeing an external acceptance pass. `impact` exposes both `costPerCompletedTurn` and legacy alias `costPerPassedTurn`, while per-session RPC objects and CSV exports only expose `costPerPassedTurn`, alongside `billingMode` (`api`, `token-plan`, `free`).
- **Contract Mode (`off` | `record` | `on`) & Reconcile**: `contractMode` defaults to `off` (legacy `orchestrator_handoff_to_executor`, disables new contract dispatches immediately when switched to `off`); `record` writes zero-behavior-change observations from the next new task; `on` applies from the next new task and distinguishes the setting from actual contract activation (`evaluateContractEligibility`: requires `enabled` + `planner` + `executor`, `executionMode === 'auto'`, `phase !== 'direct'`, `activeWorkerCount === 0`, `billedInput < autoIsolatedContextTokens`, and `hostCapabilities.contractReady !== false`). Ready sessions that do not meet contract activation criteria fall back to legacy `orchestrator_handoff_to_executor` before activation (a handoff cannot execute while not ready; previously entered sessions may still list legacy tools), whereas an active contract switches submission to `orchestrator_contract` (`submit` / `bind` / `review`), disables the Agent tool `orchestrator_handback_to_planner` during active contract execution (manual `/orchestrator handback` remains available), checks currently recorded session spend against `sessionBudgetUsd > 0` in exact picodollar fixed-point before `submit` dispatch (neither pre-reservation nor a per-request hard cap; step budgets remain soft reminders), pauses non-pending active ledgers on host cold restart (`interrupted_restart`), settles normal in-loop actions (verification repair / same-task adjudication) within the loop, and blocks new dispatches on stalled/leftover unresolved `pendingActionId`s until explicit human `/orchestrator contract reconcile` (run read-only preview first, then pass exact `--task`, `--gen`, and `--action` to `--settle` only when matching terminal evidence exists, or `--abandon` after human inspection of workspace side effects, archiving as `abandoned_unverified` rather than an acceptance pass).
- **Guardrails & WAL Persistence**: step telemetry appends immediately to an append-only JSONL WAL (`telemetry.json.wal.jsonl`) and replays on startup; persisted `activeWorkers` reconcile against `ctx.subagents` on restart; `finalReview` surfaces missed `targetFiles` and modified test files (`Test Integrity Alert`); KV-cache cooling (`>=5m` idle at `>=100K`) and stall loops offer 1-click slimming / clean-slate handoff briefs (`generateBrief`) and JSON/CSV audit exports (`exportReport`).
- **Prefix-matched prices** (e.g. an unlisted `-variant` falling back to a base key) are flagged `approximate: true` so approximate pricing stays distinguishable from exact rates.
- **Per-segment counterfactual baseline**: when the user switches Planner models mid-session, each step is benchmarked against the Planner model active at that point in the session timeline rather than retroactively applying a later model across earlier segments.
- **Unpriced models** are counted as **$0** in both actual and counterfactual. When any model is unpriced the UI shows a warning; edit rates in **Models & Pricing** for a meaningful ROI.
- The built-in price table is a convenience snapshot with no guaranteed update date. The host owner can override rates in the UI or via `updatePricingOverride`.

Historical offload and cache-hit figures are not measurements of `1.0.0` or RC10. Model choice, task shape and rework all affect the estimates.

## Safety boundaries

- The Planning and Final Review (`reviewing`) "read-only guard" is a **prompt constraint plus tool-name / shell-lexical interception** via `tools.guard`. It is **not** a sandbox-level permission lock. `enforceReadOnlyInPlan` can be overridden per session; `blockShellInPlan` is off by default. Verify the effective policy and independent host restrictions for both dedicated Reviewer and Planner review.
- Cold-restart reconciliation does **not** resume interrupted tasks. Selecting an Executor while an older task is archived does not grant write permission. A rejected or cancelled approval is not a handoff.
- In an offline RC6 repair case, an unintended file was written **before** the violation was reported. Another case invalidated approval after the file changed but did not restore the original bytes. Host-enforced write limits and independent snapshots are necessary; monitoring is not prevention or rollback.
- See [LIMITATIONS.md](LIMITATIONS.md) for the full boundary list.
