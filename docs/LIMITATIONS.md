# Limitations and honest boundaries

DSH-Orchestrator routes models inside a single session (`inline`) and optionally spawns lightweight `maxDepth: 1` **Isolated Workers** (`ctx.subagents` `spawn` provider) for heavy execution waves without creating worktrees or an external task ledger. Understand the following boundaries before relying on it.

## Strict file acceptance

### 严格专用模式 / Dedicated strict mode

**以下强锁停和白名单约束仅由 `createOnlyTarget` 启用**，常规模式可通过 `stopTurnOnGuardViolation`（按轮次中止，下一条用户消息恢复）与 `hideDisallowedToolsInPlan`（只读阶段动态隐藏禁用工具）获得轻量防护。`createOnlyTarget` 仅考虑可信空白宿主、单主会话、串行请求、无干扰插件、无外联。须另设文件与进程隔离、只读沙箱和独立审批；该路径不限制读取、搜索及宿主内部 I/O 的范围。

- **P0 · 何时停止。** 对能关联到当前有效批次的自身守卫越界、越界工具名（包括未进入工具守卫的名称）或非法文件意图，同步锁住当前插件生命周期的后续派发，并尽力调用 `agent.cancel({kind: 'hook', …})`。取消失败不解锁；不能追回已启动的操作。更早的参数校验、宿主拦截、审批拒绝或之后的排他创建冲突不一定触发锁停。不能靠人工抢停。
- **何时算留证。** 匹配同一任务、代次和修订的契约成功落账后才有 `workStatus: paused`、`outcome: guard_violation`，保留未决动作供人工核对。`guard_stopped` 即使满数也未完成；缺证或落账失败时数量可能未知，不能据此声称已保存或结算。不得重试、重启续跑或共享账本。
- **P1 · 何时拒绝。** 只继承原生 `read`、`glob`、`grep`、`write`，只在当前 Agent 层按实际角色提供契约；无旧交接、旧催促或子 Agent。规划批次不能借批准取得执行权。检查逐角色实际工具对象、快照、渲染后的提示及上下文，不能只改预设；禁用并移除默认 CUA 和其他额外工具。可见污染在步前拒绝；独立 schema、最终投影或工具历史漂移可能已触发 `step/start`，在流入口才拒绝，不占额度。
- **P2 · 计数。** 两个[宿主参数](CONFIG.md#host-only-config-fields)默认均关闭。所有者可在会话侧栏查共享额度；严格入口先于额度门。只有到达额度门的尝试才按规则计数，不能还原历史请求或证明没有联网。见[升级与回退](UPGRADE.md)。

**Strict-only scope.** Only `createOnlyTarget` enables the plugin-lifetime stop and strict native-only tool restrictions below. Ordinary mode can opt into turn-scoped stops (`stopTurnOnGuardViolation`) and dynamic read-only tool hiding (`hideDisallowedToolsInPlan`). Assume a trusted blank host, one main session, serial requests, no interfering plugins and no external connections. Require independent filesystem and process isolation, a read-only sandbox and separate approvals. The target does not confine reads, searches or internal host I/O.

- **P0 · Stop scope.** For a violation detected by this guard, an off-list name (even before tool guard lookup) or an invalid file intent attributable to the live batch, synchronously lock further dispatch for this plugin lifetime and request `agent.cancel({kind: 'hook', …})`. A failed cancellation does not unlock dispatch. Started effects cannot be recalled. Earlier validation, host or approval refusals and later exclusive-create collisions need not trigger the lock. Human intervention is not a stop mechanism.
- **Evidence.** Only a successful commit for the same task, generation and revision records `workStatus: paused`, `outcome: guard_violation`, preserving pending actions for human inspection. `guard_stopped` is incomplete even at full count. Missing evidence or a failed save can leave counts unknown; do not claim persistence or settlement. No retries, restart-to-resume or shared ledgers.
- **P1 · Refusal point.** Inherit only native `read`, `glob`, `grep`, `write`. Offer a local contract only for the actual Agent role. No legacy handoff, legacy nudges or child Agents. Plan approval cannot grant execution rights to that batch. Verify actual tool identities, snapshots, rendered prompts and contexts for each role. Remove default CUA and all extra tools; editing a preset is insufficient. Visible contamination is rejected before the step; an independent schema or final projection/history drift may be refused only at stream entry after `step/start`, before quota.
- **P2 · Counts.** Both [host controls](CONFIG.md#host-only-config-fields) default to off. The owner can inspect shared quota in the session sidebar. Strict stream checks precede the quota gate. Only attempts reaching the latter are counted there. The data cannot reconstruct historical requests or prove zero network activity. See [upgrade and rollback](UPGRADE.md#english).

### RC9 · 历史实机记录 / Historical live evidence

RC9 在 DSH `0.3.0-rc.4` 上仅一次无命令、仅评审的文件任务中，方案与排他创建分别获批。同一修订结算为 `done` / `verified`，无未决动作；进度卡与 `/orchestrator status` 均为 `3/3` 已完成。但第 8 步 `cua_run_code` 被守卫拒绝、未执行且无副作用后，仅 12 毫秒就自动进入第 9 步，未另获批准。负责人只接受该次例外，不追认合规。10 个模型步骤不是请求数。当时无只读额度查询，未观察到超限拦截不代表未超限。实际额度使用、适配器尝试、HTTP 请求数、费用及币种均未知，不能填零或发真实请求探测。

In one reviewer-only RC9 file task without commands on DSH `0.3.0-rc.4`, the plan and exclusive creation were approved separately. The same revision settled as `done` / `verified` with no pending action. The card and `/orchestrator status` both showed `3/3` completed. At step 8 the guard denied `cua_run_code` before execution, without side effects. Step 9 started automatically just 12 ms later without further approval. The owner accepted that exception once, not as compliance. Ten model steps were not a request count. RC9 lacked read-only quota reporting; no observed refusal did not prove the limit was respected. Actual quota use, adapter attempts, HTTP requests, charges and currency remain unknown, not zero. Never probe with a live request.

## Planning & Final Review read-only is a soft guard

The following ordinary-mode behaviors do not override dedicated strict restrictions.

- It is a **prompt constraint plus `tools.guard` interception** of mutating tool names, tool metadata, and structural shell segment scanning (redirection, flow/grouping unwrapping such as `if`/`for`/`(...)`/`{...}`, transparent wrappers `env`/`command`/`nohup`/`timeout`, recursive `bash -c`/`sh -c`/`eval`/`xargs`/`find -exec`, pipe-to-shell, command substitution `$(...)`/backticks, inline Python/Node/Ruby/Perl writes, PowerShell cmdlets/aliases, plus a strict read-only shell command allow-list and fail-closed unparseable shell argument handling) during both `planning` and `reviewing`.
- It is **not** a sandbox permission lock. `blockShellInPlan` is off by default; with it off, read-only shell commands on the allow-list are permitted. Shell variable indirection (`$CMD`) and arbitrary external scripts (`python3 script.py`) remain outside static analysis.
- **Planner Self-Execute (`mode: "self"`)**: unlocks mutating file/shell tools for that single `planning` turn only (while still blocking `compress`, `orchestrator_handback_to_planner`, and respecting explicit `blockShellInPlan: true`), resets automatically at turn end or handoff, and emits a one-time runtime scope notice if edits exceed `5` files or `12` steps. This too is a soft guardrail, not a hard sandbox lock.
- Do not treat this as a security boundary for untrusted content. The guard is about *focus and cost*, not isolation.

## Cost quantification is partly estimated

- Actual token usage and `byRoleModel` breakdown are measured from DSH step events; the counterfactual Planner-only baseline is **estimated** (same-trajectory input volume, steady-state cache ratio applied to switch steps and low-hit Executor steps, 98% cap / 90% fallback, Executor counterfactual output capped at `1.5×` observed Planner average output when `>= 3` Planner steps exist, evaluated against the session's current `planner` route) and does not account for step-count inflation or reduction across models. Direct-mode `single` steps are excluded from orchestrated savings.
- **No tool-exit silent logic catch without tests**: `smart` final review catches missed/failed `verifyCommand` and `>= 3` unverified file writes, but 1–2 small edits without a `verifyCommand` still rely on Executor accuracy unless `review: "required"` or `finalReview: "always"` is set.
- Unpriced models count as **$0** in display/analytics (with explicit `unpricedModels` warnings, including `'unknown'` when usage arrives without a model route); under `contractMode: "on"` with `sessionBudgetUsd > 0`, unpriced/invalid-precision steps fail closed and pause paid `orchestrator_contract submit` dispatch. When historical steps have been pruned into `prunedBuckets`, full-session counterfactual `savedUsd`/`savedPct` are withheld (`null`) because sequence-dependent cache trajectories are no longer retained. Set custom rates for any non-standard model.
- **Verification boundaries (`v1.1.4`)**: Automated suites run on Ubuntu, macOS 26 Intel, and Windows CI with mock hosts; desktop UI keyboard accessibility and EN/ZH alert localization are verified in a local WebView harness; **physical Windows desktop `pwsh` UI E2E and live paid model benchmark comparisons proving orchestration ROI remain unverified and are scheduled for `v1.2.0`**.
- The break-even badge uses measured session/global cache hit rates, output tokens, and first-pass rates when available, falling back to illustrative defaults (95% hit, 600 output at 100K context) when telemetry is sparse. It remains an estimate of future steps.
- Pricing table entries are a convenience snapshot without a guaranteed refresh date.
- See [DETAIL.md](DETAIL.md#cost-model-and-assumptions-read-before-trusting-the-numbers) for the full model.

## Cold restart and persistence

- Global/session settings and history are JSON files with atomic writes, serialized per-session RPC mutations, corrupt-file `.corrupt-<ts>` backups, future-version write protection, and caps (200 sessions / 50 history entries). Failed persistence writes propagate errors to RPC callers and roll back the in-memory mutation instead of silently succeeding.
- Single-session RPCs (`getState(sessionId)`, `getTelemetry(sessionId)`, `updateSession`, `resetSession`, `forceHandback`, `stopWorker`) validate session IDs and check access for the current invocation. Global lists and impact totals are filtered by session access.
- Only the host owner can change global settings (`updateGlobal`) or model pricing (`updatePricingOverride`). A session grant is not sufficient. This restriction does not establish safety for a multi-account Gateway or a [rollback to 0.9.1](UPGRADE.md#english).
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

- `contractMode` defaults to `"off"`. `"record"` captures shadow contract snapshots without changing legacy handoff/handback routing; `"on"` routes eligible `self` / `inline` turns through `orchestrator_contract` (`submit` / `bind` / `escalate` / `review`) while remaining an opt-in workflow guardrail, not an OS sandbox or security boundary.
- Command checks and `verifyCommand` need a supported shell, even before binding. Without one, or if Planning forbids shell use for `self`, infeasible checks are rejected, not silently removed. If execution is blocked after dispatch, missing evidence cannot count as success. Reconcile any earlier pending action before resubmitting.
- `writeTargets` enforcement is an in-process contract boundary (`out_of_bounds` freezes and escalates instead of accepting unverified scope drift), not an OS filesystem isolation lock.
- Isolated workers (`mode: "isolated"`), direct mode, and explicit `/orchestrator off` remain on their documented legacy paths (see [CONFIG.md](CONFIG.md)).
- Single-use plans are runner- and platform-specific. Support for a plain foreground Jest coverage script does not extend to arbitrary nested commands or concurrent writers. Check the exact shell, arguments and output paths before approving. An explicit report path is not permission to overwrite existing reports or to add an entire report tree.
- **Late binding:** If a single `after` check was submitted without a command, the supported Jest planner expects plain `npm test` at binding time. Supplying `--coverageDirectory` and `--cacheDirectory` at that point can produce “No safe final test plan.” No test ran. If output locations are flexible, submit a new contract and review the generated plan. If the command or paths are mandatory, preserve those constraints and ask the user before changing them. Do not run a fallback command.
- **Windows and pytest:** Windows Standard `pwsh`-only check planning and idempotent POSIX/Windows `pytest` isolation are covered by simulated `win32` automated tests; live Windows host end-to-end verification remains separately scoped. Do not rely on runtime rewriting inside `tools/execute` because DSH deep-freezes tool arguments.
- In eligible `auto` or `inline` contract sessions, a recognized instruction to keep the command literal or add no arguments prevents changed plans at submission and late binding. Recognition covers common English and Chinese phrasing, not all natural language. A scope decision is not command approval. Pending, refused or expired plans do not grant a fallback shell command in the same task. After an ordinary refusal, a fresh confirmed and durably bound plan is required. Change an explicit command constraint in a new user request, not in generated plan prose.
- Artifact checks read local project metadata and selected report bytes. They are not a transactional file monitor. A detected violation or insufficient evidence blocks verification; neither undoes writes. `off` and `record` do not remove side effects of the original command. Local initialization and bookkeeping may still write files. See [upgrade and rollback](UPGRADE.md#english).

## Compatibility

- Requires DSH `>=0.2.2-rc.2 <0.5.0-0` and Node.js `>=22` (declared in `engines`). Hosts outside that range are refused by DSH at install/startup.
- Activation also requires `remoteAccess`. The declared ranges do not establish support for the two optional host controls on older hosts.
- `@deepseek-ai/dsh-llm` (`>=0.2.2-rc.2 <0.5.0-0 || 0.4.0-rc.1`) is an optional peer for ordinary use, **required in strict mode**. Verify the exact same module instance as the Agent loop, not just a matching version. A missing `isAgentLoopRequest` rejects before the step. A second copy can fail to recognize the loop's frozen request until stream entry. Never forge the marker or bypass either check.
- Isolated Worker mode (`executionMode: 'isolated'` or `auto` isolated handoffs) requires the host `ctx.subagents` service with a registered `spawn` provider; if unavailable, the controller falls back cleanly to `inline` same-session execution.
- Native pre-return idle compaction requires the host `ctx.compaction` service (resolved dynamically via `ctx.get('compaction')`). Availability of both host services is surfaced in the Control Center and right sidebar.
- The plugin uses `@deepseek-ai/cordis` (`>=4.1.0 <5.0.0`), `@deepseek-ai/dsh-tools` (`>=0.2.2-rc.2 <0.5.0-0 || 0.4.0-rc.1`), `@deepseek-ai/dsh-typert-protocol` (`>=0.2.2-rc.2 <0.5.0-0 || 0.4.0-rc.1`), and `@deepseek-ai/schemastery` (`>=3.19.0 <4.0.0`); an upstream breaking change to the typert remote protocol or tool schema surface would require a plugin update.
