# DSH-Orchestrator

**简体中文** · [English](README_en.md)　|　[安装](docs/INSTALL.md) · [命令](docs/DETAIL.md#commands) · [配置](docs/CONFIG.md) · [更新日志](CHANGELOG.md)

在 DeepSeek Harness（DSH）里，**让低成本模型承担日常工作，把旗舰额度留给需要判断的地方。** 你选好模型，插件在同一会话里安排规划、执行和按需复核。简单追问也可以直接交给执行者。

比如，你要修复 CSV 导出，既要保留中文表头、让空值留空，又不能改变 JSON 输出。启用逐项核验后，规划者可以先拆出这三条要求，执行者修改代码、运行检查。打开任务进度，就能分清哪些要求已有证据，哪些还在等复核。

## 快速上手

| 发布源码 | DSH 声明范围 | Node.js | 宿主服务 |
| --- | --- | --- | --- |
| [v1.2.0-alpha.3](https://github.com/godfatherqyx/dsh-orchestrator/releases/tag/v1.2.0-alpha.3) | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | `remoteAccess` |

1. 下载上方发布页的 **Source code (zip)** 并解压。在 DSH 的 **插件 → 添加插件** 中选择解压后的项目根目录。请认准这个仓库的源码，不要按同名 npm 包安装。[安装与升级说明](docs/INSTALL.md)
2. 打开新会话，在输入框旁的 **Orchestrator** 选择规划者（Planner）和执行者（Executor），开启当前会话的编排。你也可以单独指定终审模型（Reviewer）。
3. 输入 `/orchestrator status`，核对两条模型路由和当前模式。斜杠命令在 **DSH 对话框** 中逐条发送，不是在终端执行。

也可以只用命令配置。先列出可用模型，再将两个占位符替换为实际的 `供应商/模型`。`pair` 成功即启用当前会话。

```text
/orchestrator models
/orchestrator pair <planner> <executor>
/orchestrator status
```

第一次可以试一条不涉及文件的任务：

> 把这段通知改成一句话，保留两个时间和逾期规则。只返回正文，不改文件，不运行命令。原文：报名于 09:00 开始，17:00 截止。逾期不予受理。

## 什么时候值得编排？

| 你的任务 | 建议用法 |
| --- | --- |
| 简单问答、润色或一次小改动 | `/orchestrator exec once` 让执行者直接处理下一轮。持续直连用 `exec`，恢复规划用 `plan`。 |
| 需要权衡方案、跨文件修改 | 从默认的 `auto` 开始。规划者负责拆解，执行者实现，默认的 `smart` 策略按需触发终审。 |
| 实现强依赖当前对话，或要逐项核验 | `/orchestrator mode inline` 保留当前会话上下文。逐项核验还需单独开启契约。 |
| 多个相互独立的子任务 | `/orchestrator mode isolated` 使用独立上下文的 Worker，需要宿主支持 `spawn`。Worker **共享工作区**，不要同时修改同一文件。 |

`self` 是规划者在一次交接中自行执行的路径，不是可设置的会话模式。用 `/orchestrator help` 查看命令，用 `/orchestrator off` 关闭当前会话的编排。

## 如何确认任务做完了？

开启编排不会自动开启契约。若要像 CSV 示例那样逐项核验，在新任务开始前依次发送：

```text
/orchestrator mode inline
/orchestrator approve on
/orchestrator contract on
```

- `approve on` 让你在交接前确认方案，**不授予写文件或执行命令的权限**。普通模式的只读守卫也不能代替宿主沙箱。
- `contractMode` 默认 `off`。`on` 从下一项新任务起对符合条件的 `auto` 或 `inline` 会话生效，不覆盖直连和隔离 Worker。确认规划者实际提交了 `orchestrator_contract`。
- 在右侧[任务进度](docs/TASK-PROGRESS.zh.md)中先看阶段，再看数字。`1/1` 但「等待终审」仍未完成。有未决动作时，先用 `/orchestrator contract reconcile` 只读核对，不要直接重发。`abandoned_unverified` 表示已放弃、未核验，不算通过。

## 费用怎么看？

`/orchestrator usage` 按角色和模型列出用量。**Impact** 用记录到的用量和费率估算费用，再与假设全程使用规划者的费用比较。缺价时显示的 `$0` 不代表免费，预算提醒也不是逐次请求的硬上限。

[历史基准报告（v0.8.6）](https://github.com/godfatherqyx/dsh-orchestrator-benchmark/blob/main/docs/report-v086-summary.zh.md)里，编排曾帮助执行者发现遗漏，也有低成本模型直跑全部通过、反而更便宜的任务。这些结果来自引入契约之前，不能当作当前版本的节省承诺。

## 继续阅读

- **使用与排障**：[命令速查](docs/DETAIL.md#commands) · [配置与默认值](docs/CONFIG.md) · [已知限制](docs/LIMITATIONS.md) · [升级与回退](docs/UPGRADE.md)
- **参与项目**：[项目目标与取舍](docs/strategy/PROJECT-GOALS.zh.md) · [贡献指南](CONTRIBUTING.md) · [反馈问题](https://github.com/godfatherqyx/dsh-orchestrator/issues) · [MIT 许可](LICENSE)
