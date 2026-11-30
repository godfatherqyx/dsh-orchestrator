# DSH-Orchestrator (v0.3.0)

DSH-Orchestrator brings two-phase **Planner ↔ Executor** orchestration natively into DeepSeek Harness (DSH).

## How it works

1. **Planning Phase (Planner model)**: When a user turn starts, DSH switches the session to your chosen high-tier **Planner** model and applies the configured **Thinking Effort** (`reasoningEffort`). Mutating file tools can be guarded (`enforceReadOnlyInPlan`) so the Planner focuses on read-only exploration and creating a decision-complete plan.
2. **Handoff (`orchestrator_handoff_to_executor`)**: The Planner submits the plan and hands control to your chosen fast/economical **Executor** model.
3. **Execution Phase (Executor model)**: The Executor carries out the plan step-by-step and runs verification commands. If it hits a `Re-plan if:` trigger or unexpected blocker, it calls `orchestrator_handback_to_planner`.
4. **Checkpoints & Final Review**: Optional periodic checkpoints (`reviewEverySteps`) and automatic final review (`finalReview`) switch control back to the Planner to verify results before finishing or dispatching the next slice.

## Using in DSH

- **Composer Pill**: Click the **Orchestrator** chip in the chat input bar to toggle orchestration for the current session and pick any Planner & Executor model + thinking effort across all providers registered in DSH.
- **Sidebar Control Center**: Open **Orchestrator** from the left sidebar for four dedicated views:
  - **Control Center**: Global defaults, thinking effort selection, and orchestration policies
  - **Impact**: Counterfactual cost savings, step offload rate, steady-state KV-cache hit rate, and session ROI
  - **Sessions & Timeline**: Master-detail inspector with per-step waterfall, connected timeline, and active plan
  - **Models & Pricing**: Auto-discovered models, context windows, modalities, thinking efforts, and inline custom rate overrides
- **Slash Commands**:
  - `/orchestrator status` — inspect current state
  - `/orchestrator on` / `off` — toggle for this session
  - `/orchestrator pair <planner> <executor>` — configure a cross-vendor pair
  - `/orchestrator planner <model>` / `executor <model>` — set an individual role model
  - `/orchestrator models` — list all available models across DSH providers
  - `/orchestrator review <N|off>` — set periodic review interval
  - `/orchestrator final <smart|always|off>` — set final review policy (`smart` triggers on errors/handbacks)
  - `/orchestrator compact <120k|off>` — set Executor pre-return compaction threshold before Planner
  - `/orchestrator failover <N|off>` — auto-failover to Planner after N consecutive Executor tool errors
  - `/orchestrator readonly <on|off>` — toggle read-only guard during Planning
  - `/orchestrator handback` — manually return control to the Planner
  - `/orchestrator reset` — reset session overrides to global defaults
