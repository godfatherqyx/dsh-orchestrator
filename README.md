<p align="center">
  <img src="./docs/social-preview.png" alt="DSH-Orchestrator — High-Tier Planning, Low-Tier Execution for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README_en.md">English</a>
</p>

<h1 align="center">DSH-Orchestrator</h1>

<p align="center">
  将双阶段 <strong>Planner ↔ Executor</strong>（支持同会话 <strong>Inline</strong> 与隔离并发 <strong>Isolated Workers</strong>）、可选备用 <strong>Fallback Executor</strong> 与独立 <strong>Reviewer</strong> 原生带入 DeepSeek Harness (DSH)：<br/>
  用顶级推理模型做只读规划，用高性价比快速模型落地与验证，兼顾 KV-Cache 保护与量化成本节省。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-3b82f6?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-10b981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/License-MIT-8b5cf6?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Version-0.8.6-f59e0b?style=flat-square" alt="Version 0.8.6" />
  <a href="https://github.com/godfatherqyx/dsh-orchestrator/actions/workflows/ci.yml"><img src="https://github.com/godfatherqyx/dsh-orchestrator/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
</p>

---

## 为什么使用 DSH-Orchestrator？

在真实编码任务中，全程使用昂贵的旗舰推理模型既慢又贵；而全程使用轻量模型又容易在架构设计、边界条件与多文件重构中迷失方向。

**DSH-Orchestrator** 在同一个 DSH 会话内自动完成**职责分离、并行派发与动态路由**，同时支持**同会话 Inline 接力**与**隔离并发 Isolated Workers**（`spawn`，最多并行 3 路，零主会话切模税，支持 `resumeWorkerId` 复用热缓存返工）：

| 阶段 / 角色 | 角色定位 | 权限与能力 | 典型模型搭配 |
| :--- | :--- | :--- | :--- |
| **Planning** | 旗舰规划者 | 启用结构化白名单只读守卫（命令解包、管道拦截与不可解析参数 Fail-Closed），专注读码调研、制定结构化方案与交接契约 | Claude Opus / GPT-6.2 / Gemini Pro / Qwen Max |
| **Execution（`Inline` / `Isolated Workers`）** | 高速经济执行者 | **Inline** 在同会话解锁全工具按步落地；**Isolated** 通过 `spawn` 派发独立干净 Worker 并发执行，零主会话 Planner 切模税，带 `targetFiles` 冲突护栏与 `resumeWorkerId` 热缓存返工 | DeepSeek Flash / Qwen Coder / Gemini Flash |
| **Fallback Executor（可选备用执行者）** | 故障无缝接替 | 主 Executor 遭遇 429 限流或上游报错时自动切换续跑，并支持执行中途平滑换模恢复 | 同档位备用快速模型 |
| **Final Review（可选独立 Reviewer）** | 严谨代码审查者 | 默认沿用 Planner，也可单独指定 Reviewer 在只读 `reviewing` 阶段核查 `git diff`、越界写入与真实前台 Bash 退出码（`tools/post-execute`）；Planner 自审与独立 Reviewer 均受 `maxFinalReviewRounds`（默认 2 轮）上限约束 | 沿用 Planner 或 GPT Codex / Claude Opus |
| **Handback & Checkpoint** | 自动回退与检查点 | 遇到 `Re-plan if:`、连续工具报错熔断或每 N 步自动切回 Planner 复核 | 自动状态机 + 工具拦截 |

### 工作流架构

```mermaid
flowchart LR
    U["用户发起请求"] --> P["Planner（只读守卫）"]
    P -->|"Inline 交接"| E["Inline Executor（同会话解锁）"]
    P -->|"Isolated 派发 (spawn)"| W["Isolated Workers（隔离并发，零切模税）"]
    E -->|"429 / 错误自动切换"| F["Fallback Executor"]
    F --> E
    E -->|"阻塞 / 熔断 / 每 N 步"| P
    E -->|"高上下文空闲压缩 (compactNow)"| R["Final Review（Planner / 独立 Reviewer，只读）"]
    W -->|"完成并回传摘要"| R
    R -->|"通过"| D["Done"]
    R -->|"发现明确缺陷（最多 2 轮）"| E
    R -->|"resumeWorkerId 热缓存返工"| W
```

---

## 实测基准（Benchmark）

我们在独立开源基准仓库 [dsh-orchestrator-benchmark](https://github.com/godfatherqyx/dsh-orchestrator-benchmark) 中，基于 `click`、`ky`、`commander.js` 的真实 GitHub PR（10 道 **Core Track** 单轮任务，含 `T07`/`T08` 盲审评估 + 2 道 **Extension Track** 多轮/高上下文任务 `E01`/`E02`），对 `DSH-Orchestrator v0.8.2` 开展了严格控制变量的三臂对照测试：

- **Arm A（旗舰端到端）**：全程使用旗舰模型（`defaultEnabled: false`）
- **Arm B（轻量端到端）**：全程使用经济模型（`defaultEnabled: false`）
- **Arm C（DSH-Orchestrator `auto`）**：旗舰 Planner + 经济 Executor，`executionMode: "auto"`、`finalReview: "smart"`，**不启用独立 Reviewer 或 Fallback Executor**
- **统一约束**：所有组别共享相同的 `$1.50`/任务预算上限（`gpt-6.2-sol` 组因单价更高调至 `$4.00`/任务）、20 分钟墙钟超时与冻结单价表（`$/1M tokens`），全部 12 道题目（含编排不占优的微任务）均完整保留在统计中。

### Core Track 汇总（10 道开发集任务，每格 `n = 1`，测于 `v0.8.2` / `v0.8.3`）

> **版本与样本量透明声明**：下方数据为 **Round 1 Dev Set**（每组 `10 核心任务 × 1 次`，共 30 Core cell；Qwen 与 Hunyuan 组测于 `v0.8.2`，`gpt-6.2-sol` 组测于 `v0.8.3`）。`v0.8.5` 正在补齐外部沙盒隔离下的 `n = 3` 重复跑与 Held-out 盲测验证。

| 模型组合（Planner + Executor） | 实测插件版本 | 通过率 (A / B / C) | 总花费 USD (A / B / C) | 单通过成本 USD/pass (A / B / C) | C 相对 A 省费 | 前沿步数节省 | 破坏已有测试 (A / B / C) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`qwen4-max` + `qwen3.8-flash`** | `v0.8.2` | 80% / 50% / **90%** | $4.33 / $2.29 / **$3.20** | $0.54 / $0.46 / **$0.36** | **26%** | **40%** | 0 / 2 / **0** |
| **`hy4std` + `hy4flash`** \* | `v0.8.2` | 80% / 70% / **80%** | $3.27 / $0.35 / **$2.30** | $0.41 / **$0.05** / $0.29 | **30%** | **39%** | 1 / 1 / **0** |
| **`gpt-6.2-sol` + `hy4flash`** \* | `v0.8.3` | 80% / 80% / 70% | $4.44 / $0.26 / **$3.04** | $0.56 / **$0.03** / $0.43 | **31%** | **53%** | 0 / 0 / **0** |

> \* **计价透明度说明**：`hy4std + hy4flash` 组最初使用 `workbuddy/hy4flash-free` 完成前 25 个 Core cell，随后触发上游每日限流（HTTP 429）导致最后 5 个 cell 中断并改用付费 `workbuddy/hy4flash` 补跑；`gpt-6.2-sol + hy4flash` 组通过 CN 双账号池由 `workbuddy/hy4flash-free` 零 429 跑通全部 36 个 cell。两组均已使用 `hy4flash` 官方付费单价（`$0.07` 输入 / `$0.003` 读缓存 / `$0.07` 写缓存 / `$0.28` 输出，每百万 tokens）对全部 Core 与 Extension cell 统一重算。
> \* **单通过成本诚实对比（C vs B）**：当经济模型自身已很强时（两组 `hy4flash`），**Arm B 单跑的每通过任务成本（`\$0.03–\$0.05`）显著低于 Arm C（`\$0.29–\$0.43`）**；Arm C 的核心价值在于**对标旗舰稳健度兜底（救回 Arm B 失败的 `T03`/`T10` 等复杂任务）的同时，把旗舰模型步数/订阅额度消耗砍半（39%–53%）**。如果您能提前确定任务对小模型足够简单，直接开 **Direct 模式**或用小模型单跑最省钱。

### Extension Track 汇总（多轮交互 `E01` & 高上下文维护 `E02`）

| 模型组合 | 通过率 (A / B / C) | 总花费 USD (A / B / C) | C 相对 A 省费 | 前沿步数节省 | `E01` 峰值上下文 (A vs C) | `E02` 峰值上下文 (A vs C) | 治理事件 (C) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`qwen4-max` + `qwen3.8-flash`** | 50% / 50% / 50% | $1.98 / $0.68 / **$1.43** | **28%** | **37%** | 173K vs **148K** | 149K vs **130K** | 5 |
| **`hy4std` + `hy4flash`** | 100% / 100% / 50% | $2.14 / $0.08 / **$0.70** | **67%** | **71%** | 150K vs **141K** | 212K vs **138K** | 0 |
| **`gpt-6.2-sol` + `hy4flash`** | 50% / 50% / 50% | $1.85 / $0.11 / **$1.61** | **13%** | **40%** | 95K vs 121K | 121K vs **116K** | 2 |

### 实测结论与适用边界

- **旗舰成本降 26%–31%、前沿步数降 39%–53%**：横跨三组不同模型搭配（Core + Extension 共 108 个 cell），Arm C 稳定降低 Core 总花费 **26%–31%** 与前沿模型步数 **39%–53%**，且**全部 3 轮均保持 0 次破坏已有测试**（并持续救回轻量模型独立运行时的失败任务，如 Qwen 组 `T03`/`T05`/`T07`、Hunyuan 组 `T02`、`gpt-6.2-sol` 组 `T03`/`T10`）。
- **强 Executor 组合的诚实权衡**：当经济模型本身已足够强时（如 `gpt-6.2-sol + hy4flash` 组中 `hy4flash` 单跑也达 80%），偶尔会出现交接验收漏项（如 `T01` 漏掉 `py311-only` 检查导致 C 为 70% vs A/B 80%），但在 `T07` 盲审均分（`4.6` vs `4.4`/`4.2`）和难度最高项 `T10`（100% 救回）上仍保持领先。
- **高上下文降压与微任务边界**：在 `E02` 高上下文维护中，Arm C 始终保持更低的峰值上下文（`130K`/`138K`/`116K` vs `149K`/`212K`/`121K`）；而在仅改 1–2 个文件的极小任务（如 `T04`）上，固定规划开销会让编排不划算，建议直接用 `/orchestrator exec` 或关闭编排。
- **工程实践建议**：搭配按量 API 使用时保持 **≥3× 价差**；若主 Executor 使用带每日限流的免费/促销模型，建议同时配置号池或 **Fallback Executor** 以在遭遇 429 时无缝接替而不中断当前轮次。

---

## 核心功能一览

### 1. 控制中心与思考强度选择

<p align="center">
  <img src="./docs/control-center.png" alt="Control Center & Thinking Effort Selection" width="100%" />
</p>

- **三步新手引导、一键场景预设与执行模式卡片**：首次打开提供 3 步引导与「一键套用推荐组合」，内置 3 套场景预设（`日常省钱均衡（推荐）` / `大工程多波次重构` / `高可靠严审模式`）、`Auto / Inline / Isolated` 执行模式卡片（含 `maxParallelWorkers`），以及实时**宿主能力健康条**（检测 `ctx.compaction` 空闲压缩与 `ctx.subagents` + `spawn` 隔离 Worker 可用性）与存储健康告警（损坏文件自动备份提示 / 新版本拒覆写保护）。
- **四角色路由、思考强度与往返回本测算**：分别为 **Planner**、**Executor**、可选 **Fallback Executor** 与可选 **Reviewer**（仅在 Final Review 阶段启用，默认沿用 Planner）选择任意已注册供应商的模型与 **思考强度**，由服务端权威计算**价差倍数与往返回本步数**（同时呈现热返回与冷返回回本步数，价差 `<3×` 时自动给出按量 API 收益预警）。
- **底部输入框快捷弹窗 & 会话右侧边栏**：无需离开对话界面，点击聊天框左下角 **Orchestrator** 胶囊即可切换开启状态、模型组合与思考强度；点击会话右上角顶栏 **Orchestrator 图标**、右侧栏 `+` 引导页或弹窗底部「侧边面板」，即可在右侧停靠/浮窗中查看下轮预测（Next-turn forecast）、`200K+` 切模税提醒、实时 **Isolated Worker 卡片**（状态、已改文件、一键停止）、直连切换、交接计划、单会话成本明细与时间线。
- **同会话直连模式（Direct Executor）**：日常在同一会话里穿插简单修改或问答时，可通过 `/orchestrator exec`（常驻）或 `/orchestrator exec once`（仅下一轮）直接由 Executor 承接；**零提示词前缀改动、零上下文注入、不打断 KV Cache**，记入 `Single`（不计入编排节省），卡住时支持手动/自动升级回 Planner。
- **策略与安全护栏**：支持配置连续工具报错自动熔断（`failoverConsecutiveErrors`，默认连续 3 次报错自动交回 Planner 止损）、每 `N` 步自动复核（`reviewEverySteps`）、智能按需终审（`finalReview: smart / always / off`，覆盖报错、回交、多次交接、未跑/失败的 `verifyCommand`、`tools/post-execute` 捕获的前台 Bash 非零退出码、越界写入 `targetFiles` 之外的改动、未配验收命令时的 `>= 3` 次写入改动及 `review: "required"`）、原生宿主空闲预压缩（`ctx.compaction.compactNow`，`compactBeforePlannerTokens` 默认 `120K`、非零下限 `20K`，带超时与轮次/配置防陈旧保护）、结构化白名单只读规划守卫（`enforceReadOnlyInPlan`）以及交接前人工确认（`requireUserApproval`）。
- **分角色 × 分模型 Token 与成本明细**：Impact 与 Sessions 详情页（以及 `/orchestrator usage`）均按 `Planner / Executor / Reviewer / Single` 展开每个实际使用模型的步数、输入构成（未命中/读缓存/写缓存）、输出、命中率与费用。

---

### 2. 效果量化与成本节省（Impact）

<p align="center">
  <img src="./docs/impact-analytics.png" alt="Impact Quantification & Cost Savings" width="100%" />
</p>

不再停留在体感猜测——**Impact** 面板基于真实每步计费数据，按反事实（Counterfactual）口径精确量化编排收益：

| 指标 | 说明 |
| :--- | :--- |
| **估算净节省（Est. Net Savings）** | 实际混合花费全额计入所有冷启动成本；反事实基准与 **Switch Tax** 为**估算值**（按同轨迹消费换算全程 Planner 单价，含同模型稳态缓存比例还原，上限 `98%`、无同模型样本时默认 `90%`；未计入不同模型能力差异导致的步数增减），Direct 模式 `Single` 步骤不计入编排节省 |
| **父子会话归并 & 重试精确计费** | 自动将 Isolated Worker 子会话的步数、缓存命中与费用归并入父会话与全局统计；同时合并 `assistant/attempt` 计费重试与流式用量，并严格区分逻辑步数（`stepCount`）与重试次数（`attemptCount`） |
| **执行卸载率（Step Offload Rate）** | 统计由低成本 Executor 承担的步骤占比（典型经验范围 70%–95%，非保证值） |
| **全量 / 稳态 / 切换缓存三指标** | 主数字展示真实**全量缓存命中率**（Overall），并按**单会话维度**（不跨会话混算）拆出**同模型（含思考强度）连续稳态命中率**（Steady）与**切换首步命中率 / 切换次数 / 消耗未缓存 Token**（Switch S1） |
| **分角色 × 分模型 Token 与成本明细** | 可视化展示各角色 `Cache Read` / `Uncached Input` / `Cache Write` / `Output` 构成，并按 `Planner / Executor / Reviewer / Single` × `provider/model` 展开步数、输入组成、命中率与费用（同模型不同思考强度合并一行并附 effort 标签） |
| **编排税 & 单次通过成本** | 显式拆出 `Orchestration Tax`（切换税 + Reviewer + 返工开销）与 `Cost / Passed Turn`（每次通过轮次实际净成本），并支持 `billingMode`（`api` / `token-plan` / `free`）订阅视角与实测模型对 **战绩榜（Track Record）** |
| **首过率与质量告警** | 统计多轮交互中的 Executor 首过率（First-Pass Rate）与自动熔断次数；低于 70%、存在未定价模型或仅靠前缀模糊匹配估算的模型（`approximate`）时主动告警 |

---

### 3. 会话与时间线检视（Sessions & Timeline）

<p align="center">
  <img src="./docs/sessions-timeline.png" alt="Sessions & Timeline Inspector" width="100%" />
</p>

采用 **Master-Detail** 分栏架构，清晰追踪每一次状态流转与单步开销：

- **左侧会话列表**：支持按会话 ID、计划摘要或模型路由搜索过滤，一目了然查看当前阶段徽章（`planning` / `executing` / `reviewing` / `direct` / `off`）、步数（含已归并的子 Worker 步数）与节省金额；无缓存采样数据的会话明确显示 `—`。
- **分角色 × 分模型明细表 & 单步瀑布图**：完整列出本会话中每个角色下实际用过的每个模型消耗；瀑布图用蓝/绿/紫三色区分 Planner、Executor 与 Reviewer 的每一步轨迹，悬浮可看模型、思考强度、Token 与命中率。
- **垂直时间线、已改文件与验收证据**：完整记录每一次交接、Worker 派发/停止/结算、空闲预压缩、自动熔断与终审流转，展示已追踪的 `Modified files`、基于真实退出码的 `Verification evidence` 状态，并支持折叠查看 `Active Plan`。

---

### 4. 自动发现可用模型与实时定价（Models & Pricing）

<p align="center">
  <img src="./docs/models-pricing.png" alt="Auto-Discovered Models & Pricing" width="100%" />
</p>

- **自动读取用户环境**：启动后自动从 DSH 运行时拉取你已配置的全部供应商与模型列表，并通过 `resolveModelInfo` 补全上下文窗口（Context Window）、视觉/多模态能力与支持的思考强度，同时读取供应商上报的运行时费用。
- **内置 + 自定义价格覆盖**：内置主流模型输入、缓存读取、缓存写入与输出单价（$/1M tokens，内置表已校验至 `2026-12-03`）；对仅通过前缀匹配的模型标注 `approximate` 提示，同时支持在界面中直接点击 `Edit` 覆盖任意模型的自定义费率（或接入订阅制/Token Plan 实际成本）。

---

## 快速安装

### 方式一：通过 DSH CLI 从 GitHub 安装（推荐）

```bash
dsh plugin add github:godfatherqyx/dsh-orchestrator
```

> 如需在指定 Profile 中安装（例如桌面端 `desktop`）：
> ```bash
> dsh plugin --profile desktop add github:godfatherqyx/dsh-orchestrator
> ```

安装完成后，**重启 DeepSeek Harness** 即可在左侧边栏看到 **Orchestrator** 控制中心，并在对话输入框左下角看到 **Orchestrator** 快捷按钮。

### 方式二：本地源码开发安装

```bash
git clone https://github.com/godfatherqyx/dsh-orchestrator.git
cd dsh-orchestrator
dsh plugin --profile desktop add "$(pwd)"
```

---

## 斜杠命令与内置工具

### `/orchestrator` 斜杠命令

| 命令 | 说明 |
| :--- | :--- |
| `/orchestrator status` | 查看当前会话的编排阶段、执行模式、宿主能力、Planner/Executor/Fallback/Reviewer 路由与策略状态 |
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
| `/orchestrator handback` | 手动将控制权交还给 Planner |
| `/orchestrator reset` | 重置当前会话覆盖项，恢复全局默认配置 |

### Agent 工具（自动注入）

- `orchestrator_handoff_to_executor`：Planner（或处于 `reviewing` 阶段的独立 Reviewer）调用，提交计划或定向修复指令（支持可选 `mode` (`auto`/`inline`/`isolated`/`self`)、`resumeWorkerId`、`review` (`auto`/`required`/`skip`)、`targetFiles`、`verifyCommand`、`replanIf`）。其中 `self` 供 Planner 在主观审美/UI 手感或 `<=5` 文件微调时直接单轮执行；其余模式将控制权移交给同会话 Executor 或隔离 Worker。
- `orchestrator_handback_to_planner`：Executor（或在 Direct 模式下需要升级规划时）遇到阻碍、需要决策或触发 `Re-plan if:` 时调用，带着上下文与进展切回 Planner。

---

## 配置与边界

- 全部配置键（含 `executionMode` / `maxParallelWorkers` / `fallbackExecutor*` / `blockShellInPlan` / `maxHandoffsPerTurn` / `compactBeforePlannerTokens` / `failoverConsecutiveErrors` / `reviewer*`）与默认值见 [docs/CONFIG.md](docs/CONFIG.md)。
- 只读守卫的真实边界、冷启动行为、成本估算假设见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 与 [docs/DETAIL.md](docs/DETAIL.md)。
- 兼容性：DSH `>=0.2.2-rc.2 <0.3.0-0`、Node.js `>=22`（通过 `engines` 声明，越界会被宿主拒装/禁用）。

### 兼容矩阵

| 插件版本 | 支持的 DSH 宿主 | Node.js | 备注 |
|---|---|---|---|
| `v0.8.6`（当前） | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 拦截 `inline` 模式 `wait_agent` 死锁（无后台子 agent 时硬拦截并明确提示 `YOU are now the Executor`）；拦截 `isolated` 运行期间的 `wait_agent` 轮询以及 `mode: "self"` / `inline` 抢占。 |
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

> **安装建议**：推荐通过 `dsh plugin add github:godfatherqyx/dsh-orchestrator` 从本仓库安装，本地开发安装与 npm 同名旧包说明见 [docs/INSTALL.md](docs/INSTALL.md)。

## 常见问题（FAQ）

<details>
<summary><strong>1. 为什么有些模型在控制中心显示 <code>high (fixed)</code> 而不是下拉框？</strong></summary>

DSH-Orchestrator 会通过运行时接口读取每个模型实际支持的 `reasoningEfforts`。如果某供应商只暴露了单一固定强度（例如仅 `high`），界面会自动锁定并显示 `fixed` 徽章，避免下发无效参数。
</details>

<details>
<summary><strong>2. 如果我使用的是包月 / Token Plan 套餐，节省金额如何计算？</strong></summary>

插件提供 `billingMode`（`auto` / `api` / `token-plan` / `free`）视角，可统计省下的旗舰配额步数；同时默认按公开 API 标价（$/1M tokens）计算反事实节省金额、编排税（`Orchestration Tax`）与 `Cost / Passed Turn`。胶囊面板对免费 Executor 组合直接放行并提示未定价模型，你也可以在 **Models & Pricing** 标签页中自定义任意模型费率。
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
