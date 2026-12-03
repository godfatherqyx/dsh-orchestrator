<p align="center">
  <img src="./docs/social-preview.png" alt="DSH-Orchestrator — High-Tier Planning, Low-Tier Execution for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<h1 align="center">DSH-Orchestrator</h1>

<p align="center">
  Native <strong>Planner ↔ Executor</strong> (plus optional dedicated <strong>Reviewer</strong>) model orchestration for DeepSeek Harness (DSH):<br/>
  Plan with frontier reasoning models, execute and test with fast economical models, optionally verify with a dedicated Reviewer — in one session with quantified ROI.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-3b82f6?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-10b981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/License-MIT-8b5cf6?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Version-0.5.1-f59e0b?style=flat-square" alt="Version 0.5.1" />
</p>

---

## Why DSH-Orchestrator?

Running an entire coding session on a frontier reasoning model is slow and expensive, while running everything on a lightweight model risks architectural drift and missed edge cases.

**DSH-Orchestrator** separates planning from execution inside a single DSH session:

| Phase | Role | Capabilities & Guardrails | Example Models |
| :--- | :--- | :--- | :--- |
| **Planning** | Frontier Architect | Read-only tool guardrails keep focus on codebase exploration and structured handoff contracts | Claude Opus / GPT-6.2 / Gemini Pro / Qwen Max |
| **Execution** | Fast Economical Implementer | Unlocks full file editing, shell, and test execution tools to carry out the plan step-by-step | DeepSeek Flash / Qwen Coder / Gemini Flash |
| **Final Review (Optional Reviewer)** | Rigorous Code Reviewer | Defaults to Planner, or uses a dedicated Reviewer (e.g. GPT series) in read-only `reviewing` phase to inspect `git diff` & verification evidence and send concrete fixes back to Executor (capped at 2 rounds/turn) | Planner or GPT Codex / Claude Opus |
| **Handback & Checkpoint** | Adaptive Recovery | Automatically switches back to the Planner on `Re-plan if:`, consecutive-error failover, or every N steps | Built-in state machine + tool hooks |

### Workflow Architecture

```mermaid
flowchart LR
    U["User Turn"] --> P["Planner Phase (Read-Only Guard)"]
    P -->|"orchestrator_handoff_to_executor"| E["Executor Phase (All Tools Unlocked)"]
    E -->|"Blocker / Failover: handback / auto-failover"| P
    E -->|"High-ctx compact"| E
    E -->|"Periodic N-step Checkpoint"| P
    E -->|"Turn Complete + Final Review"| R["Final Review (Planner or Dedicated Reviewer, Read-Only)"]
    R -->|"Verified"| D["Done"]
    R -->|"Actionable Defects (handoff, max 2 rounds)"| E
```

---

## Key Features

### 1. Control Center & Thinking Effort Selection

<p align="center">
  <img src="./docs/control-center.png" alt="Control Center & Thinking Effort Selection" width="100%" />
</p>

- **Per-Role Models (incl. Optional Reviewer), Thinking Effort & Pair Economics**: Independently configure **Planner**, **Executor**, and an optional dedicated **Reviewer** (used only for Final Review; defaults to Planner when unset) with **Thinking Efforts**, plus live **price-gap ratio and 100K-context break-even step estimates** (warning automatically when `<3×` on metered APIs).
- **Composer Quick Popover & Per-Session Side Panel**: Toggle orchestration, swap models, or adjust thinking effort from the **Orchestrator** chip in the input bar; click the top-right **Orchestrator** header icon, the right-sidebar `+` guide, or **Side Panel** in the popover to open a live per-session side panel (dockable/floating) showing phase, Direct mode toggle, active plan, session cost breakdown, and timeline.
- **Same-Session Direct Executor Mode**: For simple follow-ups or Q&A inside an already-orchestrated session, use `/orchestrator exec` (sticky) or `/orchestrator exec once` (next turn only) to stay on Executor with **zero prompt-prefix mutation and zero context injection** (tracked as `Single`, excluded from counterfactual orchestration savings; escalates back to Planner if stuck).
- **Granular Policies**: Configure consecutive-error auto-failover (`failoverConsecutiveErrors`, default `3`), periodic checkpoints (`reviewEverySteps`), upgraded smart final review (`finalReview: smart / always / off` — triggers on errors, handbacks, multi-handoffs, missed/failed `verifyCommand`, `>= 3` unverified write calls, or `review: "required"`), pre-return Executor compaction (`compactBeforePlannerTokens`, default `120K`), read-only planning guard (`enforceReadOnlyInPlan`), and optional user approval before handoff (`requireUserApproval`).
- **Per-Role × Per-Model Token & Cost Breakdown**: Both Impact and Sessions & Timeline (plus `/orchestrator usage`) break down steps, input composition (uncached / cache read / cache write), output, hit rate, and spend per model within each role (`Planner / Executor / Reviewer / Single`).

---

### 2. Impact Quantification & Cost Savings

<p align="center">
  <img src="./docs/impact-analytics.png" alt="Impact Quantification & Cost Savings" width="100%" />
</p>

See the real impact of orchestration with counterfactual cost analytics:

| Metric | Description |
| :--- | :--- |
| **Est. Net Savings** | Actual spend includes every cold-start prefill in full; the counterfactual baseline & **Switch Tax** are **estimates** (same-trajectory re-pricing at Planner rates with steady-state cache ratios capped at `98%` / `90%` fallback; does not reflect step inflation or reduction across models). Direct `Single` steps are excluded from orchestrated savings. |
| **Step Offload Rate** | Percentage of total agent steps offloaded to the economical Executor model |
| **Overall / Steady / Switch Cache** | Primary KPI displays true **Overall** cache hit rate, paired with **Same-Route Steady** (model + thinking effort) hit rate and **Switch S1** hit rate / count / uncached tokens |
| **Role × Model Token & Cost Breakdown** | Visual stacked bars by role plus a full `Planner / Executor / Reviewer` × `provider/model` table detailing steps, input composition, output, hit rate, and spend (merging multiple reasoning efforts per model with effort tags) |
| **First-Pass & Quality Warnings** | Tracks Executor first-pass completion rate and auto-failovers; warns when first-pass rate drops below 70% or unpriced models are present |

---

### 3. Sessions & Timeline Inspector

<p align="center">
  <img src="./docs/sessions-timeline.png" alt="Sessions & Timeline Inspector" width="100%" />
</p>

A clean **Master-Detail** inspector for debugging and reviewing orchestrated runs:

- **Searchable Session Rail**: Filter by session ID, plan summary, or route (`planning`, `executing`, `reviewing`, `off`) with step counts and savings badges.
- **Role × Model Table & Per-Step Waterfall**: Inspect per-model token/cost usage inside each role alongside color-coded Planner (blue), Executor (green), and Reviewer (purple) step bars with hover details.
- **Connected Event Timeline & Verification Evidence**: Vertical rail recording handoffs, pre-return compactions, auto-failovers, and final reviews, paired with observed `Verification evidence` status and a collapsible `Active Plan` viewer.

---

### 4. Auto-Discovered Models & Pricing

<p align="center">
  <img src="./docs/models-pricing.png" alt="Auto-Discovered Models & Pricing" width="100%" />
</p>

- **Live Runtime Discovery**: Automatically reads all configured DSH providers and models, enriching each entry via `resolveModelInfo` with context windows, vision/multimodal badges, and supported thinking efforts.
- **Built-in & Custom Rates**: Ships with reference pricing (`$/1M` tokens for input, cache read, cache write, and output) and supports inline rate overrides directly in the UI.

---

## Installation

### Option 1: Install from GitHub via DSH CLI (Recommended)

```bash
dsh plugin add github:godfatherqyx/dsh-orchestrator
```

> To target a specific DSH profile (e.g., `desktop`):
> ```bash
> dsh plugin --profile desktop add github:godfatherqyx/dsh-orchestrator
> ```

Restart **DeepSeek Harness** after installation to see **Orchestrator** in the left sidebar and the composer input bar.

### Option 2: Install from Local Clone

```bash
git clone https://github.com/godfatherqyx/dsh-orchestrator.git
cd dsh-orchestrator
dsh plugin --profile desktop add "$(pwd)"
```

---

## Slash Commands & Agent Tools

### `/orchestrator` Commands

| Command | Description |
| :--- | :--- |
| `/orchestrator status` | Show current session phase, Planner/Executor/Reviewer routes, and policies |
| `/orchestrator usage` | Print per-role × per-model token, cache-hit, and cost breakdown for this session (including child Workers) |
| `/orchestrator on` / `off` | Enable or disable orchestration for the current session |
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
| `/orchestrator compact <120k\|off>` | Set Executor pre-return compaction threshold before Planner / Reviewer |
| `/orchestrator failover <N\|off>` | Auto-failover to Planner after N consecutive Executor tool errors |
| `/orchestrator approve <on\|off>` | Toggle user approval prompt before handing off to Executor |
| `/orchestrator handback` | Manually hand control back to the Planner |
| `/orchestrator reset` | Clear session overrides and restore global defaults |

### Agent Tools

- `orchestrator_handoff_to_executor`: Called by the Planner (or dedicated Reviewer in `reviewing` phase) to submit a structured plan or targeted fix instructions (with optional `targetFiles`, `verifyCommand`, `replanIf`) and switch to the Executor.
- `orchestrator_handback_to_planner`: Called by the Executor when blocked or when a `Re-plan if:` condition is met.

---

## Configuration and boundaries

- All config keys (including `blockShellInPlan` / `maxHandoffsPerTurn` / `compactBeforePlannerTokens` / `failoverConsecutiveErrors` / `reviewer*`) and defaults: [docs/CONFIG.md](docs/CONFIG.md).
- The real boundary of the read-only guard, cold-restart behavior, and cost-estimation assumptions: [docs/LIMITATIONS.md](docs/LIMITATIONS.md) and [docs/DETAIL.md](docs/DETAIL.md).
- Compatibility: DSH `>=0.2.2-rc.2 <0.3.0-0`, Node.js `>=22` (declared via `engines`; out-of-range hosts are refused by DSH).

### Compatibility matrix

| Plugin version | Supported DSH host | Node.js | Notes |
|---|---|---|---|
| `v0.6.0` (current) | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Host-contract fixes (`prompt`, `origin: 'subagent'`, `tools/post-execute` exit codes, `assistant/attempt`), allow-list read-only guard, `__proto__` & serialized persistence hardening, round-trip break-even, and cross-OS CI |
| `v0.5.1` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Hotfix Cordis v4 `static inject` array syntax fixing `/api/orchestrator/*` HTTP 404; includes all `v0.5.0` Isolated Worker & UI upgrades |
| `v0.5.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Isolated Worker execution (`spawn` + `sendMessage` resume + parallel overlap guard), parent-child telemetry merging, out-of-bounds review & simplified UI |
| `v0.4.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Direct mode, native host idle compaction, `fallbackExecutor` failover, per-session right sidebar, atomic model switches & hardened guards |
| `v0.3.3` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Optional dedicated Reviewer loop + per-role-model token/cost breakdown & v0.3.2 follow-up hardening |
| `v0.3.1`–`v0.3.2` | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Unified config SSOT, conservative cold restart, approval/route consent, honest cost model |
| `v0.3.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=18` (historical declaration, now corrected) | Pinned an exact typert peer; upgrade to latest is recommended |

> **Install note**: prefer `dsh plugin add github:godfatherqyx/dsh-orchestrator` from this repository; see [docs/INSTALL.md](docs/INSTALL.md) for local setup and unscoped npm package notes.

## FAQ

<details>
<summary><strong>1. Why do some models show <code>high (fixed)</code> instead of a thinking effort dropdown?</strong></summary>

DSH-Orchestrator queries `resolveModelInfo` for each model's supported `reasoningEfforts`. When a provider exposes only a single fixed effort (such as `high`), the UI renders a `fixed` badge so unsupported effort values are never sent.
</details>

<details>
<summary><strong>2. How are savings calculated on subscription / Token Plan providers?</strong></summary>

Savings are computed using reference API token rates (`$/1M` tokens) to quantify frontier compute saved by offloading execution steps. You can customize any model's rates inline under **Models & Pricing**.
</details>

<details>
<summary><strong>3. Does switching models mid-session break KV-Cache?</strong></summary>

DSH preserves the full conversation history across switches. During continuous execution phases, the Executor typically sees 85%–95%+ steady-state KV-Cache hit rates (empirical, not guaranteed). Keeping the default event-driven mode (`reviewEverySteps = 0`) together with `compactBeforePlannerTokens` (default `120K`) minimizes unnecessary switches and cuts cold-start prefill cost when returning to Planner or Reviewer.
</details>

---

## License

Released under the [MIT License](./LICENSE).
