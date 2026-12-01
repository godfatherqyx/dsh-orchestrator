<p align="center">
  <img src="./docs/social-preview.png" alt="DSH-Orchestrator — High-Tier Planning, Low-Tier Execution for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<h1 align="center">DSH-Orchestrator</h1>

<p align="center">
  Native two-phase <strong>Planner ↔ Executor</strong> model orchestration for DeepSeek Harness (DSH):<br/>
  Plan and verify with frontier reasoning models, execute and test with fast economical models — in one session with quantified ROI.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-3b82f6?style=flat-square" alt="DeepSeek Harness Plugin" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-10b981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/License-MIT-8b5cf6?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Version-0.3.2-f59e0b?style=flat-square" alt="Version 0.3.2" />
</p>

---

## Why DSH-Orchestrator?

Running an entire coding session on a frontier reasoning model is slow and expensive, while running everything on a lightweight model risks architectural drift and missed edge cases.

**DSH-Orchestrator** separates planning from execution inside a single DSH session:

| Phase | Role | Capabilities & Guardrails | Example Models |
| :--- | :--- | :--- | :--- |
| **Planning / Review** | Frontier Architect & Verifier | Read-only tool guardrails keep focus on codebase exploration, decision-complete planning, and final verification | Claude Opus / GPT-5.3 / Gemini Pro / Qwen Max |
| **Execution** | Fast Economical Implementer | Unlocks full file editing, shell, and test execution tools to carry out the plan step-by-step | Qwen3 Coder Plus / Gemini Flash / GPT Mini |
| **Handback & Checkpoint** | Adaptive Recovery | Automatically switches back to the Planner on `Re-plan if:` triggers or every N steps | Built-in state machine + tool hooks |

### Workflow Architecture

```mermaid
flowchart LR
    U["User Turn"] --> P["Planner Phase (Read-Only Guard)"]
    P -->|"orchestrator_handoff_to_executor"| E["Executor Phase (All Tools Unlocked)"]
    E -->|"Blocker: orchestrator_handback_to_planner"| P
    E -->|"Periodic N-step Checkpoint"| P
    E -->|"Turn Complete + Final Review"| R["Planner Final Review"]
    R -->|"Verified"| D["Done"]
    R -->|"Gaps Found"| E
```

---

## Key Features

### 1. Control Center & Thinking Effort Selection

<p align="center">
  <img src="./docs/control-center.png" alt="Control Center & Thinking Effort Selection" width="100%" />
</p>

- **Per-Role Models (incl. Optional Reviewer), Thinking Effort & Pair Economics**: Independently configure **Planner**, **Executor**, and an optional dedicated **Reviewer** (used only for Final Review; defaults to Planner when unset) with **Thinking Efforts**, plus live **price-gap ratio and 100K-context break-even step estimates** (warning automatically when `<3×` on metered APIs).
- **Composer Quick Popover**: Toggle orchestration, swap models, or adjust thinking effort for the active conversation directly from the **Orchestrator** chip in the chat input bar.
- **Granular Policies**: Configure consecutive-error auto-failover (`failoverConsecutiveErrors`, default `3`), periodic checkpoints (`reviewEverySteps`), smart final review (`finalReview: smart / always / off`), pre-return Executor compaction (`compactBeforePlannerTokens`, default `120K`), read-only planning guard (`enforceReadOnlyInPlan`), and optional user approval before handoff (`requireUserApproval`).
- **Per-Role × Per-Model Token & Cost Breakdown**: Both Impact and Sessions & Timeline (plus `/orchestrator usage`) break down steps, input composition (uncached / cache read / cache write), output, hit rate, and spend per model within each role (`Planner / Executor / Reviewer`).

---

### 2. Impact Quantification & Cost Savings

<p align="center">
  <img src="./docs/impact-analytics.png" alt="Impact Quantification & Cost Savings" width="100%" />
</p>

See the real impact of orchestration with counterfactual cost analytics:

| Metric | Description |
| :--- | :--- |
| **Net Savings** | Actual spend includes every cold-start prefill in full; the counterfactual baseline & **Switch Tax** are **estimates** using the session's observed same-model `(cacheRead, cacheWrite)` ratio (capped at `98%`, falling back to `90%` with no same-model samples), while `switchUncachedTokens` reports exact observed switch prefill tokens |
| **Step Offload Rate** | Percentage of total agent steps offloaded to the economical Executor model |
| **Overall / Steady / Switch Cache** | Primary KPI displays true **Overall** cache hit rate, paired with **Same-Route Steady** (model + thinking effort) hit rate and **Switch S1** hit rate / count / uncached tokens |
| **Token & Cache Breakdown** | Visual stacked bars for `Cache Read`, `Uncached Input`, `Cache Write`, and `Output` by role, plus a per-session ROI table |

---

### 3. Sessions & Timeline Inspector

<p align="center">
  <img src="./docs/sessions-timeline.png" alt="Sessions & Timeline Inspector" width="100%" />
</p>

A clean **Master-Detail** inspector for debugging and reviewing orchestrated runs:

- **Searchable Session Rail**: Filter by session ID or phase (`plan`, `execute`, `review`, `done`) with step counts and savings badges.
- **Per-Step Waterfall**: Color-coded Planner vs. Executor step bars with hover details for model, tokens, cache hit rate, and step cost.
- **Connected Event Timeline**: Vertical rail recording every transition (`idle → plan → execute → review → done`), checkpoint, and handback reason, paired with a collapsible `Active Plan` viewer.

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
| `/orchestrator status` | Show current session phase, models, and step counts |
| `/orchestrator on` / `off` | Enable or disable orchestration for the current session |
| `/orchestrator pair <planner> <executor>` | Set both Planner and Executor models for the session |
| `/orchestrator planner <model>` / `executor <model>` | Update Planner or Executor model individually |
| `/orchestrator models` | List all auto-discovered models across DSH providers |
| `/orchestrator review <N\|off>` | Set periodic checkpoint interval in steps (or disable) |
| `/orchestrator final <smart\|always\|off>` | Set final review policy (`smart` triggers only on errors/handbacks) |
| `/orchestrator compact <120k\|off>` | Set Executor pre-return compaction threshold before Planner |
| `/orchestrator failover <N\|off>` | Auto-failover to Planner after N consecutive Executor tool errors |
| `/orchestrator readonly <on\|off>` | Toggle read-only tool guard during Planning phase |
| `/orchestrator handback` | Manually hand control back to the Planner |
| `/orchestrator reset` | Clear session overrides and restore global defaults |

### Agent Tools

- `orchestrator_handoff_to_executor`: Called by the Planner to submit a structured plan with `Re-plan if:` triggers and switch to the Executor.
- `orchestrator_handback_to_planner`: Called by the Executor when blocked or when a `Re-plan if:` condition is met.

---

## Configuration and boundaries

- All config keys (including `blockShellInPlan` / `maxHandoffsPerTurn` / `compactBeforePlannerTokens` / `failoverConsecutiveErrors`) and defaults: [docs/CONFIG.md](docs/CONFIG.md).
- The real boundary of the read-only guard, cold-restart behavior, and cost-estimation assumptions: [docs/LIMITATIONS.md](docs/LIMITATIONS.md) and [docs/DETAIL.md](docs/DETAIL.md).
- Compatibility: DSH `>=0.2.2-rc.2 <0.3.0-0`, Node.js `>=22` (declared via `engines`; out-of-range hosts are refused by DSH).

### Compatibility matrix

| Plugin version | Supported DSH host | Node.js | Notes |
|---|---|---|---|
| `v0.3.1` (current) | `>=0.2.2-rc.2 <0.3.0-0` | `>=22` | Verified on 0.2.2-rc.5; unified config, conservative cold restart, hardened cost model |
| `v0.3.0` | `>=0.2.2-rc.2 <0.3.0-0` | `>=18` (historical declaration, now corrected) | Pinned an exact typert peer; upgrade to 0.3.1 is recommended |

> **npm package name note**: prefer `dsh plugin add github:godfatherqyx/dsh-orchestrator`. The unscoped npm name `dsh-orchestrator` has an older registry history (2026-08/09); if you install from npm, verify the publisher and version to avoid an unrelated same-named package. The GitHub repository is authoritative.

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

DSH preserves the full conversation history across switches. During continuous execution phases, the Executor typically sees 85%–95%+ steady-state KV-Cache hit rates (empirical, not guaranteed). Tuning `reviewEverySteps` (e.g., 6–8) minimizes unnecessary cold-start switches.
</details>

---

## License

Released under the [MIT License](./LICENSE).
