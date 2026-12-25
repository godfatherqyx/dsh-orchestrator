<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<h1 align="center">DSH-Orchestrator</h1>

<p align="center">
  Assign models to planning, execution and final review in DeepSeek Harness (DSH). Inspect progress, verification evidence and estimated costs per session.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-3b82f6?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-10b981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/License-MIT-8b5cf6?style=flat-square" alt="MIT License" />
  <img id="Version-1.1.2" src="https://img.shields.io/badge/Version-1.1.2-3b82f6?style=flat-square" alt="Version 1.1.2" />
</p>

---

> **`dsh-orchestrator v1.1.2` is released.** Anchors [project goals and tradeoff rules](docs/strategy/PROJECT-GOALS.zh.md) and delivers the four [v1.1.1 review Appendix A](docs/strategy/Review-v1.1.1.zh.md) fixes: mutating tasks require current `after` evidence with honest verification summaries, strict step-1 init ordering and pre-snapshot tool visibility sync on returns to planning, single command identity from check plan through execution receipt (including simulated Windows `pwsh`-only and idempotent POSIX/Windows `pytest` isolation), and `writeFault` separation from quota `used` counts plus dynamic-limit sidebar rendering. [Changelog](CHANGELOG.md) · [Install Guide](docs/INSTALL.md) · [Config Reference](docs/CONFIG.md)

## Quick start

These are ordinary usage notes for a separately authorized, isolated setup, not strict-host configuration or a live test plan. Enter slash commands in the DSH conversation, not a terminal.

1. Open **Orchestrator** in the composer of a new conversation. Choose a Planner and Executor from the configured models and check their thinking efforts. The host must provide `remoteAccess`. Only the host owner can change global settings or prices.
2. Enter `/orchestrator on`, then check routes and mode with `/orchestrator status`. Enabling orchestration does not enable contracts. `contractMode` defaults to `off`.
3. For item-level verification, toggle contract mode directly in the Control Center, composer popover, or right sidebar, or enter `/orchestrator mode auto` (or `inline`), `/orchestrator approve on` and `/orchestrator contract on`. On the next new task, confirm the Planner actually submitted a contract. Plan approval does not authorize file writes or shell commands.
4. Example: “Condense this notice into two sentences. Keep both times, return text only and do not edit files.” Include the notice and inspect the proposal and result. Compare [Task Progress](docs/TASK-PROGRESS.en.md) in the sidebar with `/orchestrator status`. For pending actions, preview `/orchestrator contract reconcile` without options. Do not resend.

## Roles and execution paths

Ordinary handoffs run in the same session (`inline`) or use `spawn` for isolated Workers (`isolated`, up to three in parallel by default). Contracts run in eligible `auto` or `inline` sessions (`inline` always assigns the Executor rather than `self`), not Direct mode or isolated Workers. The ordinary features and legacy handoffs below do not expand strict-host permissions.

| Phase / Role | Role | Capabilities & Guardrails | Example Models |
| :--- | :--- | :--- | :--- |
| **Planning** | Frontier Architect | Structural allow-list read-only guardrails (wrapper unwrapping, pipe-to-shell detection, fail-closed unparseable args) keep focus on codebase exploration and handoff contracts | Claude Opus / GPT-6.2 / Gemini Pro / Qwen Max |
| **Execution (`Inline` / `Isolated Workers`)** | Executor | Uses only tools permitted by the host. Workers support `targetFiles` conflict checks and `resumeWorkerId` rework. A separate context does not isolate the filesystem. | DeepSeek Flash / Qwen Coder / Gemini Flash |
| **Fallback Executor (Optional)** | Seamless Failover | Automatically takes over on 429 rate limits or upstream errors and supports seamless mid-execution model swap resume | Backup fast economical model |
| **Final Review (Optional Reviewer)** | Rigorous Code Reviewer | Defaults to Planner or uses a dedicated Reviewer in read-only `reviewing` phase to inspect `git diff`, out-of-bounds edits, and real foreground Bash exit codes (`tools/post-execute`); `maxFinalReviewRounds` (default 2) caps both Planner & dedicated Reviewer | Planner or GPT Codex / Claude Opus |
| **Handback & Checkpoint** | Adaptive Recovery | Automatically switches back to the Planner on `Re-plan if:`, consecutive-error failover, or every N steps | Built-in state machine + tool hooks |

### Workflow Architecture

```mermaid
flowchart LR
    U["User Turn"] --> P["Planner (Read-Only Guard)"]
    P -->|"Inline handoff"| E["Inline Executor (same session)"]
    P -->|"Ordinary handoff (spawn)"| W["Isolated Workers (separate contexts)"]
    E -->|"429 / Upstream Failover"| F["Fallback Executor"]
    F --> E
    E -->|"Blocker / Failover / Every N Steps"| P
    E -->|"Review as required by policy"| R["Final Review (Planner / dedicated Reviewer)"]
    W -->|"Settled + Summary"| R
    R -->|"Human confirmation outstanding"| H["Awaiting approval"]
    R -->|"All requirements met and settled"| D["Completed"]
    R -->|"Actionable Defects (max 2 rounds)"| E
    R -->|"resumeWorkerId Warm Rework"| W
```

---

## Benchmark Results (`v0.8.6`)

In our standalone open-source benchmark suite ([dsh-orchestrator-benchmark](https://github.com/godfatherqyx/dsh-orchestrator-benchmark)), we completed **5 formal `n = 3` campaigns (396 valid adjudicated records total)** on `DSH-Orchestrator v0.8.6` (`deeeb1e`):
- **Dev Set (12 tasks × 3 runs)**: Real GitHub PRs from `click`, `ky`, and `commander.js` (10 Core single-turn tasks including 3-reviewer blinded rubrics on `T07`/`T08`, plus 2 Extension multi-turn & high-context tasks `E01`/`E02`).
- **Held-out Blind Suite (6 tasks × 3 runs)**: 6 unseen tasks across `blinker`, `clsx`, and `supports-color`, adding **D1/D2 cheap-first escalation baselines** (`10m / $1` or `14m / $1` Stage-1 stop threshold, `25m / $4` total cap).

### Dev Core Track Summary (10 tasks × 3 runs = 30 cells/arm, `v0.8.6`)

| Model Pair (Planner + Executor) | Pass Rate (A / B / C) | 10-Task Mean Sum USD (A / B / C) | \$/pass (A / B / C) | Cost Saving (C vs A) | Frontier Steps Saved | Mean Rework (C) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`gpt-6.2-sol` + `gpt-6-luna`** | **80% / 53% / 80%** | $3.95 / $0.16 / **$2.34** | $0.493 / $0.030 / **$0.292** | **41%** | **68%** | `0.33` |
| **`gpt-6.2-astra` + `gpt-6-luna`** \* | 80% / 53%\* / 70% | $9.09 / $0.16\* / $7.26 | $1.136 / $0.030\* / $1.038 | **20%** | **79%** | `0.03` |
| **`gpt-6.2-sol` + `deepseek-v4.1-flash`** \* | 80%\* / **93%** / 80% | $3.95\* / **$1.25** / $2.95 | $0.493\* / **$0.134** / $0.368 | **25%** | **70%** | `0.10` |

> \* **Reuse & Route Transparency**: Dev G3 reuses Arm B (`gpt-6-luna`) from Dev G2; Dev G4 reuses Arm A (`gpt-6.2-sol`) from Dev G2 and had 25 additional Core `harness_error` attempts on `workbuddy` (all-attempt `$/pass`: `$0.138` for B, `$0.427` for C). On blinded quality rubrics (`T07`/`T08`), Arm C (`4.33–4.87`) consistently outscored standalone Arm B (`3.47–4.53`).

### Held-out Blind Suite Summary (6 unseen tasks × 3 runs = 18 cells/arm, with D1/D2)

| Campaign (Stage-1 Threshold) | Pass Rate (A / B / C / D1 / D2) | \$/pass (A / B / C / D1 / D2) | P90 Wall (A / B / C / D2) | Key Takeaway |
| :--- | :---: | :---: | :---: | :--- |
| **G2 `Sol + Luna`** (`10m/$1`) | **94%** / 83% / **94%** / 83% / 83% | $0.115 / **$0.007** / $0.089 / $0.007 / $0.007 | 235s / 257s / 411s / 281s | On `H05` (compat + docs), `Luna` triggered 3/3 `publicGate` false-passes; **`Arm C` recovered 100% while saving 23% cost & 44% frontier steps vs A** |
| **G4 `Sol + DS Flash`** (`14m/$1`, `qwen-token-plan-cn`) | 94%\* / **100% / 100%** / – / **100%** | $0.115\* / **$0.024** / $0.095 / – / **$0.025** | 235s / **132s** / 172s / 137s | On a fast, stable route, standalone `DS Flash` scored 18/18; **`B`/`D2` is ~4× cheaper and faster P90 than `C`** |

### Key Takeaways & Honest Boundaries

- **When Upfront Orchestration (`Arm C`) Wins**: When the cheap Executor is notably weaker than the flagship or when complex contracts (CJS/ESM/TS/docs) slip past lightweight public tests (`Sol + Luna`), `Arm C` preserves flagship reliability (Dev `80%`, Held-out `94%`) while cutting cost by **23%–41%** and frontier steps by **44%–68%**.
- **When Cheap-First / Direct (`B / D2`) Wins**: When the cheap model is already strong on a low-latency route (`DeepSeek-V4.1-Flash` on `qwen-token-plan-cn`), running the cheap model first and escalating only on failure beats upfront flagship planning on both cost (`$0.024–$0.025/pass` vs `$0.095/pass`) and P90 latency (`132–137s` vs `172s`). Use `/orchestrator exec` for direct execution inside an orchestrated session.
- **Upgrading the Planner Alone (`Sol → Astra6.2`)** cut frontier steps further (`79%`) and reduced rework (`0.03`), but lowered Dev Core pass (`80% → 70%`) and raised `$/pass` to `$1.038`.
- **Full Reports**: See [report-v086-summary.en.md](https://github.com/godfatherqyx/dsh-orchestrator-benchmark/blob/main/docs/report-v086-summary.en.md) for full per-task breakdowns and provenance disclosures.
- **Historical Benchmark Scope**: All `396` runs above measured **`v0.8.6` (`deeeb1e`, declared in `engines.dsh` as `<0.3.0-0` without `contractMode`)** and do not represent `v0.9.0` results under `contractMode: off / record / on` or DSH `0.3.0-rc.2`.

---

## Key Features

### 1. Control Center & Thinking Effort Selection

- **3-Step Quick Start, Scenario Presets & Execution Mode Cards**: First-time setup offers a 3-step guide with one-click suggested pair, 3 scenario presets (`Balanced Auto (Recommended)` / `Heavy Isolated Waves` / `Strict High-Assurance`), `Auto / Inline / Isolated` execution mode cards (with `maxParallelWorkers`), a live **Host Capabilities** health strip (probing `ctx.compaction` and `ctx.subagents` + `spawn`), and storage health banners (corrupt backup / newer-version protection).
- **4-Role Routing, Thinking Effort & Round-Trip Economics**: Independently configure **Planner**, **Executor**, optional **Fallback Executor**, and optional **Reviewer** (Final Review only; defaults to Planner) with **Thinking Efforts**, plus server-authoritative **price-gap ratio and round-trip break-even estimates** (showing both warm-return and cold-return break-even steps, warning automatically when `<3×` on metered APIs).
- **Composer Quick Popover & Per-Session Side Panel**: Toggle orchestration, swap models, or adjust thinking effort from the **Orchestrator** chip in the input bar; open the live per-session side panel (top-right **Orchestrator** header icon, `+` sidebar guide, or popover **Side Panel**) to inspect next-turn forecasts, `200K+` switch-tax warnings, live **Isolated Worker cards** (status, modified files, one-click Stop), Direct mode toggle, active plan, session cost breakdown, and timeline.
- **Same-Session Direct Executor Mode**: For simple follow-ups or Q&A inside an already-orchestrated session, use `/orchestrator exec` (sticky) or `/orchestrator exec once` (next turn only) to stay on Executor with **zero prompt-prefix mutation and zero context injection** (tracked as `Single`, excluded from counterfactual orchestration savings; escalates back to Planner if stuck).
- **Granular Policies & Guardrails**: Configure consecutive-error auto-failover (`failoverConsecutiveErrors`, default `3`), periodic checkpoints (`reviewEverySteps`), upgraded smart final review (`finalReview: smart / always / off` — covers errors, handbacks, multi-handoffs, missed/failed `verifyCommand`, nonzero foreground Bash exit codes via `tools/post-execute`, out-of-bounds edits outside `targetFiles`, `>= 3` unverified writes, or `review: "required"`), native idle pre-return compaction (`ctx.compaction.compactNow`, `compactBeforePlannerTokens` default `120K`, non-zero floor `20K`, with timeout & stale-turn guards), allow-list read-only planning guard (`enforceReadOnlyInPlan`), and optional user approval (`requireUserApproval`).
- **Per-Role × Per-Model Token & Cost Breakdown**: Both Impact and Sessions & Timeline (plus `/orchestrator usage`) break down steps, input composition (uncached / cache read / cache write), output, hit rate, and spend per model within each role (`Planner / Executor / Reviewer / Single`).

---

### 2. Impact Quantification & Cost Savings

**Impact** estimates costs from host usage records and model rates, then compares them with a hypothetical Planner-only run. These estimates are not provider invoices.

| Metric | Description |
| :--- | :--- |
| **Est. Net Savings** | Actual spend includes every cold-start prefill in full; the counterfactual baseline & **Switch Tax** are **estimates** (same-trajectory re-pricing at Planner rates with steady-state cache ratios capped at `98%` / `90%` fallback; does not reflect step inflation or reduction across models). Direct `Single` steps are excluded from orchestrated savings. |
| **Parent-Child Merging & Retry Accounting** | Automatically folds Isolated Worker child steps, cache metrics, and costs into the parent session and global Impact; counts billed `assistant/attempt` retries and stream-only usage while separating logical `stepCount` from `attemptCount` |
| **Step Offload Rate** | Percentage of total agent steps offloaded to the economical Executor model |
| **Overall / Steady / Switch Cache** | Primary KPI displays true **Overall** cache hit rate, paired with **per-session** (no cross-session interleaving) **Same-Route Steady** (model + thinking effort) hit rate and **Switch S1** hit rate / count / uncached tokens |
| **Role × Model Token & Cost Breakdown** | Visual stacked bars by role plus a full `Planner / Executor / Reviewer / Single` × `provider/model` table detailing steps, input composition, output, hit rate, and spend (merging multiple reasoning efforts per model with effort tags) |
| **Orchestration Tax & Cost / Completed Turn** | Separates `Orchestration Tax` (`switchTax + reviewer + rework`) and `Cost / Completed Turn` (`actualUsd / completedTurns`, `null`/blank when `completedTurns === 0`; `impact` exposes both `costPerCompletedTurn` and legacy alias `costPerPassedTurn`, while per-session objects and CSV expose `costPerPassedTurn`), supports `billingMode` (`api` / `token-plan` / `free`) for quota-based plans, and tracks empirical model-pair **Track Records** |
| **First-Pass & Quality Warnings** | Tracks Executor first-pass completion rate and auto-failovers; warns when first-pass rate drops below 70%, unpriced models exist, or prefix-fallback `approximate` pricing is used |

---

### 3. Sessions & Timeline Inspector

A clean **Master-Detail** inspector for debugging and reviewing orchestrated runs:

- **Searchable Session Rail**: Filter by session ID, plan summary, or route (`planning`, `executing`, `reviewing`, `direct`, `off`) with folded Worker step counts and savings badges (`—` when no cache telemetry is available).
- **Role × Model Table & Per-Step Waterfall**: Inspect per-model token/cost usage inside each role alongside color-coded Planner (blue), Executor (green), and Reviewer (purple) step bars with hover details.
- **Connected Event Timeline, Modified Files & Verification Evidence**: Vertical rail recording handoffs, Worker spawns/stops/settlements, idle compactions, auto-failovers, and final reviews, paired with tracked `Modified files`, exit-code-backed `Verification evidence` status, and a collapsible `Active Plan` viewer.

---

### 4. Auto-Discovered Models & Pricing

- **Live Runtime Discovery**: Automatically reads all configured DSH providers and models, enriching each entry via `resolveModelInfo` with context windows, vision/multimodal badges, supported thinking efforts, and runtime provider cost metadata.
- **Built-in & Custom Rates**: Ships with reference pricing (`$/1M` tokens for input, cache read, cache write, and output; verified `2026-12-03`), flags prefix-fallback estimates as `approximate`, and lets the host owner override rates in the UI.

---

## File review and authorization

- If no supported shell is available, or `self` remains in Planning with `blockShellInPlan` enabled, reject infeasible contract checks, including plans awaiting binding and `verifyCommand`. Do not drop or weaken checks. Withdraw undispatched work and preserve older pending actions for reconciliation.
- Both [host controls](docs/CONFIG.md#host-only-config-fields) default to off. `createOnlyTarget` requires a trusted blank host, no interfering plugins, one main session and no external connections. Inherit only native `read`, `glob`, `grep` and `write`. The Agent adds `orchestrator_contract` locally as its actual role permits. No legacy handoff or child Agents. Plan approval cannot turn that batch into an execution step. Creating the target exclusively via native `write` requires a fresh step and separate write approval.
- After a violation lock, `guard_stopped` means incomplete even at full count. Counts may be unknown. Stop dispatch and manually inspect artifacts and pending actions; do not auto-retry. `maxHostModelAttempts` caps shared `llm/stream` admissions per plugin lifetime. The host owner can check used, remaining and actual limit refusals in the session sidebar, not infer HTTP requests, steps or costs.
- For a file item with `verifyBy: reviewer`, `deliverAt` must exactly match a relative file path in `writeTargets`. A returned draft needs a real change to the original file and a fresh final review. Revising the plan or rewriting identical bytes does not count. A change detected after approval but before settlement revokes approval and pauses the task without reverting the file.
- During cold-start archiving, temporarily selecting the Executor does not grant write access. If the first proposal becomes stale and the queued proposal is refused, routing should return to the Planner. An out-of-scope write may reach disk before the task is frozen and escalated. This is not a filesystem sandbox.
- See [usage and rollback](docs/UPGRADE-1.0.0.en.md) to check the file, revision and settlement. A live file test requires fresh authorization.

---

## Slash Commands & Agent Tools

### `/orchestrator` Commands

| Command | Description |
| :--- | :--- |
| `/orchestrator status` | Show session phase, progress, mode, host capabilities, routes and policies. Points the owner to the sidebar for host quota, without printing global counts. |
| `/orchestrator usage` | Print per-role × per-model token, cache-hit, and cost breakdown for this session (including merged child Workers) |
| `/orchestrator on` / `off` | Enable or disable orchestration for the current session (stops running Isolated Workers on `off`) |
| `/orchestrator mode <auto\|inline\|isolated>` | Switch execution mode (`auto`, `inline`, or `isolated` Worker) |
| `/orchestrator stop-worker <workerId>` | Stop a running Isolated Worker |
| `/orchestrator set <role> <model> [effort]` | Alias form to configure a role route (`planner`/`executor`/`fallback`/`reviewer`) |
| `/orchestrator exec [once]` | Switch to Direct Executor in the same session (`once` restores Orchestrated mode after one turn; escalates if stuck) |
| `/orchestrator plan` | Return from Direct Executor to Orchestrated Planner mode |
| `/orchestrator pair <planner> <executor> [--custom]` | Set both Planner and Executor models for the session |
| `/orchestrator planner <model> [effort] [--custom]` | Update Planner model and optional reasoning effort |
| `/orchestrator executor <model> [effort] [--custom]` | Update Executor model and optional reasoning effort |
| `/orchestrator fallback <model\|off> [effort] [--custom]` | Set or clear optional Fallback Executor for 429/upstream errors |
| `/orchestrator reviewer <model\|planner\|off> [effort] [--custom]` | Set or clear dedicated Final Review model (`planner`/`off` reverts to Planner) |
| `/orchestrator models` | List all auto-discovered models across DSH providers |
| `/orchestrator review <N\|off>` | Set periodic checkpoint interval in steps (`0`/`off` = event-driven, recommended) |
| `/orchestrator final-review <smart\|always\|off>` | Set final review policy (alias `final`; uses dedicated Reviewer if set) |
| `/orchestrator compact <120k\|off>` | Set Executor pre-return compaction threshold before Planner / Reviewer (`20k` min non-zero floor) |
| `/orchestrator slim` | Immediately slim long chat history via the cheap Executor to cut future turn costs |
| `/orchestrator brief` | Generate a de-noised clean-slate handoff brief when a turn stalls or reworks repeatedly |
| `/orchestrator export [json\|csv]` | Export session telemetry and cost audit report in JSON or CSV |
| `/orchestrator budget <usd\|off> [steps]` | Set soft per-session USD and Planner-step budget caps |
| `/orchestrator failover <N\|off>` | Auto-failover to Planner after N consecutive Executor tool errors |
| `/orchestrator approve <on\|off>` | Toggle user approval prompt before handing off to Executor |
| `/orchestrator contract <off\|record\|on\|reconcile>` | Switch contract mode (`off` default disables new contract dispatches immediately; `record` logs observations from next new task; `on` enables `orchestrator_contract` for eligible sessions from next new task); `reconcile` runs read-only preview first, then uses exact `--task`/`--gen`/`--action` for `--settle` (matching terminal evidence only) or `--abandon` (after human side-effect inspection; archived as `abandoned_unverified`, not acceptance pass) |
| `/orchestrator handback` | Manually hand control back to the Planner |
| `/orchestrator reset` | Clear session overrides and restore global defaults |

### Agent Tools

These are ordinary paths. Strict mode never falls back to legacy tools. Stop and check configuration if the expected contract is absent.

- `orchestrator_handoff_to_executor`: Used under `contractMode: off / record` by the Planner (or dedicated Reviewer in `reviewing` phase) to submit a structured plan or targeted fix instructions (with optional `mode` (`auto`/`inline`/`isolated`/`self`), `resumeWorkerId`, `review` (`auto`/`required`/`skip`), `targetFiles`, `verifyCommand`, `replanIf`). `self` lets the Planner handle subjective aesthetic/UI taste or `<=5`-file tweaks in a single turn; other modes hand off to Inline Executor or an Isolated Worker.
- `orchestrator_contract`: Applies when `contractMode: "on"` and the session is eligible (ready orchestrator, `executionMode === "auto"`, non-`direct`, zero active workers before activation, context `< autoIsolatedContextTokens`, and `hostCapabilities.contractReady !== false`). Role and phase determine which of `submit`, `bind`, `escalate` and `review` are available. The Executor cannot self-review. An active contract replaces the legacy handoff and disables the Agent tool `orchestrator_handback_to_planner`, not manual `/orchestrator handback`. Ready but ineligible sessions fall back to legacy handoff. A session that is not ready cannot hand off. Stalled or leftover `pendingActionId`s block new dispatches. Inspect them first with the read-only `/orchestrator contract reconcile` preview.
- `orchestrator_handback_to_planner`: Called by the Executor (or during Direct mode escalation) when blocked or when a `Re-plan if:` condition is met (blocked during active contract execution).

---

## Configuration and boundaries

- All config keys (including `executionMode` / `maxParallelWorkers` / `fallbackExecutor*` / `blockShellInPlan` / `maxHandoffsPerTurn` / `compactBeforePlannerTokens` / `failoverConsecutiveErrors` / `reviewer*`) and defaults: [docs/CONFIG.md](docs/CONFIG.md).
- The real boundary of the read-only guard, cold-restart behavior, and cost-estimation assumptions: [docs/LIMITATIONS.md](docs/LIMITATIONS.md) and [docs/DETAIL.md](docs/DETAIL.md).
- Compatibility: DSH `>=0.2.2-rc.2 <0.4.0-0`, Node.js `>=22` (declared `engines`, not a tested range). Requires `remoteAccess`. The optional peer `@deepseek-ai/dsh-llm` is mandatory in strict mode: use the same module instance providing `isAgentLoopRequest` as the Agent loop.
- Budgets & Metrics: `sessionBudgetUsd` / `sessionBudgetPlannerSteps` are configured via `/orchestrator budget` (CLI) or Control Center, viewed via `/orchestrator status`, and surface soft 80% warning / 100% alert indicators in the UI (step budgets are soft reminders only; under `contractMode: "on"`, only `sessionBudgetUsd > 0` checks currently recorded session spend in exact decimal fixed-point before `orchestrator_contract submit` dispatch — neither pre-reservation nor a per-request hard cap). Zero-handoff `self` turns and `paused` / `partial` / aborted contract turns stay out of `completedTurns` (`0, 0, 0`): non-pure-`self` turns that actually enter contract execution require `deliver_done` (`verified`) to increment `completedTurns`, whereas turns on the legacy path (including fallback when `contractMode: "on"` does not activate) follow legacy finalized non-`self` counting without guaranteeing an external acceptance pass. USD spend still accumulates when `completedTurns === 0` while per-turn cost is `null` (blank in CSV); `impact` exposes both `costPerCompletedTurn` and legacy alias `costPerPassedTurn`, while per-session objects and CSV only expose `costPerPassedTurn`.

### Compatibility matrix

Historical rows reflect packaging time. One later RC9 reviewer-only live task without commands reached `3/3` (`done` / `verified`), but continued after a tool denial. That one-time exception establishes neither compliance nor a result for `1.0.0` or RC10. [Evidence limits](docs/LIMITATIONS.md#strict-file-acceptance)

| Plugin version | Declared DSH range | Node.js | Notes |
|---|---|---|---|
| `v1.1.2` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Anchors [project goals](docs/strategy/PROJECT-GOALS.zh.md) & PR tradeoff template; fixes PR 1–4: mutating tasks require valid `after` evidence with honest summaries, strict step-1 & pre-snapshot planning tool sync, single check command identity (simulated Windows `pwsh` & idempotent `pytest` isolation), quota `writeFault` vs `used` separation and dynamic-limit sidebar display. |
| `v1.1.1` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Bugfix release addressing `inline` `checkPlanGate`, contract denial guard-stop routing, tool visibility sync, durable corrupt quota lock + sync writes, Windows pre-approval isolation helpers, approval mode/config pinning, Worker reconcile details, and non-owner `storageHealth` allow-list. |
| `v1.1.0` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Official release. Ordinary-mode turn-scoped guard stop (`stopTurnOnGuardViolation`), read-only tool hiding (`hideDisallowedToolsInPlan`), UI contract controls & reconcile card, optional persistent host quota (`persistHostQuota`), unified 4-store health, `inline` contract mode support, and Windows test isolation. |
| `v1.0.0-rc.10` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Separate offline candidate. Dedicated violation lock, tool and request checks, owner-only host quota. |
| `v1.0.0` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Local build only. Requires `remoteAccess`. The declared range does not imply testing on every host. |
| `v1.0.0-rc.9` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Unpublished. At packaging time, RC9 was for offline review only and had not yet been live-tested. See the note above for the subsequent live run and its one-time exception. Rejects infeasible contract checks and adds two optional host fields. Still requires `remoteAccess`. |
| `v1.0.0-rc.8` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Unpublished. The live 4+1 case reached `4/5`, awaiting human confirmation, not complete. The reviewer-only case did not establish verified completion and settlement. |
| `v1.0.0-rc.7` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Unpublished. Failed live testing. Do not roll back to this build. In one handoff, the model switched automatically and the file met requirements, but final review was skipped and progress was lost in the same turn. |
| `v1.0.0-rc.6` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Unpublished. One live text-only scenario. File delivery blockers remain in the original candidate. |
| `v1.0.0-rc.5` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Unpublished. The smoke test did not complete handback. Standard DSH `0.3.0-rc.4` Web and Desktop include `remoteAccess`. The plugin stays inactive without it. |
| `v1.0.0-rc.4` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | After independent QA passed, a standard-host test found that the missing `remoteAccess` declaration caused owner access to be denied. RC4 QA does not cover RC5. |
| `v1.0.0-rc.3` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Independent QA: conditional GO for pre-release checks only. This does not cover RC4. |
| `v0.9.1` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Controlled `escalate` handback, `machine / reviewer / human` verification split, per-check input digests, single-use test plans and final artifact checks. |
| `v0.9.0` | `>=0.2.2-rc.2 <0.4.0-0` | `>=22` | Add `contractMode: off \| record \| on` (default `off`), isolated observation & contract ledgers, SHA-256 evidence validation, 10-priority `decide()` engine, and `/orchestrator contract`, while keeping `telemetry.json` v1 wire format unchanged. |
| `v0.8.6` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Block `wait_agent` deadlocks in inline Execution without an active subagent, block Planning `wait_agent` polling while managed `isolated` Workers run, and refuse `mode: "self"` / `inline` preemption during active Workers. |
| `v0.8.5` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | P1–P3 read-only shell guard hardening (unwrap `CI=1`/`timeout`/`nice` prefixes before inspecting wrapped shells/`ssh`; tighten `sort`/`uniq`/`yq`/`sed`/`awk`/`git remote`/`gh`/`go`/`cargo`/`npm` subcommand rules; restrict `final_review` `verifyCommand` pass-through to safe runners with audit history), plus benchmark version/`n`/cost-per-pass transparency in README |
| `v0.8.4` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Counterfactual `plannerOnlyUsd` verbosity cap (`1.5×` observed Planner avg output) & Planner steady-hit normalization for Executor steps, plus read-only shell guard fixes for `command -v`/`-V`, `uv python list|find|dir`, and `exit`/`return` |
| `v0.8.3` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Six benchmark-driven fixes: per-wave `waveSteps` reset on `resumeWorkerId`, read-only shell guard fixes + `final_review` `verifyCommand` pass-through, safe `verifyCommand` normalization, deleted temp OOB filtering, `>=100K` auto-isolation priority + escalating 15-step planning nudges, and Worker shell-edit tracking |
| `v0.8.2` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Composer capsule `pairEconomics` fix (free-Executor exemption, unpriced model hints, RPC race & live refresh), `mode: "self"` runtime scope guardrail, expanded Go/Python/Java/Kotlin/C#/Ruby test-file regex, dynamic export version & docs/CI sync |
| `v0.8.1` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Planner intelligence (`auto` deterministic routing, `mode: "self"`), anti-thrashing governance (micro-edit/1-tool loop audits, 45-step checkpoints, Worker 25/40/50-step governance), prose `verifyCommand` classification & skeptical evidence-first review |
| `v0.8.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Append-only telemetry WAL & restart Worker reconciliation, `direct_exit` pre-slim & KV-cache cooling tips, plan-coverage & test-integrity audits, clean-slate briefs (`/orchestrator brief`), orchestration tax & cost/passed-turn, subscription/free billing perspective, soft budgets (`/orchestrator budget`), empirical pair track records, JSON/CSV export (`/orchestrator export`), and modular `client-src/` |
| `v0.7.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Zero-friction cost guardrails (80% tier-cliff auto-slimming, `>=100K` auto-isolation, pre-switch auto-slimming + cold-prefill guard, `/orchestrator slim`), `workspaceRoot` & `turnModifiedFiles` out-of-bounds fixes, per-segment Planner savings, and beginner intent UX |
| `v0.6.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Host-contract fixes (`prompt`, `origin: 'subagent'`, `tools/post-execute` exit codes, `assistant/attempt`), allow-list read-only guard, `__proto__` & serialized persistence hardening, round-trip break-even, and cross-OS CI |
| `v0.5.1` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Hotfix Cordis v4 `static inject` array syntax fixing `/api/orchestrator/*` HTTP 404; includes all `v0.5.0` Isolated Worker & UI upgrades |
| `v0.5.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Isolated Worker execution (`spawn` + `sendMessage` resume + parallel overlap guard), parent-child telemetry merging, out-of-bounds review & simplified UI |
| `v0.4.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Direct mode, native host idle compaction, `fallbackExecutor` failover, per-session right sidebar, atomic model switches & hardened guards |
| `v0.3.3` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Optional dedicated Reviewer loop + per-role-model token/cost breakdown & v0.3.2 follow-up hardening |
| `v0.3.1`–`v0.3.2` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Unified config SSOT, conservative cold restart, approval/route consent, honest cost model |
| `v0.3.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=18` (historical declaration, now corrected) | Pinned an exact typert peer; upgrade to latest is recommended |

> **Build identity:** Check the version and archive SHA-256 against the handoff manifest. Compatibility is not permission to install. [Package identity and limits](docs/INSTALL.md).

## FAQ

<details>
<summary><strong>1. Why do some models show <code>high (fixed)</code> instead of a thinking effort dropdown?</strong></summary>

DSH-Orchestrator queries `resolveModelInfo` for each model's supported `reasoningEfforts`. When a provider exposes only a single fixed effort (such as `high`), the UI renders a `fixed` badge so unsupported effort values are never sent.
</details>

<details>
<summary><strong>2. How are savings calculated on subscription / Token Plan providers?</strong></summary>

Orchestrator supports `billingMode` (`auto` / `api` / `token-plan` / `free`) to track saved frontier quota steps alongside reference API rates (`$/1M` tokens), `Orchestration Tax`, and `Cost / Completed Turn` (legacy alias `costPerPassedTurn`). The composer capsule handles free-Executor pairs directly and flags unpriced models; you can also customize any model's rates inline under **Models & Pricing**.
</details>

<details>
<summary><strong>3. Does switching models mid-session break KV-Cache?</strong></summary>

DSH preserves the full conversation history across switches. During continuous execution phases, the Executor typically sees 85%–95%+ steady-state KV-Cache hit rates (empirical, not guaranteed). Keeping the default event-driven mode (`reviewEverySteps = 0`) together with `compactBeforePlannerTokens` (default `120K`) minimizes unnecessary switches and cuts cold-start prefill cost when returning to Planner or Reviewer.
</details>

<details>
<summary><strong>4. When should I use same-session <code>Inline</code> vs <code>Isolated Worker</code>?</strong></summary>

Keep the default `Auto` mode: small edits, debugging, or steps tightly coupled to the current conversation stay **Inline**, while multi-file independent tasks or heavy refactors spawn clean **Isolated Workers** with zero parent switch tax or context bloat. Parallel workers check `targetFiles` and live `modifiedFiles` to prevent file collisions, and `resumeWorkerId` lets you reuse a Worker's warm cache for follow-up fixes.
</details>

---

## License

Released under the [MIT License](./LICENSE).
