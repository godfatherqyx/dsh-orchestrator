# 安装与启用 · Installation

[简体中文](#简体中文) · [English](#english)

## 简体中文

### 1. 确认来源与环境

- 到 **[godfatherqyx/dsh-orchestrator 发布页](https://github.com/godfatherqyx/dsh-orchestrator/releases)** 选择版本，下载 **Source code (zip)** 并解压。不要仅凭包名从 npm 安装。发布标签和 `main` 可能有不同的修复，即使包内版本号相同。遇到问题请提供标签或提交号。
- 需要 Node.js `>=22`、DSH `>=0.2.2-rc.2 <0.4.0-0` 以及宿主的 `remoteAccess` 服务。版本范围是包的声明，不代表每个版本均已实测。[同级依赖与兼容性](LIMITATIONS.md#compatibility)
- 先在 DSH 中配置可用的模型。安装插件不提供模型或额度。若从旧版升级，先[核对未决动作并备份](UPGRADE.md)，不要让两个版本同时使用同一份存储。

### 2. 加载本地插件

1. 在目标 DSH 配置档中打开 **插件 → 添加插件**，选择解压后同时包含 `package.json` 和 `cordis.patch.yml` 的项目根目录，不要选择 `src` 子目录。发布源码已包含 `client.js`，常规安装不需要手动构建。
2. 核对插件名、来源目录、版本和启用状态。若 DSH 提示需要重载，按提示操作。安装影响该配置档；**插件已加载**和**当前会话已开启编排**是两件事。
3. 打开新会话，在对话框输入 `/orchestrator help`。能看到帮助后，按[快速上手](../README.md#快速上手)选择模型，用 `/orchestrator status` 核对。默认情况下，新会话编排和契约都关闭。

### 3. 排查常见问题

- **命令不可用**：检查当前配置档、插件是否已启用、宿主服务和版本。不要为消除警告强制绕过版本检查。
- **命令可用但未交接**：用 `/orchestrator models` 检查模型，再核对两条路由和本会话开关。只想改当前会话时，不必修改全局设置。
- **没有任务进度卡**：普通交接并不要求契约。先读[任务进度](TASK-PROGRESS.zh.md)，不要为刷新显示而重发任务。

专用严格模式不是普通安装步骤。请先阅读[宿主参数](CONFIG.md#host-only-config-fields)和[严格模式限制](LIMITATIONS.md#strict-file-acceptance)。从源码开发或验证请看[贡献指南](../CONTRIBUTING.md)。

## English

### 1. Check the source and requirements

- Choose a version from **[godfatherqyx/dsh-orchestrator releases](https://github.com/godfatherqyx/dsh-orchestrator/releases)**. Download **Source code (zip)** and extract it. Do not install by npm name alone. A release tag and `main` can differ even when the package version is identical. Include the tag or commit in bug reports.
- The package declares Node.js `>=22` and DSH `>=0.2.2-rc.2 <0.4.0-0`. The host must provide `remoteAccess`. The declared range is not a list of tested versions. [Peer dependencies and compatibility](LIMITATIONS.md#compatibility)
- Configure model access in DSH first. The plugin does not supply models or credits. If upgrading, [reconcile pending actions and take a backup](UPGRADE.md#english) before switching. Never run two versions against the same storage.

### 2. Load the local plugin

1. In the intended DSH profile, open **Plugins → Add plugin**. Select the extracted project root containing both `package.json` and `cordis.patch.yml`, not the `src` directory. Release sources include `client.js`; no manual build is needed for ordinary installation.
2. Check the plugin name, source directory, version and enabled state. Follow any reload instructions from DSH. Installation affects the profile. **Loading the plugin** and **enabling orchestration for a session** are separate steps.
3. Open a new conversation and enter `/orchestrator help` in chat. Once help appears, follow the [quick start](../README_en.md#quick-start) to select models and verify with `/orchestrator status`. Both orchestration in new sessions and contracts default to off.

### 3. Troubleshoot

- **Command missing:** Check the active profile, plugin state, host services and versions. Do not bypass compatibility checks to silence warnings.
- **Commands work but no handoff:** Run `/orchestrator models` and check both routes and the session toggle. Session changes do not require changing global settings.
- **No progress card:** Ordinary handoffs do not require a contract. Read [Task Progress](TASK-PROGRESS.en.md) before taking action. Do not resubmit just to refresh the display.

Dedicated strict mode is not part of ordinary installation. Read the [host settings](CONFIG.md#host-only-config-fields) and [strict-mode limitations](LIMITATIONS.md#strict-file-acceptance) first. For source builds and verification, see [Contributing](../CONTRIBUTING.md).
