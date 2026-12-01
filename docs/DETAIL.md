# DSH-Orchestrator (v0.3.1)

DSH-Orchestrator brings **single-session Planner ↔ Executor model routing** and **quantified cost savings** to DeepSeek Harness (DSH). It does not create sub-sessions, worktrees, or a task ledger — it switches the model of the current session at phase boundaries while preserving the prompt prefix / KV-cache.

## How it works

1. **Planning (Planner model)**: the session starts on your high-tier Planner with its configured thinking effort. A read-only guard can block mutating file tools and shell writes (`enforceReadOnlyInPlan`).
2. **Handoff (`orchestrator_handoff_to_executor`)**: the Planner submits a concise plan with target files, a verify command, and `Re-plan if:` triggers; the session switches to the economical Executor.
3. **Execution (Executor model)**: the Executor carries out the plan. On a blocker or a `Re-plan if:` trigger it calls `orchestrator_handback_to_planner`.
4. **Checkpoints / Final Review**: periodic checkpoints (`reviewEverySteps`) and smart final review (`finalReview`) return to the Planner for verification.
5. **Cold restart**: runtime counters are process-local. A persisted `executing` phase is conservatively reset to `planning` at startup with an audit entry.

## Using in DSH

- **Composer Pill**: click the **Orchestrator** chip in the chat input bar to configure Planner ↔ Executor per session.
- **Sidebar Control Center**: **Control Center**, **Impact**, **Sessions & Timeline**, **Models & Pricing**.
- **Slash commands**: `/orchestrator status | on | off | pair <planner> <executor> | planner <model> | executor <model> | models | review <N|off> | final <smart|always|off> | compact <120k|off> | failover <N|off> | approve <on|off> | handback | reset`.
- Full configuration reference: [CONFIG.md](CONFIG.md). Boundaries and honest limitations: [LIMITATIONS.md](LIMITATIONS.md).

## Cost model and assumptions (read before trusting the numbers)

The **Impact** panel compares actual mixed-model spend against a counterfactual "Planner-only" run. It is intentionally explicit about what is measured vs estimated:

- **Actually measured** from DSH step usage: per-step input / cache-read / cache-write / output tokens, role, model, switch count and uncached tokens on switch steps (`switchUncachedTokens`).
- **Estimated counterfactual**: Planner-only cost assumes the **same token/output volume** as the orchestrated run. Switch steps are re-priced as if the steady-state cache-hit ratio had applied.
- **Steady hit ratio**: derived from consecutive same-route steps, capped at **98%**; when no same-model sample exists it defaults to **90%** (`steadyHitEstimated: true` flags this).
- **Switch tax** is the difference between actual switch-step cost and the estimated steady state — it is an estimate, not a billed line item.
- **Break-even "100K ctx" badge** uses a fixed steady-step model: **95% cache hit, 5% uncached input, 600 output tokens** at 100K context. A 0.6 output / 0.4 input weight blends the price ratio. These are illustrative defaults, not your workload.
- **Long-context tiers** are selected per **single step's** billed input, not per request context window.
- **Unpriced models** are counted as **$0** in both actual and counterfactual. When any model is unpriced the UI shows a warning; edit rates in **Models & Pricing** for a meaningful ROI.
- The built-in price table is a convenience snapshot with no guaranteed update date; override any rate from the UI or via `updatePricingOverride`.

The 70–95% offload and 85–95%+ cache-hit figures mentioned in the README are **empirical ranges from typical sessions**, not guarantees. Your numbers depend on model choice, task shape, and rework rate.

## Safety boundaries

- The Planning-phase "read-only guard" is a **prompt constraint plus tool-name / shell-lexical interception** via `tools.guard`. It is **not** a sandbox-level permission lock, and `blockShellInPlan` is off by default. Do not treat it as a security boundary for untrusted content.
- Cold-restart reconciliation protects against unguarded execution, but it does **not** resume interrupted tasks.
- See [LIMITATIONS.md](LIMITATIONS.md) for the full boundary list.
