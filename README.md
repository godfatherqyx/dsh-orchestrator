<p align="center">
  <img src="./docs/social-preview.png" alt="DSH-Orchestrator — High-Tier Planning, Low-Tier Execution for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README_en.md">English</a>
</p>

<h1 align="center">DSH-Orchestrator</h1>

<p align="center">
  将双阶段 <strong>Planner ↔ Executor</strong> 模型编排原生带入 DeepSeek Harness (DSH)：<br/>
  用顶级推理模型做只读规划与验收，用高性价比快速模型完成执行与验证，单会话无缝交接并量化节省成本。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-3b82f6?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-10b981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/License-MIT-8b5cf6?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Version-0.3.2-f59e0b?style=flat-square" alt="Version 0.3.2" />
</p>

---

## 为什么使用 DSH-Orchestrator？

在真实编码任务中，全程使用昂贵的旗舰推理模型既慢又贵；而全程使用轻量模型又容易在架构设计、边界条件与多文件重构中迷失方向。

**DSH-Orchestrator** 在同一个 DSH 会话内自动完成**职责分离与动态路由**：

| 阶段 | 角色定位 | 权限与能力 | 典型模型搭配 |
| :--- | :--- | :--- | :--- |
| **Planning / Review** | 旗舰规划与验收者 | 启用只读工具守卫，专注读码调研、制定完整方案与最终验收 | Claude Opus / GPT-5.3 / Gemini Pro / Qwen Max |
| **Execution** | 高速经济执行者 | 解锁全部文件编辑、终端与构建测试工具，按步落地并跑通验证 | Qwen3 Coder Plus / Gemini Flash / GPT Mini |
| **Handback & Checkpoint** | 自动回退与检查点 | 遇到 `Re-plan if:` 触发条件或每 N 步自动切回 Planner 复核 | 自动状态机 + 工具拦截 |

### 工作流架构

```mermaid
flowchart LR
    U["用户发起请求"] --> P["Planner 阶段（只读守卫）"]
    P -->|"提交方案: orchestrator_handoff_to_executor"| E["Executor 阶段（全工具解锁）"]
    E -->|"遇到阻塞: orchestrator_handback_to_planner"| P
    E -->|"每 N 步检查点"| P
    E -->|"任务完成 + Final Review"| R["Planner 最终验收"]
    R -->|"通过"| D["Done"]
    R -->|"发现遗漏"| E
```

---

## 核心功能一览

### 1. 控制中心与思考强度选择

<p align="center">
  <img src="./docs/control-center.png" alt="Control Center & Thinking Effort Selection" width="100%" />
</p>

- **双模型 / 可选独立终审模型、思考强度与价差回本测算**：分别为 **Planner**、**Executor** 以及可选的 **Reviewer**（仅在 Final Review 阶段启用，默认沿用 Planner）选择任意已注册供应商的模型与 **思考强度**，并实时计算当前配对的**价差倍数与 100K 上下文回本步数**（价差 `<3×` 时自动给出按量 API 收益预警）。
- **底部输入框快捷弹窗**：无需离开对话界面，点击聊天框左下角 **Orchestrator** 胶囊即可为当前会话快速切换开启状态、模型组合与思考强度。
- **策略细粒度控制**：支持配置连续工具报错自动熔断（`failoverConsecutiveErrors`，默认连续 3 次报错自动交回 Planner 止损）、每 `N` 步自动复核（`reviewEverySteps`）、智能按需终审（`finalReview: smart / always / off`）、高上下文收尾预压缩（`compactBeforePlannerTokens`，默认 `120K`）、规划阶段只读守卫（`enforceReadOnlyInPlan`）以及交接前人工确认（`requireUserApproval`）。
- **分角色 × 分模型 Token 与成本明细**：Impact 与 Sessions 详情页（以及 `/orchestrator usage`）均按 `Planner / Executor / Reviewer` 展开每个实际使用模型的步数、输入构成（未命中/读缓存/写缓存）、输出、命中率与费用。

---

### 2. 效果量化与成本节省（Impact）

<p align="center">
  <img src="./docs/impact-analytics.png" alt="Impact Quantification & Cost Savings" width="100%" />
</p>

不再停留在体感猜测——**Impact** 面板基于真实每步用量数据，按反事实（Counterfactual）口径精确量化编排收益：

| 指标 | 说明 |
| :--- | :--- |
| **净节省成本（Net Savings）** | 实际混合花费全额计入所有冷启动成本；反事实基准与 **Switch Tax** 为**估算值**（按同会话同模型稳态 `cacheRead`/`cacheWrite` 比例还原，上限 `98%`、无同模型样本时默认 `90%`），而 `switchUncachedTokens` 展示切换首步真实观测的未缓存 Token 绝对量 |
| **执行卸载率（Step Offload Rate）** | 统计由低成本 Executor 承担的步骤占比（典型经验范围 70%–95%，非保证值） |
| **全量 / 稳态 / 切换缓存三指标** | 主数字展示真实**全量缓存命中率**（Overall），并拆出**同模型（含思考强度）连续稳态命中率**（Steady）与**切换首步命中率 / 切换次数 / 消耗未缓存 Token**（Switch S1） |
| **分角色 Token 构成** | 可视化展示 Planner 与 Executor 各自的 `Cache Read` / `Uncached Input` / `Cache Write` / `Output` 分布与单会话 ROI 明细 |

---

### 3. 会话与时间线检视（Sessions & Timeline）

<p align="center">
  <img src="./docs/sessions-timeline.png" alt="Sessions & Timeline Inspector" width="100%" />
</p>

采用 **Master-Detail** 分栏架构，清晰追踪每一次状态流转与单步开销：

- **左侧会话列表**：支持按会话 ID 或阶段搜索过滤，一目了然查看当前阶段徽章（`plan` / `execute` / `review` / `done`）、步数与节省比例。
- **单步瀑布图（Step Waterfall）**：用不同颜色直观区分 Planner 与 Executor 的每一步执行轨迹，悬浮即可查看模型、Token、缓存命中率与单步费用。
- **垂直时间线（Timeline Rail）**：完整记录 `idle → plan → execute → review → done` 的每一次交接、检查点与回退原因，并支持一键折叠查看当前 `Active Plan`。

---

### 4. 自动发现可用模型与实时定价（Models & Pricing）

<p align="center">
  <img src="./docs/models-pricing.png" alt="Auto-Discovered Models & Pricing" width="100%" />
</p>

- **自动读取用户环境**：启动后自动从 DSH 运行时拉取你已配置的全部供应商与模型列表，并通过 `resolveModelInfo` 补全上下文窗口（Context Window）、视觉/多模态能力与支持的思考强度。
- **内置 + 自定义价格覆盖**：内置主流模型输入、缓存读取、缓存写入与输出单价（$/1M tokens），同时支持在界面中直接点击 `Edit` 覆盖任意模型的自定义费率（或接入订阅制/Token Plan 实际成本）。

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
| `/orchestrator status` | 查看当前会话的编排阶段、模型与步数统计 |
| `/orchestrator on` / `off` | 开启或关闭当前会话的编排器 |
| `/orchestrator pair <planner> <executor>` | 一键设置当前会话的 Planner 与 Executor 模型 |
| `/orchestrator planner <model>` / `executor <model>` | 单独修改 Planner 或 Executor 模型 |
| `/orchestrator models` | 列出当前 DSH 已发现的所有可用模型 |
| `/orchestrator review <N\|off>` | 设置每 N 步触发一次检查点复核（或关闭） |
| `/orchestrator final <smart\|always\|off>` | 设置结束前 Planner 终审策略（推荐 `smart`：仅异常/回退时触发） |
| `/orchestrator compact <120k\|off>` | 设置高上下文切回 Planner 前由 Executor 预压缩的阈值 |
| `/orchestrator failover <N\|off>` | 设置 Executor 连续工具报错 N 次后自动熔断切回 Planner |
| `/orchestrator readonly <on\|off>` | 开启或关闭规划阶段的只读工具守卫 |
| `/orchestrator handback` | 手动将控制权交还给 Planner |
| `/orchestrator reset` | 重置当前会话覆盖项，恢复全局默认配置 |

### Agent 工具（自动注入）

- `orchestrator_handoff_to_executor`：Planner 完成方案后调用，携带结构化计划与 `Re-plan if:` 触发条件移交控制权。
- `orchestrator_handback_to_planner`：Executor 在遇到阻碍、需要决策或触发 `Re-plan if:` 时调用，带着上下文与进展切回 Planner。

---

## 配置与边界

- 全部配置键（含 `blockShellInPlan` / `maxHandoffsPerTurn` / `compactBeforePlannerTokens` / `failoverConsecutiveErrors`）与默认值见 [docs/CONFIG.md](docs/CONFIG.md)。
- 只读守卫的真实边界、冷启动行为、成本估算假设见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md) 与 [docs/DETAIL.md](docs/DETAIL.md)。
- 兼容性：DSH `>=0.2.2-rc.2 <0.3.0-0`、Node.js `>=22`（通过 `engines` 声明，越界会被宿主拒装/禁用）。

### 兼容矩阵

| 插件版本 | 支持的 DSH 宿主 | Node.js | 备注 |
|---|---|---|---|
| `v0.3.1`（当前） | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | 已按 0.2.2-rc.5 验证；含配置统一、冷重启保守回落与成本口径加固 |
| `v0.3.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=18`（历史声明，现已更正） | 固定版本 peer 锁定过 typert，建议升到 0.3.1 |

> **npm 包名提示**：推荐用 `dsh plugin add github:godfatherqyx/dsh-orchestrator` 安装。非 scope 包名 `dsh-orchestrator` 在 npm 上有更早的发布历史（2026-08/09），若从 npm 安装请先核对发布者与版本，避免装到同名旧包；本仓库的发布权与版本历史尚未在 README 中给出正式承诺，如有疑问以 GitHub 仓库为准。

## 常见问题（FAQ）

<details>
<summary><strong>1. 为什么有些模型在控制中心显示 <code>high (fixed)</code> 而不是下拉框？</strong></summary>

DSH-Orchestrator 会通过运行时接口读取每个模型实际支持的 `reasoningEfforts`。如果某供应商只暴露了单一固定强度（例如仅 `high`），界面会自动锁定并显示 `fixed` 徽章，避免下发无效参数。
</details>

<details>
<summary><strong>2. 如果我使用的是包月 / Token Plan 套餐，节省金额如何计算？</strong></summary>

插件默认按公开 API 标价（$/1M tokens）计算反事实节省金额与卸载比例，用于直观衡量高阶模型算力的节约效果；你也可以在 **Models & Pricing** 标签页中点击对应模型的价格进行自定义覆盖。
</details>

<details>
<summary><strong>3. 跨供应商切换模型会丢失上下文或破坏缓存吗？</strong></summary>

DSH 会在同会话内保留完整对话历史并自动适配消息格式；Executor 连续执行期间典型经验范围为 85%–95%+ 的稳态 KV-Cache 命中率（非保证值）。配合合理设置 `reviewEverySteps`（如 6–8 步），可以最大化减少冷启动切换次数。
</details>

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
