# DSH-Orchestrator v1.1.0 安装与启用指南 · Installation Guide

## 环境要求 · Requirements

- **Node.js**：`>=22`
- **DeepSeek Harness (DSH)**：`>=0.2.2-rc.2 <0.4.0-0`（需启用宿主 `remoteAccess` 服务）
- **同级依赖**：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/schemastery`；可选依赖 `@deepseek-ai/dsh-llm`（仅在严格 `createOnlyTarget` 专用模式下必需，且须与 Agent 循环共用同一模块实例）。

## 安装与加载 · Install & Load

1. 从仓库克隆或下载 GitHub Release 的 `dsh-orchestrator-1.1.0.tgz`（核对随附 `SHA-256`）。
2. 在 DSH 配置中加载插件包（包根目录包含 `package.json` 和 `cordis.patch.yml`）。插件默认处于关闭状态（`defaultEnabled: false`、`contractMode: 'off'`），不会在未配置路由时自动接管会话。
3. 若从源码运行，执行以下检查确认构建完整：

```sh
npm run build:client && npm run check && npm test
```

## 快速启用 · Quick Start

### 方式一：UI 操作（推荐）

1. 打开新会话，点击输入框左下角 **Orchestrator** 胶囊或控制中心，选择 **Planner** 与 **Executor** 模型及思考强度。
2. 开启编排开关；按需在「安全护栏」或右侧 **Orchestrator** 侧边栏切换：
   - **契约模式（`contractMode`）**：`off` / `record` / `on`（支持 `auto` 与 `inline`）。
   - **越界即中止本轮（`stopTurnOnGuardViolation`）**：守卫拦截越界调用后立即中止当前回合，下一条用户消息自动恢复。
   - **规划/终审阶段隐藏禁用工具（`hideDisallowedToolsInPlan`）**：在只读阶段对模型隐藏写入类工具与 CUA 工具（开启 `blockShellInPlan` 时一并隐藏 Shell）。

### 方式二：斜杠命令

```text
/orchestrator pair <planner> <executor>
/orchestrator mode auto
/orchestrator approve on
/orchestrator contract on
/orchestrator guard-stop on
/orchestrator hide-plan-tools on
/orchestrator status
```

## 存储与隔离 · Storage & Isolation

- 默认存储目录为 `$DSH_HOME/storages/dsh-orchestrator`（可通过宿主参数 `storageDir` 覆盖）。
- 包含 4 个独立存储：`state.json`、`telemetry.json`（含 JSONL WAL）、`observations/<sessionId>.jsonl`、`contracts/<sessionId>.json`；当启用 `persistHostQuota: true` 与 `maxHostModelAttempts` 时，额外写入 `host-quota.json`。
- 写入失败或账本损坏会在控制中心顶部显示存储健康告警；损坏文件自动备份为 `.corrupt-<timestamp>` 并拒绝覆盖。

## 专用严格模式 · Optional Strict Host Mode

如需单任务排他文件创建隔离，在专用空白宿主中同时配置宿主级参数 `maxHostModelAttempts`、`createOnlyTarget` 与可选 `persistHostQuota: true`。[详见配置参考](CONFIG.md#host-only-config-fields)与[严格边界说明](LIMITATIONS.md#strict-file-acceptance)。
