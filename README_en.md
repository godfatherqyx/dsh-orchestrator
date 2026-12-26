# DSH-Orchestrator

[简体中文](README.md) · **English**　|　[Install](docs/INSTALL.md#english) · [Commands](docs/DETAIL.md#commands) · [Configuration](docs/CONFIG.md) · [Changelog](CHANGELOG.md)

**Use a lower-cost model for routine work and save flagship capacity for decisions that need it.** DSH-Orchestrator lets you assign planning, execution and optional final review to different models in one DeepSeek Harness (DSH) conversation. Simple follow-ups can go straight to the Executor.

Say you need to fix CSV export: preserve Chinese headers, leave null cells blank and keep JSON output unchanged. With item-level verification enabled, the Planner can separate those requirements, the Executor can edit the code and run checks, and the progress panel can show which items have evidence and which still need review.

## Quick start

| Release source | Declared DSH range | Node.js | Required host service |
| --- | --- | --- | --- |
| [v1.2.0-alpha.2](https://github.com/godfatherqyx/dsh-orchestrator/releases/tag/v1.2.0-alpha.2) | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | `remoteAccess` |

1. Download **Source code (zip)** from the release above and extract it. In DSH, open **Plugins → Add plugin** and select the extracted project root. Use this repository's source, not the similarly named npm package. [Installation and upgrades](docs/INSTALL.md#english)
2. In a new conversation, open **Orchestrator** beside the composer. Choose a Planner and an Executor and enable orchestration for this session. A separate final Reviewer is optional.
3. Enter `/orchestrator status` to check both model routes and the current mode. Send slash commands one at a time in **DSH chat**, not in a terminal.

Prefer commands? List the available models first, then replace both placeholders with actual `provider/model` routes. A successful `pair` enables orchestration for this session.

```text
/orchestrator models
/orchestrator pair <planner> <executor>
/orchestrator status
```

Try a task that needs no file access:

> Rewrite this notice as one sentence. Keep both times and the late-entry rule. Return text only, without editing files or running commands. Notice: Registration opens at 09:00 and closes at 17:00. Late entries will not be accepted.

## When is orchestration worth it?

| Task | Suggested approach |
| --- | --- |
| A quick question, rewrite or small edit | `/orchestrator exec once` sends the next turn straight to the Executor. Use `exec` to stay in Direct mode and `plan` to return. |
| Design tradeoffs or changes across files | Start with the default `auto` mode. The Planner breaks down the work, the Executor implements it, and the default `smart` policy triggers final review when needed. |
| Work that depends on this conversation or needs item-by-item checks | `/orchestrator mode inline` keeps execution in the current context. Enable contracts separately for item-level verification. |
| Independent subtasks | `/orchestrator mode isolated` uses Workers with separate contexts and requires host `spawn` support. Workers **share the workspace**. Avoid concurrent edits to the same file. |

`self` lets the Planner perform a particular handoff itself. It is not a session mode. Use `/orchestrator help` for available commands or `/orchestrator off` to disable orchestration for this session.

## How do I know the task is done?

Enabling orchestration does not enable contracts. For item-by-item verification like the CSV example, send these commands before starting a new task:

```text
/orchestrator mode inline
/orchestrator approve on
/orchestrator contract on
```

- `approve on` asks you to confirm the plan before handoff. **It does not authorize file writes or shell commands.** Ordinary read-only guards are not a substitute for a host sandbox.
- `contractMode` defaults to `off`. Turning it `on` applies from the next new task in eligible `auto` or `inline` sessions, not Direct mode or isolated Workers. Check that the Planner actually submitted an `orchestrator_contract`.
- In the right sidebar, read the [task stage](docs/TASK-PROGRESS.en.md) before the count. `1/1` with “Awaiting final review” is not done. If an action is pending, preview `/orchestrator contract reconcile` without options before considering a retry. `abandoned_unverified` is not a pass.

## What do the costs mean?

`/orchestrator usage` breaks down usage by role and model. **Impact** estimates spending from recorded usage and rates, then compares it with a hypothetical Planner-only run. A missing price displayed as `$0` does not mean free. Session budget warnings are not hard per-request limits.

In the [historical v0.8.6 benchmark](https://github.com/godfatherqyx/dsh-orchestrator-benchmark/blob/main/docs/report-v086-summary.en.md), orchestration caught omissions on some tasks. On others, a lower-cost model passed every case on its own at lower cost. Those results predate contracts and do not predict savings for this version.

## Further reading

- **Use and troubleshooting:** [Command reference](docs/DETAIL.md#commands) · [Settings and defaults](docs/CONFIG.md) · [Known limitations](docs/LIMITATIONS.md) · [Upgrade and rollback](docs/UPGRADE.md#english)
- **Project:** [Project goals (Chinese)](docs/strategy/PROJECT-GOALS.zh.md) · [Contributing](CONTRIBUTING.md) · [Report an issue](https://github.com/godfatherqyx/dsh-orchestrator/issues) · [MIT license](LICENSE)
