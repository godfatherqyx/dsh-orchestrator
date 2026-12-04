# DSH-Orchestrator (v0.8.0)

DSH-Orchestrator brings **Planner ↔ Executor** (inline same-session routing plus optional **Isolated Worker** `spawn` sub-sessions via `ctx.subagents` with `maxDepth: 1` and optional dedicated **Reviewer**) and **quantified cost savings** to DeepSeek Harness (DSH), while preserving the prompt prefix / KV-cache.

## How it works

1. **Planning (`planning`, Planner model)**: the session starts on your high-tier Planner with its configured thinking effort. A read-only guard can block mutating file tools and shell writes (`enforceReadOnlyInPlan`).
2. **Handoff (`orchestrator_handoff_to_executor`)**: the Planner submits a concise plan with optional `targetFiles`, `verifyCommand`, and `replanIf` triggers; the session switches to the economical Executor.
3. **Execution (`executing`, Executor model)**: the Executor carries out the plan. On a blocker or `Re-plan if:` trigger it calls `orchestrator_handback_to_planner`; after `failoverConsecutiveErrors` consecutive tool errors it auto-fails over to the Planner; on upstream model errors (e.g. HTTP 429), it auto-switches to `fallbackExecutor` if configured (or awaits manual Executor swap); at `compactBeforePlannerTokens`, when `ctx.compaction` is available, it runs host compaction on idle while still on the Executor before returning.
4. **Checkpoints / Final Review (`planning` or `reviewing`)**: periodic checkpoints (`reviewEverySteps`) return to the Planner. When `finalReview` triggers (`smart` or `always`), if a dedicated `reviewer` route is configured and available, the session enters read-only `reviewing` on the Reviewer model to inspect `git diff`/files and verification evidence (and can hand concrete fixes directly back to Executor via `orchestrator_handoff_to_executor`); otherwise it falls back to Planner. Final review loops are capped at 2 rounds per turn (`maxFinalReviewRounds`) for **both** dedicated Reviewer and Planner self-review. Under `smart`, review triggers on handbacks, tool errors, multi-handoff turns, unobserved/failed/unstarted `verifyCommand`, `>= 3` unverified write calls, out-of-bounds edits, or explicit `review: "required"` on handoff.
5. **Direct Executor (`direct`)**: optional same-session bypass via `/orchestrator exec [once]` or the composer/session UI toggle. Keeps system prompt & tool admission frozen (zero KV-cache invalidation), injects no orchestrator notices, records steps as `single` (excluded from orchestrated savings), and escalates back to `planning` if Executor calls `orchestrator_handback_to_planner` or hits consecutive errors / a repeated failure loop.
6. **Cold restart**: runtime counters are process-local. A persisted `executing`, `reviewing`, or one-shot `direct` (`directOnce`) phase is conservatively reset to `planning` at startup with an audit entry (sticky `direct` remains `direct`).

## Using in DSH

- **Composer Pill**: click the **Orchestrator** chip in the chat input bar to configure Planner ↔ Executor ↔ optional Reviewer per session, or open the per-session Side Panel.
- **Per-Session Right Sidebar Panel**: click the **Orchestrator** icon in the conversation top-right header (or open via the right sidebar `+` guide / composer popover) to monitor the active session's phase, toggle Direct Executor mode, hand back to Planner, and inspect its plan, verification evidence, cost breakdown, and timeline.
- **Sidebar Control Center**: **Control Center**, **Impact**, **Sessions & Timeline**, **Models & Pricing** (including per-role × per-model token & cost breakdown tables).
- **Slash commands**: `/orchestrator status | usage | on | off | mode <auto|inline|isolated> | stop-worker <workerId> | exec [once] | plan | pair <planner> <executor> [--custom] | planner <model> | executor <model> | fallback <model|off> | reviewer <model|planner|off> | set <role> <model> | models | review <N|off> | final-review <smart|always|off> | compact <120k|off> | slim | brief | export [json|csv] | budget <usd|off> [plannerSteps] | failover <N|off> | approve <on|off> | handback | reset`.
- **Typert RPC methods (12)**: `getCatalog`, `getState`, `updateGlobal`, `updateSession`, `resetSession`, `forceHandback`, `getTelemetry`, `updatePricingOverride`, `stopWorker`, `compactSession`, `generateBrief`, `exportReport`.
- Full configuration reference: [CONFIG.md](CONFIG.md). Boundaries and honest limitations: [LIMITATIONS.md](LIMITATIONS.md).

## Cost model and assumptions (read before trusting the numbers)

The **Impact** panel compares actual mixed-model spend against a counterfactual "Planner-only" run. It is intentionally explicit about what is measured vs estimated:

- **Actually measured** from DSH step usage (`assistant/message` + billed `assistant/attempt` retries + embedded `stream` usage): per-step input / cache-read / cache-write / output tokens, role (`planner`/`executor`/`reviewer`/`single`), model, `byRoleModel` breakdown, logical `stepCount` vs billed `attemptCount`, per-session switch count (parent and isolated workers are analyzed independently without cross-session interleaving), and `switchUncachedTokens`.
- **Break-even badge** (computed on the server) models the **round trip** (Planner → Executor cold prefill + Executor → Planner return prefill with 12% Executor delta, reporting warm-cache, cold-cache, and rework-adjusted break-even steps) using **empirical session/global hit-rate, output tokens, and first-pass rate** when telemetry exists, falling back to illustrative defaults (**95% hit, 600 output tokens at 100K context**) otherwise.
- **Orchestration Tax & Cost per Passed Turn**: explicitly breaks out `orchestrationTaxUsd = switchTaxUsd + reviewerUsd + reworkUsd`, and tracks `costPerPassedTurn = actualUsd / completedTurns` alongside `billingMode` (`api`, `token-plan`, `free`) for subscription/quota users.
- **Guardrails & WAL Persistence**: step telemetry appends immediately to an append-only JSONL WAL (`telemetry.json.wal.jsonl`) and replays on startup; persisted `activeWorkers` reconcile against `ctx.subagents` on restart; `finalReview` surfaces missed `targetFiles` and modified test files (`Test Integrity Alert`); KV-cache cooling (`>=5m` idle at `>=100K`) and stall loops offer 1-click slimming / clean-slate handoff briefs (`generateBrief`) and JSON/CSV audit exports (`exportReport`).
- **Prefix-matched prices** (e.g. an unlisted `-variant` falling back to a base key) are flagged `approximate: true` so approximate pricing stays distinguishable from exact rates.
- **Per-segment counterfactual baseline**: when the user switches Planner models mid-session, each step is benchmarked against the Planner model active at that point in the session timeline rather than retroactively applying a later model across earlier segments.
- **Unpriced models** are counted as **$0** in both actual and counterfactual. When any model is unpriced the UI shows a warning; edit rates in **Models & Pricing** for a meaningful ROI.
- The built-in price table is a convenience snapshot with no guaranteed update date; override any rate from the UI or via `updatePricingOverride`.

The 70–95% offload and 85–95%+ cache-hit figures mentioned in the README are **empirical ranges from typical sessions**, not guarantees. Your numbers depend on model choice, task shape, and rework rate.

## Safety boundaries

- The Planning and Final Review (`reviewing`) "read-only guard" is a **prompt constraint plus tool-name / shell-lexical interception** via `tools.guard`. It is **not** a sandbox-level permission lock, and `blockShellInPlan` is off by default. Do not treat it as a security boundary for untrusted content.
- Cold-restart reconciliation protects against unguarded execution, but it does **not** resume interrupted tasks.
- See [LIMITATIONS.md](LIMITATIONS.md) for the full boundary list.
