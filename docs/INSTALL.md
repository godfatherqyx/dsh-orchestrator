# 1.0.0-rc.10｜本地包预检与加载 · Local package checks and loading

> **`dsh-orchestrator@1.0.0-rc.10` 是独立离线候选，未发布、未安装、未经实机验证。** 不假设存在远端版本、标签、注册表或市场安装入口。真实 DSH + 进程内模拟适配器零外联核验、实机验收、发布须分别另获授权。本文不授权加载、安装或测试。
>
> **`dsh-orchestrator@1.0.0-rc.10` is a separate offline candidate, not published, installed or live-tested.** Assume no remote release, tag, registry or marketplace entry. Real DSH with a zero-network in-process mock adapter, live acceptance and publication each require fresh authorization. These notes do not authorize loading, installation or testing.

## 核对来源 · Verify the source

先核对本地归档的 SHA-256 与随附清单，再核对包内 `package.json` 的名称和版本。包根目录应直接包含 `package.json` 和 `cordis.patch.yml`。基点 `6655a04` 不是归档摘要。不要借用 RC9 或另行封存的 `1.0.0` 摘要。截图仅在仓库中；严格宿主模板在包外单独交付，仅供审阅，不是可安装包、完整宿主或现有配置的补丁。

Compare the archive SHA-256 with its supplied manifest, then check the name and version inside `package.json`. The package root should directly contain `package.json` and `cordis.patch.yml`. Base `6655a04` is not an archive digest. Never reuse the digest of RC9 or the separately archived `1.0.0`. Screenshots are repository-only. The strict host template is delivered separately outside the package for review, not as an installable bundle, complete host or patch for an existing profile.

按 SemVer，`1.0.0-rc.10` 低于 `1.0.0`。不要指望自动升级，也不要覆盖旧版。先按[升级指南](UPGRADE-1.0.0.zh.md)停派发、核对未决动作并备份。另获准后只在全新隔离环境、独立存储中核对唯一目标版本。来源不受支持、依赖不符或身份不明就停止，不绕过检查。

SemVer places `1.0.0-rc.10` below `1.0.0`. Do not expect an automatic upgrade or overwrite an older copy. First [stop dispatches, reconcile pending actions and back up](UPGRADE-1.0.0.en.md). Only after separate approval, verify the sole expected version in a fresh isolated environment with independent storage. Stop if the source is unsupported, dependencies are incompatible or identity is uncertain. Do not bypass checks.

## 激活会读取存储 · Activation reads storage

### 中文

1. **宿主依赖。** 核对 Node.js ≥22、DSH `>=0.2.2-rc.2 <0.4.0-0` 和[四项必需、一项可选的同级依赖](LIMITATIONS.md#compatibility)。缺少 `remoteAccess` 时插件不激活。严格模式还必须与 Agent 循环共用提供 `isAgentLoopRequest` 的同一 `@deepseek-ai/dsh-llm` 模块实例。声明范围不是实测证明，不要为消除警告自行安装依赖。
2. **补丁只处理特定重名。** 只有另一个条目的包名同为 `dsh-orchestrator`、标识不同且未被禁用时，补丁才禁用本条目。它不会禁用旧副本，也不核验版本、摘要或权限。
3. **默认关闭不等于未加载。** 激活会读取配置和状态、回放遥测日志并核对冷启动前的任务。不得复用日常或历史测试的配置、凭据、存储、会话或工作区。改版本号或换安装目录无法隔离这些资料。

### English

1. **Host requirements.** Check Node.js ≥22, DSH `>=0.2.2-rc.2 <0.4.0-0` and the [four required peers and one optional peer](LIMITATIONS.md#compatibility). The plugin cannot activate without `remoteAccess`. Strict mode also requires the very same `@deepseek-ai/dsh-llm` module instance providing `isAgentLoopRequest` as the Agent loop. Declared ranges are not live evidence. Do not install packages to silence warnings.
2. **Narrow duplicate check.** The patch disables its own entry only if another enabled entry has the same package name (`dsh-orchestrator`) and a different ID. It does not disable older copies or verify versions, digests or permissions.
3. **Off by default is not unloaded.** Activation reads configuration and state, replays telemetry and reconciles prior work. Never reuse daily or previous test profiles, credentials, storage, sessions or workspaces. Changing the version or installation directory does not isolate data.

## 加载后核对 · After loading

常规环境另获准加载后，在新会话查看 **Orchestrator** 和 `/orchestrator status`，核对生效路由与模式。编排和契约默认均关闭。见[快速上手](../README.md#快速上手)。不要把该流程或历史配置套到严格宿主；下一关只核验[严格边界](LIMITATIONS.md#strict-file-acceptance)，不授权工作区写入、真实模型或外联。`getState` 原有计价路径在冷缓存时可访问目录，须由外层独立保证断网。

After separately authorized ordinary loading, check **Orchestrator** and `/orchestrator status` in a fresh conversation for the effective routes and mode. Orchestration and contracts both default to off. See [Quick start](../README_en.md#quick-start). Do not reuse this procedure or historical settings on a strict host. The next gate concerns [strict boundaries](LIMITATIONS.md#strict-file-acceptance) only, not workspace writes, real models or network access. Existing `getState` pricing can access the catalog on a cold cache. Enforce network isolation independently.
