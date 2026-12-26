# DSH-Orchestrator (v1.2.0-alpha.2)

为同一个 DSH 会话分配规划者、执行者和可选的终审模型。你可以按任务切换直连或编排，查看检查证据、交接记录和费用估算。

Assign models to planning, execution and optional final review in one DSH session. Switch between direct execution and orchestration, inspect verification evidence and handoffs, and compare estimated costs.

[安装 / Install](INSTALL.md) · [快速上手](../README.md#快速上手) · [Quick start](../README_en.md#quick-start) · [命令 / Commands](#commands) · [配置 / Settings](CONFIG.md) · [升级 / Upgrade](UPGRADE.md)

## 界面与权限 · Interface and permissions

| 入口 / Surface | 用途 / What to look for |
| --- | --- |
| 输入框 / Composer | **Orchestrator**：选择当前会话的模型和思考强度，开关编排。Choose session models and reasoning effort, or toggle orchestration. |
| 会话侧栏 / Session sidebar | 当前阶段、任务进度、未决动作、Worker、检查与成本。Inspect the current phase, task progress, pending actions, Workers, evidence and costs. |
| Control Center | 默认模型、交接策略、宿主能力和存储状态。Set defaults and inspect host capabilities and storage health. |
| Impact · Sessions & Timeline | 查看角色用量、模型切换、交接记录及费用估算。Inspect usage by role, model switches, handoffs and estimates. |
| Models & Pricing | 核对模型及参考费率。Check model availability and rates. |

只有宿主所有者可以修改全局设置和价格。会话访问权不等于宿主所有权。安装需要 `remoteAccess`，加载时可能读取存储、回放遥测日志并核对未完成的工作。

Only the host owner can change global settings or prices. Session access is not ownership. Activation requires `remoteAccess` and can load saved state, replay telemetry and reconcile previous work.

## Commands

以下均为 **DSH 会话命令**，每条以 `/orchestrator` 开头，例如 `/orchestrator mode inline`。尖括号表示需要替换的参数，方括号表示可选参数。

Send these in **DSH chat** with the `/orchestrator` prefix, e.g. `/orchestrator mode inline`. Replace angle-bracket placeholders; square brackets mark optional arguments.

| 子命令 / Subcommand | 作用 / Effect |
| --- | --- |
| `help` · `status` | 查看命令或当前会话的路由、阶段、进度和策略。Show help or inspect routes, phase, progress and policies. |
| `on` · `off` | 开关本会话的编排。关闭时请求停止运行中的 Worker。Enable or disable orchestration; disabling requests a stop for active Workers. |
| `models` · `pair <planner> <executor>` | 列出模型；配对成功即开启本会话。List models; a successful pair enables this session. |
| `planner <route> [effort]` · `executor <route> [effort]` | 指定规划者或执行者。Set either model and optional reasoning effort. |
| `fallback <route\|off> [effort]` | 设置上游报错时可尝试的备用执行者。Configure a backup Executor for upstream errors. |
| `reviewer <route\|planner\|off> [effort]` | 指定终审模型；`off` 恢复由规划者终审。Set a dedicated Reviewer; `off` reverts to the Planner, not disabled review. |
| `set <role> <route> [effort]` | 按角色设置模型的另一种写法。Alternative form for setting an individual role. |
| `mode <auto\|inline\|isolated>` | 选择自动、同会话或隔离 Worker。Select automatic routing, same-session execution or isolated Workers. |
| `exec [once]` · `plan` | 直连执行者（`once` 仅下一轮），或恢复规划。Use Direct mode for one or more turns, or return to planning. |
| `handback` · `stop-worker <workerId>` | 手动交回规划者或请求停止指定 Worker。Hand back to the Planner or request a Worker stop. |
| `review <N\|off>` · `final-review <smart\|always\|off>` | 分别设置周期检查与终审策略。Set periodic checkpoints and final review separately. |
| `failover <N\|off>` | 执行者连续工具报错后交回规划者。Return to the Planner after consecutive tool errors. |
| `approve <on\|off>` | 交接前请求用户确认方案。Ask for plan approval before handoff. |
| `guard-stop <on\|off>` · `hide-plan-tools <on\|off>` | 常规模式下按轮中止违规操作，或在规划与终审时隐藏禁用工具。Stop a guarded turn or hide disallowed planning/review tools. |
| `contract <off\|record\|on>` · `contract reconcile` | 选择契约模式或只读预览未决动作。Set contract mode or preview unresolved actions. |
| `quota [status\|recover --confirm [--used N] <reason>]` | 仅宿主 Owner：查看或按审计原因恢复锁定的宿主请求额度账本（保留历史已用次数）。Host owner only: inspect or recover a locked host quota ledger while preserving historical usage. |
| `compact <threshold\|off>` · `slim` | 设置压缩阈值（如 `120k`）或请求宿主压缩，可能排队。Set a pre-return threshold or request compaction; host support is required and requests may queue. |
| `brief` | 生成新会话可用的交接摘要。Generate a handoff brief for a fresh session. |
| `budget <usd\|off> [plannerSteps]` | 设置会话预算提醒。Set soft USD and optional Planner-step budgets. |
| `usage` · `export [json\|csv]` | 查看用量或预览报告（最多 4,000 字符），完整报告请从界面导出。Inspect usage or preview up to 4,000 characters in chat. Use the UI for a full export. |
| `reset` | 清除会话覆盖项，恢复全局默认值。Clear session overrides and return to global defaults. |

模型路由优先使用 `provider/model`。`--custom` 表示明确接受未列出或未核实的模型 ID，不保证模型可用。Use `provider/model` routes. On model-setting commands `--custom` accepts an unknown or unverified ID; it does not establish availability.

## How it works

- **Planning and execution.** In ordinary mode the Planner can call `orchestrator_handoff_to_executor` with a plan, target files, verification command and re-planning conditions. `auto` considers scope and context. `inline` shares the current conversation. `isolated` uses `spawn` with a separate context, **not** a separate filesystem. The per-handoff `self` path lets the Planner do the work itself.
- **Recovery.** A blocker can trigger `orchestrator_handback_to_planner`. Consecutive tool errors can return control to the Planner, while upstream model errors can trigger a switch to the configured fallback Executor. A switch can fail. Check the current route and actual side effects before retrying.
- **Final review.** The default `smart` policy considers signals such as tool errors, missed checks, scope drift and repeated handoffs. A dedicated Reviewer is optional; otherwise the Planner reviews. A supplied `verifyCommand` alone is not evidence that it ran. Inspect the command outcome and the resulting files.
- **Direct mode.** The Executor handles the turn directly and can escalate to planning. Direct steps count as `single`, outside orchestration savings. Switching models can still cause cache misses.
- **Restart.** Saved execution and review phases and one-shot Direct mode return to planning on startup. Sticky Direct mode is retained. Reconciliation does not automatically resume an interrupted task.

## 契约与对账 · Contracts and reconciliation

`contractMode` 默认 `off`，关闭时立即阻止新契约派发。`record` 从下一项新任务起只记录观察结果。`on` 适用于符合条件的 `auto` 和 `inline` 会话；配置为开启不代表契约已生效。`inline` 契约固定交给执行者，`auto` 可以选择 `self`。核对[任务进度](TASK-PROGRESS.zh.md)和实际交付物。

`contractMode` defaults to `off`, which blocks new contract dispatches immediately. `record` adds observations only. `on` takes effect from the next new task in [eligible sessions](CONFIG.md#saving-and-effect). An `inline` contract assigns the Executor; `auto` may select `self`. Direct mode and isolated Workers are not contract execution paths. Ordinary sessions can fall back to legacy handoff before activation; dedicated strict hosts cannot.

- `orchestrator_contract` exposes `submit`, `bind`, `escalate` or `review` according to role and phase. The Executor cannot review its own delivery. A machine-verified change needs evidence after the change; a baseline alone is insufficient. A human confirmation is not replaced by model review.
- For a reviewer-verified file, `deliverAt` must match a specific relative path in `writeTargets`. After a return for changes, revise the original file and obtain fresh review. Approval does not guarantee settlement or roll back later changes.
- An unresolved `pendingActionId` can block dispatch. Preview `/orchestrator contract reconcile` **without options** first. Compare task, generation, action, revision and actual side effects. Use the exact `--task`, `--gen` and `--action` from that preview. `--settle` requires matching terminal evidence. `--abandon` requires manual inspection and archives the action as `abandoned_unverified`, not a pass. [Task Progress](TASK-PROGRESS.en.md)

## Cost model and assumptions (read before trusting the numbers)

**Impact** compares two estimates, not two observed runs. It prices reported token usage, including available billed retries and Worker activity, against model rates. It then estimates what the same trajectory would have cost on the Planner. A different model could take a different number of steps.

- **Usage and prices:** Logical steps and billed attempts differ. Check input, cache reads/writes and output by role and model. An `approximate` rate is a prefix match. Unpriced steps can display as `$0`; do not infer savings until rates are complete. Owners can set overrides under **Models & Pricing**.
- **Switches:** Cold prefill, Reviewer calls and rework contribute to overhead. The break-even estimate uses observed cache hits, output and first-pass rates where available, otherwise illustrative assumptions. It is not a promised return.
- **Planner baseline:** Each segment uses the Planner active at the time. The estimate normalizes low cache hits and caps counterfactual Executor output at 1.5 times average Planner output when at least three Planner steps have output. Direct steps do not count toward orchestration savings.
- **Completed turns:** `costPerCompletedTurn` divides total estimated spend by `completedTurns`. With no completed turns the ratio is blank or `null`, not zero. Pure zero-handoff `self` turns and paused, partial or aborted contract turns do not count. Contract execution requires verified settlement; ordinary finalized execution does not prove independent acceptance. Per-session reports and CSV use the legacy name `costPerPassedTurn`.
- **Budgets:** Session thresholds warn rather than cap every request. With a positive USD budget, contract submission additionally checks recorded spend before dispatch. It does not reserve future costs. [Host attempt limits](CONFIG.md#reading-the-host-limit) count a different unit.

## Safety boundaries

方案审批不授予文件或命令权限。普通模式的只读守卫不是沙箱；拦截或中止不会撤销已发生的操作。严格模式下 `guard_stopped` 即使满数也未完成。先核实实物与未决动作，不自动重试。

Plan approval does not grant file or shell access. Ordinary planning and review guards are not an OS sandbox. Dedicated `createOnlyTarget` mode requires a trusted isolated host and separate approvals. A guard stop is incomplete even at full count; do not retry automatically. See [strict host settings](CONFIG.md#dedicated-strict-mode) and [known limitations](LIMITATIONS.md#strict-file-acceptance).
