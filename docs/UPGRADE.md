# 升级与回退 · Upgrade and rollback

[简体中文](#简体中文) · [English](#english)

## 简体中文

**关闭编排、停用插件和回退版本是三个不同的操作。** `/orchestrator contract off` 只阻止新的契约派发。关闭开关、停止 Worker 或恢复旧存储，都不会撤销已经发生的文件修改或外部操作。

### 升级前

1. 记录当前插件来源、版本或提交号、DSH 和 Node.js 版本以及实际 `storageDir`。保留可恢复的旧版本。先核对[安装要求](INSTALL.md)和[已知限制](LIMITATIONS.md)。
2. 停止发起新任务。在原会话检查 `/orchestrator status`、运行中的 Worker 和 `/orchestrator contract reconcile` **无参数预览**。对照任务、代次、动作、检查记录和实际文件。结果不明时不要重放、强制结算或放弃动作。
3. 确认没有写入者后，关闭宿主并一起备份配置、插件清单、完整存储目录和工作区。默认存储目录为 `$DSH_HOME/storages/dsh-orchestrator`，其中可能包括状态、遥测及 WAL、观察记录、契约和持久化额度。保留只读原件。

### 切换与核对

- 先在独立配置、存储和测试工作区验证新版本。不要让两个版本共用账本。即使没有启用编排，插件加载时也可能读取和恢复已有状态。
- 确认只启用目标版本。在新会话检查 `/orchestrator help` 和 `/orchestrator status`，核对模型、模式、权限和[额度](CONFIG.md#reading-the-host-limit)。启用 `persistHostQuota` 后，重新加载不代表额度会清零。
- 契约默认关闭。若需验证契约，按[快速上手](../README.md#如何确认任务做完了)在新任务中检查是否真正启用。对照[任务进度](TASK-PROGRESS.zh.md)和交付物；旧版缺失的证据不能当成通过。专用严格模式另有[验收前提](LIMITATIONS.md#strict-file-acceptance)，不得通过重启解除锁停。

### 需要回退时

若遇到新格式保护、账本损坏、重复派发、权限异常或结果无法核实，停止使用并保留升级后的独立快照。不要清空或手改账本。仅在确认旧版安全、兼容且获准后，在另一隔离环境用**升级前备份的副本**恢复。不要让旧版回写新版数据。重新核对未决动作、工作区差异和外部副作用后，再决定是否恢复工作。

`0.9.1` 有远程授权风险，不能作为面向不受信用户的回退目标。历史迁移细节：[0.9.1 命令与覆盖率限制](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/UPGRADE-0.9.1.zh.md) · [早期 1.x 文件验收与恢复演练](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/UPGRADE-1.0.0.zh.md)。

## English

**Turning orchestration off, disabling the plugin and rolling back a version are different operations.** `/orchestrator contract off` blocks new contract dispatches only. Turning off a switch, stopping a Worker or restoring storage cannot undo file changes or external actions.

### Before upgrading

1. Record the plugin source and version or commit, DSH and Node.js versions, and effective `storageDir`. Keep a recoverable copy of the old version. Check [requirements](INSTALL.md#english) and [known limitations](LIMITATIONS.md).
2. Stop starting new tasks. In the original conversation, inspect `/orchestrator status`, running Workers and the **read-only preview** from `/orchestrator contract reconcile` without options. Compare task, generation, action, checks and files. Do not replay, force settlement or abandon an action whose outcome is uncertain.
3. Once all writers are idle, shut down the host. Back up the configuration, plugin inventory, entire storage directory and workspace together. The default is `$DSH_HOME/storages/dsh-orchestrator`; it can contain state, telemetry and its WAL, observations, contracts and persisted quota. Keep the original backup read-only.

### Switch and verify

- Test the new version with separate configuration, storage and a disposable workspace first. Never run both versions against the same ledger. Activation can load and reconcile state even with orchestration disabled.
- Verify that only the intended version is enabled. In a new conversation check `/orchestrator help` and `/orchestrator status`, model routes, modes, permissions and [quota](CONFIG.md#reading-the-host-limit). Reloading does not imply a fresh allowance when `persistHostQuota` is enabled.
- Contracts default to off. To test them, follow the [quick start](../README_en.md#how-do-i-know-the-task-is-done) and verify actual activation on a new task. Compare [Task Progress](TASK-PROGRESS.en.md) with the deliverable. Missing evidence from older versions is not a pass. Dedicated strict mode has [additional prerequisites](LIMITATIONS.md#strict-file-acceptance); never restart to clear a guard stop.

### If rollback is necessary

If you encounter a newer schema, corrupt ledger, duplicate dispatch, unexpected access or an unverifiable result, stop and capture a separate post-upgrade snapshot. Do not clear or manually edit ledgers. Only restore a safe, compatible and approved version, in another isolated environment, using **a copy of the pre-upgrade backup**. Do not let an older version write to newer data. Reconcile pending actions, workspace differences and external effects before resuming.

`0.9.1` has remote authorization risks. Do not expose a rollback to untrusted users. See the [archived early 1.x file acceptance and recovery drill](https://github.com/godfatherqyx/dsh-orchestrator/blob/v1.1.2/docs/UPGRADE-1.0.0.en.md) for historical details.
