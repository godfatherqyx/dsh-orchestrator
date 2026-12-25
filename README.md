<p align="center">
  <strong>简体中文</strong> · <a href="./README_en.md">English</a>
</p>

<h1 align="center">DSH-Orchestrator</h1>

<p align="center">
  在 DeepSeek Harness (DSH) 中分配规划、执行与终审模型，按会话查看交付进度、验证证据与费用估算。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-3b82f6?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-10b981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/License-MIT-8b5cf6?style=flat-square" alt="MIT License" />
  <img id="Version-1.1.2" src="https://img.shields.io/badge/Version-1.1.2-3b82f6?style=flat-square" alt="Version 1.1.2" />
</p>

---

> **`dsh-orchestrator v1.1.2` 已发布。** 铆定[项目目标与取舍原则](docs/strategy/PROJECT-GOALS.zh.md)，并完成 [v1.1.1 评审附录 A](docs/strategy/Review-v1.1.1.zh.md) 的四组修复：变更任务禁止仅凭 `before` 基线结案并收紧完成摘要表述、修复严格模式首步初始化顺序与返回规划前工具快照同步、统一检查计划与回执命令身份（含模拟 Windows 仅 `pwsh` 路径与 POSIX/Windows `pytest` 幂等隔离）、拆分宿主额度 `writeFault` 锁与用量计数并修复动态调限后的侧栏显示。[变更日志](CHANGELOG.md) · [安装指南](docs/INSTALL.md) · [配置参考](docs/CONFIG.md)

## 快速上手

以下为另获准加载后的常规用法，不是严格宿主配置或实测步骤。斜杠命令在 DSH 会话输入框使用，不在终端运行。

1. 在新会话打开输入框的 **Orchestrator**，从已配置的模型中分别选择规划者和执行者，确认思考强度。宿主须提供 `remoteAccess`；只有宿主所有者能修改全局设置或价格。
2. 输入 `/orchestrator on`，再用 `/orchestrator status` 核对路由和模式。启用编排不会自动启用契约，`contractMode` 默认 `off`。
3. 如需逐项核验，可在控制中心、输入框弹窗、右侧边栏直接切换契约模式，或依次使用 `/orchestrator mode auto`（或 `inline`）、`/orchestrator approve on`、`/orchestrator contract on`。在下一项新任务中确认规划者实际提交了契约；审批方案不等于授权写文件或运行命令。
4. 示例：“把这段通知压缩成两句，保留两个时间点，只返回正文，不改文件。”附上通知，核对方案与结果。对照右侧[任务进度](docs/TASK-PROGRESS.zh.md)和 `/orchestrator status`；有未决动作先用 `/orchestrator contract reconcile` 只读核对，不要重发。

## 模型分工与执行路径

普通交接可在同一会话执行（`inline`），也可通过 `spawn` 交给隔离 Worker（`isolated`，默认最多并行 3 路）。契约路径适用于符合条件的 `auto` 或 `inline` 会话（`inline` 下固定由执行者承接，不走 `self`），不覆盖直连和隔离 Worker。下文常规功能和旧交接均不扩大严格专用宿主的权限。

| 阶段 / 角色 | 角色定位 | 权限与能力 | 典型模型搭配 |
| :--- | :--- | :--- | :--- |
| **Planning** | 旗舰规划者 | 启用结构化白名单只读守卫（命令解包、管道拦截与不可解析参数 Fail-Closed），专注读码调研、制定结构化方案与交接契约 | Claude Opus / GPT-6.2 / Gemini Pro / Qwen Max |
| **Execution（`Inline` / `Isolated Workers`）** | 执行者 | 仅使用宿主允许的工具。隔离 Worker 支持 `targetFiles` 冲突检查与 `resumeWorkerId` 返工，隔离上下文不等于隔离文件系统 | DeepSeek Flash / Qwen Coder / Gemini Flash |
| **Fallback Executor（可选备用执行者）** | 故障无缝接替 | 主 Executor 遭遇 429 限流或上游报错时自动切换续跑，并支持执行中途平滑换模恢复 | 同档位备用快速模型 |
| **Final Review（可选独立 Reviewer）** | 严谨代码审查者 | 默认沿用 Planner，也可单独指定 Reviewer 在只读 `reviewing` 阶段核查 `git diff`、越界写入与真实前台 Bash 退出码（`tools/post-execute`）；Planner 自审与独立 Reviewer 均受 `maxFinalReviewRounds`（默认 2 轮）上限约束 | 沿用 Planner 或 GPT Codex / Claude Opus |
| **Handback & Checkpoint** | 自动回退与检查点 | 遇到 `Re-plan if:`、连续工具报错熔断或每 N 步自动切回 Planner 复核 | 自动状态机 + 工具拦截 |

### 工作流架构

```mermaid
flowchart LR
    U["用户发起请求"] --> P["Planner（只读守卫）"]
    P -->|"Inline 交接"| E["Inline Executor（同会话）"]
    P -->|"普通交接 (spawn)"| W["Isolated Workers（独立上下文）"]
    E -->|"429 / 错误自动切换"| F["Fallback Executor"]
    F --> E
    E -->|"阻塞 / 熔断 / 每 N 步"| P
    E -->|"交付后按策略终审"| R["Final Review（Planner / 独立 Reviewer）"]
    W -->|"完成并回传摘要"| R
    R -->|"仍需人工确认"| H["等待人工确认"]
    R -->|"所有要求满足并结算"| D["已完成"]
    R -->|"发现明确缺陷（最多 2 轮）"| E
    R -->|"resumeWorkerId 热缓存返工"| W
```

---

## 实测基准（Benchmark, `v0.8.6`）

我们在独立开源基准仓库 [dsh-orchestrator-benchmark](https://github.com/godfatherqyx/dsh-orchestrator-benchmark) 中对 `DSH-Orchestrator v0.8.6`（`deeeb1e`）完成了 **5 场 `n = 3` 重复实验（共 396 条有效评分记录）**：
- **Dev 集（12 题 × 3 轮）**：`click`、`ky`、`commander.js` 真实 GitHub PR（10 道 Core 单轮含 `T07`/`T08` 三人盲评 + 2 道 Extension 多轮/高上下文 `E01`/`E02`）。
- **Held-out 盲测集（6 题 × 3 轮）**：全新 MIT 仓库 `blinker`、`clsx`、`supports-color`，并引入 **D1/D2「小模型先试、公开检查失败再升级旗舰」**真实对照（一阶段 `10m / $1` 或 `14m / $1`，总上限 `25m / $4`）。

### Dev Core Track 汇总（10 题 × 3 轮 = 30 次/臂，`v0.8.6`）

| 模型组合（Planner + Executor） | 通过率 (A / B / C) | 10 题均价和 USD (A / B / C) | 单通过成本 \$/pass (A / B / C) | C 相对 A 省费 | 旗舰步数节省 | C 平均返工 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`gpt-6.2-sol` + `gpt-6-luna`** | **80% / 53% / 80%** | $3.95 / $0.16 / **$2.34** | $0.493 / $0.030 / **$0.292** | **41%** | **68%** | `0.33` |
| **`gpt-6.2-astra` + `gpt-6-luna`** \* | 80% / 53%\* / 70% | $9.09 / $0.16\* / $7.26 | $1.136 / $0.030\* / $1.038 | **20%** | **79%** | `0.03` |
| **`gpt-6.2-sol` + `deepseek-v4.1-flash`** \* | 80%\* / **93%** / 80% | $3.95\* / **$1.25** / $2.95 | $0.493\* / **$0.134** / $0.368 | **25%** | **70%** | `0.10` |

> \* **复用与渠道透明度说明**：Dev G3 复用 Dev G2 的 Arm B（`gpt-6-luna`）；Dev G4 复用 Dev G2 的 Arm A（`gpt-6.2-sol`），其 `workbuddy` DS 通道累计另有 25 次 Core `harness_error`（计入重试成本后 B/C 全尝试 `$/pass` 为 `$0.138` / `$0.427`）。在 `T07`/`T08` 盲评质量分上，C 组均值（`4.33–4.87`）持续高于 B 组单跑（`3.47–4.53`）。

### Held-out 盲测汇总（6 道新仓库题 × 3 轮 = 18 次/臂，含 D1/D2 升级对照）

| 实验组（1 阶段截点） | 通过率 (A / B / C / D1 / D2) | \$/pass (A / B / C / D1 / D2) | P90 耗时 (A / B / C / D2) | 关键结论 |
| :--- | :---: | :---: | :---: | :--- |
| **G2 `Sol + Luna`** (`10m/$1`) | **94%** / 83% / **94%** / 83% / 83% | $0.115 / **$0.007** / $0.089 / $0.007 / $0.007 | 235s / 257s / 411s / 281s | `H05` 兼容+文档题上 `Luna` 被公开门控误放（3/3 `false-pass`），**`Arm C` 救回 100% 且比 A 省 23% 费用、44% 步数** |
| **G4 `Sol + DS Flash`** (`14m/$1`, `qwen-token-plan-cn`) | 94%\* / **100% / 100%** / – / **100%** | $0.115\* / **$0.024** / $0.095 / – / **$0.025** | 235s / **132s** / 172s / 137s | 稳定低延迟通道下 `DS Flash` 本身 18/18 全过，**`B`/`D2` 比 `C` 便宜 ~4× 且 P90 更快** |

### 实测结论与适用边界

- **何时用编排（`Arm C`）最值**：当廉价 Executor 存在明显能力短板、或复杂任务（兼容性/多产物/文档）容易绕过本地轻量测试时（如 `Sol + Luna`），`Arm C` 能在保住旗舰通过率（Dev `80%`、Held-out `94%`）的同时**省费 23%–41%、省旗舰步数 44%–68%**。
- **何时用小模型直跑 / 失败再升级（`Direct / D2`）**：当廉价模型本身能力已很强且路由稳定时（如 `qwen-token-plan-cn` 下的 `DeepSeek-V4.1-Flash`），先让小模型直跑、失败再升级远比开局就用旗舰规划更省钱（`$0.024–$0.025/pass` vs `$0.095/pass`）且更快；可在插件中直接配合 `/orchestrator exec` 使用。
- **升级 Planner 未必更划算**：将 `Luna` 的 Planner 从 `Sol` 升至 `Astra6.2` 后，虽然步数进一步压低（`79%`），但通过率反而由 `80%` 降至 `70%`、单通过成本升至 `$1.038`。
- **详细数据**：完整中英文逐题报告与协议冻结清单见 [report-v086-summary.zh.md](https://github.com/godfatherqyx/dsh-orchestrator-benchmark/blob/main/docs/report-v086-summary.zh.md)。
- **历史基线边界**：上述 `396` 条跑批数据采集自 **`v0.8.6`（`deeeb1e`，`engines.dsh` 声明范围为 `<0.3.0-0`、不含 `contractMode`）**，仅代表历史旧版表现，不代表 `v0.9.0` 在 `contractMode: off / record / on` 或 DSH `0.3.0-rc.2` 下的实测结果。

---

## 核心功能一览

### 1. 控制中心与思考强度选择

- **三步新手引导、一键场景预设与执行模式卡片**：首次打开提供 3 步引导与「一键套用推荐组合」，内置 3 套场景预设（`日常省钱均衡（推荐）` / `大工程多波次重构` / `高可靠严审模式`）、`Auto / Inline / Isolated` 执行模式卡片（含 `maxParallelWorkers`），以及实时**宿主能力健康条**（检测 `ctx.compaction` 空闲压缩与 `ctx.subagents` + `spawn` 隔离 Worker 可用性）与存储健康告警（损坏文件自动备份提示 / 新版本拒覆写保护）。
- **四角色路由、思考强度与往返回本测算**：分别为 **Planner**、**Executor**、可选 **Fallback Executor** 与可选 **Reviewer**（仅在 Final Review 阶段启用，默认沿用 Planner）选择任意已注册供应商的模型与 **思考强度**，由服务端权威计算**价差倍数与往返回本步数**（同时呈现热返回与冷返回回本步数，价差 `<3×` 时自动给出按量 API 收益预警）。
- **底部输入框快捷弹窗 & 会话右侧边栏**：无需离开对话界面，点击聊天框左下角 **Orchestrator** 胶囊即可切换开启状态、模型组合与思考强度；点击会话右上角顶栏 **Orchestrator 图标**、右侧栏 `+` 引导页或弹窗底部「侧边面板」，即可在右侧停靠/浮窗中查看下轮预测（Next-turn forecast）、`200K+` 切模税提醒、实时 **Isolated Worker 卡片**（状态、已改文件、一键停止）、直连切换、交接计划、单会话成本明细与时间线。
- **同会话直连模式（Direct Executor）**：日常在同一会话里穿插简单修改或问答时，可通过 `/orchestrator exec`（常驻）或 `/orchestrator exec once`（仅下一轮）直接由 Executor 承接；**零提示词前缀改动、零上下文注入、不打断 KV Cache**，记入 `Single`（不计入编排节省），卡住时支持手动/自动升级回 Planner。
- **策略与安全护栏**：支持配置连续工具报错自动熔断（`failoverConsecutiveErrors`，默认连续 3 次报错自动交回 Planner 止损）、每 `N` 步自动复核（`reviewEverySteps`）、智能按需终审（`finalReview: smart / always / off`，覆盖报错、回交、多次交接、未跑/失败的 `verifyCommand`、`tools/post-execute` 捕获的前台 Bash 非零退出码、越界写入 `targetFiles` 之外的改动、未配验收命令时的 `>= 3` 次写入改动及 `review: "required"`）、原生宿主空闲预压缩（`ctx.compaction.compactNow`，`compactBeforePlannerTokens` 默认 `120K`、非零下限 `20K`，带超时与轮次/配置防陈旧保护）、结构化白名单只读规划守卫（`enforceReadOnlyInPlan`）以及交接前人工确认（`requireUserApproval`）。
- **分角色 × 分模型 Token 与成本明细**：Impact 与 Sessions 详情页（以及 `/orchestrator usage`）均按 `Planner / Executor / Reviewer / Single` 展开每个实际使用模型的步数、输入构成（未命中/读缓存/写缓存）、输出、命中率与费用。

---

### 2. 效果量化与成本节省（Impact）

**Impact** 根据宿主用量记录和模型价格估算费用，再与假设全程使用规划者的成本比较。估算值不是上游账单。

| 指标 | 说明 |
| :--- | :--- |
| **估算净节省（Est. Net Savings）** | 实际混合花费全额计入所有冷启动成本；反事实基准与 **Switch Tax** 为**估算值**（按同轨迹消费换算全程 Planner 单价，含同模型稳态缓存比例还原，上限 `98%`、无同模型样本时默认 `90%`；未计入不同模型能力差异导致的步数增减），Direct 模式 `Single` 步骤不计入编排节省 |
| **父子会话归并 & 重试精确计费** | 自动将 Isolated Worker 子会话的步数、缓存命中与费用归并入父会话与全局统计；同时合并 `assistant/attempt` 计费重试与流式用量，并严格区分逻辑步数（`stepCount`）与重试次数（`attemptCount`） |
| **执行卸载率（Step Offload Rate）** | 统计由低成本 Executor 承担的步骤占比（典型经验范围 70%–95%，非保证值） |
| **全量 / 稳态 / 切换缓存三指标** | 主数字展示真实**全量缓存命中率**（Overall），并按**单会话维度**（不跨会话混算）拆出**同模型（含思考强度）连续稳态命中率**（Steady）与**切换首步命中率 / 切换次数 / 消耗未缓存 Token**（Switch S1） |
| **分角色 × 分模型 Token 与成本明细** | 可视化展示各角色 `Cache Read` / `Uncached Input` / `Cache Write` / `Output` 构成，并按 `Planner / Executor / Reviewer / Single` × `provider/model` 展开步数、输入组成、命中率与费用（同模型不同思考强度合并一行并附 effort 标签） |
| **编排税 & 单完成轮次成本** | 显式拆出 `Orchestration Tax`（切换税 + Reviewer + 返工开销）与 `Cost / Completed Turn`（按 `actualUsd / completedTurns` 计算，`completedTurns === 0` 时为 `null`/空；`impact` 同时返回 `costPerCompletedTurn` 与旧兼容别名 `costPerPassedTurn`，单会话对象与 CSV 仅输出 `costPerPassedTurn`），并支持 `billingMode`（`api` / `token-plan` / `free`）订阅视角与实测模型对 **战绩榜（Track Record）** |
| **首过率与质量告警** | 统计多轮交互中的 Executor 首过率（First-Pass Rate）与自动熔断次数；低于 70%、存在未定价模型或仅靠前缀模糊匹配估算的模型（`approximate`）时主动告警 |

---

### 3. 会话与时间线检视（Sessions & Timeline）

采用 **Master-Detail** 分栏架构，清晰追踪每一次状态流转与单步开销：

- **左侧会话列表**：支持按会话 ID、计划摘要或模型路由搜索过滤，一目了然查看当前阶段徽章（`planning` / `executing` / `reviewing` / `direct` / `off`）、步数（含已归并的子 Worker 步数）与节省金额；无缓存采样数据的会话明确显示 `—`。
- **分角色 × 分模型明细表 & 单步瀑布图**：完整列出本会话中每个角色下实际用过的每个模型消耗；瀑布图用蓝/绿/紫三色区分 Planner、Executor 与 Reviewer 的每一步轨迹，悬浮可看模型、思考强度、Token 与命中率。
- **垂直时间线、已改文件与验收证据**：完整记录每一次交接、Worker 派发/停止/结算、空闲预压缩、自动熔断与终审流转，展示已追踪的 `Modified files`、基于真实退出码的 `Verification evidence` 状态，并支持折叠查看 `Active Plan`。

---

### 4. 自动发现可用模型与实时定价（Models & Pricing）

- **自动读取用户环境**：启动后自动从 DSH 运行时拉取你已配置的全部供应商与模型列表，并通过 `resolveModelInfo` 补全上下文窗口（Context Window）、视觉/多模态能力与支持的思考强度，同时读取供应商上报的运行时费用。
- **内置 + 自定义价格覆盖**：内置主流模型输入、缓存读取、缓存写入与输出单价（$/1M tokens，内置表已校验至 `2026-12-03`）；对仅通过前缀匹配的模型标注 `approximate` 提示。宿主所有者可在界面中点击「改价」覆盖费率（或接入订阅制/Token Plan 实际成本）。

---

## 文件终审与授权

- 无可用 Shell，或 `self` 仍在规划阶段且 `blockShellInPlan` 生效时，拒绝不可执行的契约检查（含待绑定计划和 `verifyCommand`），不删减检查。撤回尚未派发的动作，保留旧未决动作供核对。
- 两个[宿主参数](docs/CONFIG.md#host-only-config-fields)默认均关闭。`createOnlyTarget` 要求可信空白宿主、无干扰插件、单主会话、无外联。仅继承原生 `read`、`glob`、`grep`、`write`，本层按实际角色提供 `orchestrator_contract`，无旧交接或子 Agent。规划批次获批后也须另起执行步，原生 `write` 只许排他创建目标，写入须单独审批。
- 若触发越界锁停，`guard_stopped` 即使满数也未完成，数量可能未知。停派发，人工核查实物与未决动作，不自动重试。`maxHostModelAttempts` 限制本次插件生命周期共享的 `llm/stream` 入场次数；宿主所有者可在会话侧栏核对已用、剩余和实际超限拦截数，不能据此推算 HTTP、步数或费用。
- 对 `verifyBy: reviewer` 的文件交付项，`deliverAt` 须与 `writeTargets` 中的具体相对文件路径一致。退回后须实改原稿并重新终审；只改计划或原样重写不算。批准后、结算前发现文件变动，撤销批准并暂停，不自动回滚文件。
- 冷启动归档时，暂时选中执行模型不等于授予写权限。若旧方案失效、排队的新方案被拒，模型应切回规划者。错写可能先落盘再冻结上报；这不是文件系统沙箱。
- [使用与回退](docs/UPGRADE-1.0.0.zh.md)说明如何核对实物、修订和结算。真实文件测试须另获授权，不能沿用旧版许可。

---

## 斜杠命令与内置工具

### `/orchestrator` 斜杠命令

| 命令 | 说明 |
| :--- | :--- |
| `/orchestrator status` | 查看当前会话的编排阶段、进度、模式、宿主能力、路由与策略；仅提示所有者到侧栏查看宿主额度，不显示全局计数 |
| `/orchestrator usage` | 在聊天中直接输出当前会话（含归并后的子 Worker）分角色 × 分模型的 Token、缓存命中率与费用明细 |
| `/orchestrator on` / `off` | 开启或关闭当前会话的编排器（关闭时自动停止仍在运行的 Isolated Worker） |
| `/orchestrator mode <auto\|inline\|isolated>` | 切换执行模式（`auto` 自选、`inline` 同会话或 `isolated` 隔离 Worker） |
| `/orchestrator stop-worker <workerId>` | 停止正在运行的 Isolated Worker |
| `/orchestrator set <role> <model> [effort]` | 通过 `set` 形式设置指定角色路由（同 `planner`/`executor`/`fallback`/`reviewer`） |
| `/orchestrator exec [once]` | 切换为同会话直连 Executor（`once` 仅下一轮有效，跑完自动恢复编排；卡住自动升回 Planner） |
| `/orchestrator plan` | 从 Direct Executor 切回正常 Planner ↔ Executor 编排模式 |
| `/orchestrator pair <planner> <executor> [--custom]` | 一键设置当前会话的 Planner 与 Executor 模型 |
| `/orchestrator planner <model> [effort] [--custom]` | 单独修改 Planner 模型与思考强度 |
| `/orchestrator executor <model> [effort] [--custom]` | 单独修改 Executor 模型与思考强度 |
| `/orchestrator fallback <model\|off> [effort] [--custom]` | 设置或清除备用 Executor（主 Executor 遇 429/报错时自动切入续跑） |
| `/orchestrator reviewer <model\|planner\|off> [effort] [--custom]` | 设置或清除独立 Final Review 模型（传 `planner`/`off` 恢复沿用 Planner） |
| `/orchestrator models` | 列出当前 DSH 已发现的所有可用模型 |
| `/orchestrator review <N\|off>` | 设置每 N 步触发一次检查点复核（`0`/`off` 为事件驱动，推荐） |
| `/orchestrator final-review <smart\|always\|off>` | 设置结束前终审策略（别名 `final`；若配置了 `reviewer` 则由其执行） |
| `/orchestrator compact <120k\|off>` | 设置高上下文切回 Planner / Reviewer 前由 Executor 预压缩的阈值（非零最低 `20k`） |
| `/orchestrator slim` | 立即用便宜的 Executor 整理当前长对话历史（减少后续重复计费） |
| `/orchestrator brief` | 生成去噪后的干净交接简报（出现反复返工/卡顿时一键提纯开新会话） |
| `/orchestrator export [json\|csv]` | 导出当前会话的明细账本与成本审计报表 |
| `/orchestrator budget <usd\|off> [steps]` | 设置单会话软预算上限（USD 金额与 Planner 步数） |
| `/orchestrator failover <N\|off>` | 设置 Executor 连续工具报错 N 次后自动熔断切回 Planner |
| `/orchestrator approve <on\|off>` | 开启或关闭交接给 Executor 前的用户确认弹窗 |
| `/orchestrator contract <off\|record\|on\|reconcile>` | 切换契约核验模式（默认 `off` 立即禁止新契约派发、`record` 从下个新任务起仅归因记录不改行为、`on` 从下个新任务起对符合条件会话启用 `orchestrator_contract`）；`reconcile` 须先只读预览并凭输出中的 `--task`/`--gen`/`--action` 执行 `--settle`（仅存在匹配终态证据时允许）或 `--abandon`（须先人工核查工作区副作用，归档为 `abandoned_unverified` 而非验收通过） |
| `/orchestrator handback` | 手动将控制权交还给 Planner |
| `/orchestrator reset` | 重置当前会话覆盖项，恢复全局默认配置 |

### Agent 工具（自动注入）

以下是常规路径。严格专用模式不回落到旧工具；缺少预期契约时停下核对配置。

- `orchestrator_handoff_to_executor`：非契约模式（`contractMode: off / record`）由 Planner（或处于 `reviewing` 阶段的独立 Reviewer）调用，提交计划或定向修复指令（支持可选 `mode` (`auto`/`inline`/`isolated`/`self`)、`resumeWorkerId`、`review` (`auto`/`required`/`skip`)、`targetFiles`、`verifyCommand`、`replanIf`）。其中 `self` 供 Planner 在主观审美/UI 手感或 `<=5` 文件微调时直接单轮执行；其余模式将控制权移交给同会话 Executor 或隔离 Worker。
- `orchestrator_contract`：`contractMode: "on"` 且会话满足准入条件（已就绪、`executionMode === "auto"`、非 `direct`、激活前无运行中 Worker、上下文低于 `autoIsolatedContextTokens` 且 `hostCapabilities.contractReady !== false`）时的唯一契约入口。按角色和阶段开放 `submit`、`bind`、`escalate` 或 `review`，执行者不能自审。激活后隐藏 `orchestrator_handoff_to_executor`，禁用 Agent 工具 `orchestrator_handback_to_planner`，不影响人工 `/orchestrator handback`。已就绪但不符合激活条件的会话回落到旧交接路径；未就绪时不能执行交接。卡住或遗留的未决 `pendingActionId` 会阻断新派发，先用 `/orchestrator contract reconcile` 只读核对。
- `orchestrator_handback_to_planner`：Executor（或在 Direct 模式下需要升级规划时）遇到阻碍、需要决策或触发 `Re-plan if:` 时调用，带着上下文与进展切回 Planner（契约执行活跃期除外）。

---

## 配置与边界

- 全部配置键（含 `executionMode` / `maxParallelWorkers` / `fallbackExecutor*` / `blockShellInPlan` / `maxHandoffsPerTurn` / `compactBeforePlannerTokens` / `failoverConsecutiveErrors` / `reviewer*`）与默认值见 [docs/CONFIG.md](docs/CONFIG.md)。
- 只读守卫的真实边界、冷启动行为、成本估算假设见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 与 [docs/DETAIL.md](docs/DETAIL.md)。
- 兼容性：DSH `>=0.2.2-rc.2 <0.4.0-0`、Node.js `>=22`（`engines` 声明，不是实测范围），须有 `remoteAccess`。可选同级依赖 `@deepseek-ai/dsh-llm` 在严格模式下必需，须与 Agent 循环共用提供 `isAgentLoopRequest` 的同一模块实例。
- 预算与统计口径：`sessionBudgetUsd` / `sessionBudgetPlannerSteps` 通过 `/orchestrator budget`（CLI）或控制中心设置、通过 `/orchestrator status` 查看，并在 UI 中展示 80% 警告 / 100% 告警软预算提醒（步数仅软提醒；`contractMode: "on"` 下仅当 `sessionBudgetUsd > 0` 时在 `orchestrator_contract submit` 派发前对当前已记会话费用执行十进制定点域检查，非预留额度亦非逐请求硬帽）。零交接纯 `self` 轮次与 `paused`/`partial`/中止契约轮次均不计入 `completedTurns`（`0, 0, 0`）：实际进入契约执行的非纯 `self` 轮次须 `deliver_done`（`verified`）才计入 `completedTurns`，而走旧路径（含 `contractMode: "on"` 未激活时回落）按旧版已结案非 `self` 执行轮次统计（不保证外部验收通过）。即使 `completedTurns === 0`，USD 花费仍正常累计，此时单轮成本为 `null`（CSV 留空）；`impact` 同时暴露 `costPerCompletedTurn` 与旧兼容别名 `costPerPassedTurn`，单会话对象与 CSV 仅暴露 `costPerPassedTurn`。

### 兼容矩阵

历史行保留制包时的说明。RC9 后续仅一次无命令、仅评审的实机任务达到 `3/3`（`done` / `verified`），越界被拒后仍自动继续；单次容例不追认合规，不能外推至 `1.0.0` 或 RC10。[实机证据边界](docs/LIMITATIONS.md#strict-file-acceptance)

| 插件版本 | 声明的 DSH 范围 | Node.js | 备注 |
|---|---|---|---|
| `v1.1.2` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 铆定[项目目标](docs/strategy/PROJECT-GOALS.zh.md)与 PR 取舍模板；修复 PR 1–4：变更任务要求有效 `after` 证据并收紧摘要表述、严格模式首步与返回规划前工具快照同步、统一检查计划与回执命令身份（含模拟 Windows `pwsh` 与 `pytest` 幂等隔离）、额度 `writeFault` 与 `used` 解耦及动态调限侧栏显示。 |
| `v1.1.1` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 缺陷修复版。修复 `inline` `checkPlanGate` 守卫、多个契约拒绝分支强停、阶段切换工具可见性同步、额度账本损坏持久锁定与同步落盘、Windows 预绑定隔离辅助函数、审批配置锁定、Worker 对账明细与非 Owner `storageHealth` 白名单。 |
| `v1.1.0` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 正式版。普通模式按轮次越界强停（`stopTurnOnGuardViolation`）与规划/终审工具隐藏（`hideDisallowedToolsInPlan`）、UI 契约开关与对账卡片、可选持久化宿主额度（`persistHostQuota`）、四存储健康汇总、`inline` 契约支持与 Windows 测试隔离。 |
| `v1.0.0-rc.10` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 独立离线候选。专用越界锁停、工具与请求核查、所有者可见的宿主额度。 |
| `v1.0.0` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 仅本地构建。需要 `remoteAccess`，声明范围不代表已逐一实测。 |
| `v1.0.0-rc.9` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 未发布，制包时仅供离线审阅，尚未实测。后续单次实测及例外见表前说明。拒绝不可执行的契约检查，新增两个可选宿主参数，仍需 `remoteAccess`。 |
| `v1.0.0-rc.8` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 未发布。实机混合 4+1 达到 `4/5`，仍待人工，未完成；仅评审项场景未确认完成结算。 |
| `v1.0.0-rc.7` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 未发布，实机未通过，不可回退。单次接手中模型自动切换成功，文件达标，但终审被跳过，同轮进度丢失。 |
| `v1.0.0-rc.6` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 未发布。仅一个纯文字场景有实测记录，原候选的文件交付存在阻断。 |
| `v1.0.0-rc.5` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 未发布，实测未完成回交。标准 DSH `0.3.0-rc.4` Web 和 Desktop 均内置 `remoteAccess`；宿主不提供该服务时插件不激活。 |
| `v1.0.0-rc.4` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 独验通过后，标准宿主实测发现插件漏声明 `remoteAccess`，导致 owner 被拒。该次独验不适用于 RC5。 |
| `v1.0.0-rc.3` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 独验有条件 GO，仅进入发布前核查，不适用于 RC4。 |
| `v0.9.1` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 新增受控回交 `escalate`、验证责任分层（`machine / reviewer / human`）、按检查绑定摘要、单次测试计划和交付物终态检查。 |
| `v0.9.0` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | 新增 `contractMode: off \| record \| on`（默认 `off`），引入独立观测账本、SHA-256 证据链、10 级纯函数决策器与 `/orchestrator contract` 命令，保持 `telemetry.json` v1 线协议零改动。 |
| `v0.8.6` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 拦截 `inline` 模式 `wait_agent` 死锁（无后台子 agent 时硬拦截并明确提示 `YOU are now the Executor`）；拦截 `isolated` 运行期间的 `wait_agent` 轮询以及 `mode: "self"` / `inline` 抢占。 |
| `v0.8.5` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | P1–P3 只读 Shell 守卫加固（先 `unwrapCommandTokens` 再拆解 `bash -c`/`xargs`/`find -exec`/`eval`/`ssh`，封堵 `CI=1`/`timeout`/`nice` 前缀绕过；细化 `sort`/`uniq`/`yq`/`sed`/`awk`/`git remote`/`gh`/`go`/`cargo`/`npm` 只读子命令；收紧 `final_review` `verifyCommand` 放行并记录审计），README 补全实测版本号、`n` 与单通过成本 |
| `v0.8.4` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 反事实 `plannerOnlyUsd` 增加 `1.5×` Planner 平均输出封顶与 Planner 稳态命中率归一化（消除啰嗦/低缓存 Executor 虚高），补齐 `command -v`/`-V`、`uv python list|find|dir`、`exit`/`return` 只读守卫边角 |
| `v0.8.3` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 基于两轮 12 题实战基准的 6 项核心修复：Worker 续跑重置波次步数（`waveSteps`）、修复只读 Shell 守卫误杀与终审验收放行、`verifyCommand` 安全归一化、过滤已删临时越界文件、`>=100K` 高上下文优先隔离与 15 步强催促、Worker 脚本改文件计数 |
| `v0.8.2` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 修复对话胶囊 `pairEconomics`（免费 Executor 豁免、未定价模型提示、RPC 竞态与即时刷新）、`mode: "self"` 运行态越界护栏、扩展 Go/Python/Java/Kotlin/C#/Ruby 测试篡改正则、动态导出版本与文档/CI 同步 |
| `v0.8.1` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Planner 智能分级（`auto` 确定性路由、`mode: "self"`）、反抖动治理（微编辑/单工具串行审计、45 步检查点、Worker 25/40/50 步治理）、散文 `verifyCommand` 归类与怀疑式证据终审 |
| `v0.8.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 遥测 JSONL WAL 防丢落盘与重启 Worker 对账、`direct_exit` 预瘦身与 KV 冷却提醒、计划漏改/测试篡改审计、卡顿提纯简报（`/orchestrator brief`）、编排税与单次通过成本、订阅制/免费档视角、软预算护栏（`/orchestrator budget`）、实测战绩榜、JSON/CSV 导出（`/orchestrator export`）与模块化 `client-src/` |
| `v0.7.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 无感省钱护栏（80% 长上下文阶梯崖前自动瘦身、`>=100K` 自动隔离执行、换 Planner 前自动先瘦身 + 防冷启动提示、一键瘦身 `/orchestrator slim`）、修复隔离 Worker `workspaceRoot`/续跑越界误报、按分段活跃 Planner 的省钱账本与小白直觉 3 键弹窗 |
| `v0.6.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 宿主契约修复（`prompt` / `origin: 'subagent'` / `tools/post-execute` 退出码 / `assistant/attempt`）、只读白名单守卫升级、`__proto__` 与并发持久化加固、往返回本模型与全平台 CI |
| `v0.5.1` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 修复 Cordis v4 `static inject` 格式导致 `/api/orchestrator/*` 404 的热修复；完整包含 `v0.5.0` 隔离 Worker 与极简 UI |
| `v0.5.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 新增 Isolated Worker 隔离执行（`spawn` + 复用返工 + 并行文件冲突护栏）、父子遥测归并、越界改动终审与极简引导 UI |
| `v0.4.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Direct 模式、原生宿主空闲压缩、`fallbackExecutor` 故障切换、会话右侧边栏、原子切模与只读守卫加固 |
| `v0.3.3` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 新增可选独立 Reviewer 终审闭环与分角色 × 分模型 Token/成本明细，含 v0.3.2 加固修复 |
| `v0.3.1`–`v0.3.2` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 统一配置 SSOT、冷重启保守回落、审批与路由同意门、诚实成本口径 |
| `v0.3.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=18`（历史声明，现已更正） | 固定版本 peer 锁定过 typert，建议升到最新版 |

> **版本核对**：以交接清单中的版本和归档 SHA-256 为准。兼容范围不是安装许可。[包身份与限制](docs/INSTALL.md)。

## 常见问题（FAQ）

<details>
<summary><strong>1. 为什么有些模型在控制中心显示 <code>high (fixed)</code> 而不是下拉框？</strong></summary>

DSH-Orchestrator 会通过运行时接口读取每个模型实际支持的 `reasoningEfforts`。如果某供应商只暴露了单一固定强度（例如仅 `high`），界面会自动锁定并显示 `fixed` 徽章，避免下发无效参数。
</details>

<details>
<summary><strong>2. 如果我使用的是包月 / Token Plan 套餐，节省金额如何计算？</strong></summary>

插件提供 `billingMode`（`auto` / `api` / `token-plan` / `free`）视角，可统计省下的旗舰配额步数；同时默认按公开 API 标价（$/1M tokens）计算反事实节省金额、编排税（`Orchestration Tax`）与 `Cost / Completed Turn`（旧兼容别名 `costPerPassedTurn`）。胶囊面板对免费 Executor 组合直接放行并提示未定价模型，你也可以在 **Models & Pricing** 标签页中自定义任意模型费率。
</details>

<details>
<summary><strong>3. 跨供应商切换模型会丢失上下文或破坏缓存吗？</strong></summary>

DSH 会在同会话内保留完整对话历史并自动适配消息格式；Executor 连续执行期间典型经验范围为 85%–95%+ 的稳态 KV-Cache 命中率（非保证值）。保持默认的事件驱动模式（`reviewEverySteps = 0`）并配合 `compactBeforePlannerTokens`（默认 `120K`），可以最大化减少不必要的切换次数并降低切回 Planner / Reviewer 时的冷启动预填充成本。
</details>

<details>
<summary><strong>4. 同会话 <code>Inline</code> 和隔离 <code>Isolated Worker</code> 怎么选？</strong></summary>

保持默认的 `Auto` 模式即可：小改动、单步调试或高度依赖当前对话细节的任务会自动走同会话 **Inline**；多文件独立模块或长链路重构会自动派发干净的 **Isolated Worker**，完全避免主会话切模税与上下文膨胀。并行派发时会自动检查 `targetFiles` 与实时 `modifiedFiles` 冲突，发现问题还可用 `resumeWorkerId` 复用该 Worker 的热缓存继续返工。
</details>

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
