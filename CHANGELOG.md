# Changelog

All notable changes to DSH-Orchestrator are documented here. Versions follow semantic versioning.

## 0.9.1

- **Foreground checks**: Plan eligible single `npm test` Jest coverage checks before binding. Protect pre-existing reports, preserve coverage thresholds, and distinguish refused dispatch from a test failure. A blank check is not permission to execute a later command.
- **Command permission**: Stop if a supported Jest plan requires flags the user explicitly forbade. A refused or expired plan does not authorize falling back to the original command or another shell invocation in that task.
- **Known limitation**: After scope-only approval, late binding of `npm test` with explicit coverage and cache directories is not supported by the Jest planner. A refusal means no test ran. See [how to re-plan](docs/LIMITATIONS.md#contract-mode-contractmode).
- **Delivery**: Check artifact type, freshness, coverage evidence and unexpected files including Git-ignored output. A successful process cannot by itself verify the task. See the [scope and rollback notes](docs/UPGRADE-0.9.1.zh.md). The default remains `off`.

- **Controlled escalation & slim contract protocol**: Added `action: "escalate"` with pre-OOB/in-flight/active-writer guards and conservative revision carry-over (`carryOverOnRevision`); slimmed `orchestrator_contract` via role-scoped `tools.include`, controller-bound identity/revision checks, and compact `submit` (`plan / targets / verify / replanIf`).
- **Verification split & ledger hardening**: Split verification into `machine / reviewer / human` (`verifyBy`), fixed O8/O10 spin/late-check edge cases, rejected unreferenced `after` checks while enforcing `unverifiedAfterChecks` in `decide()` Priority 8, bound input digests per check, and blocked `escalate` on unresolved `TOOL_OUTCOME_UNKNOWN` or `background_running` side effects.

## 0.9.0

- **Contract & Evidence Verification (`contractMode: off | record | on`, default `off`)**:
  - Added `contractMode` policy switch (`src/config-fields.js`, `src/storage.js`, `docs/CONFIG.md`, `/orchestrator contract <off|record|on>`). `off` and `record` are byte-equivalent on prompts, tool admission, routing, approvals, and final reviews, while `record` writes isolated attribution logs to `<storageDir>/observations/<sessionId>.jsonl`.
  - Added `src/contract.js`, `src/evidence.js`, `src/decision.js`, and `src/contract-store.js` (`<storageDir>/contracts/<sessionId>.json`) for grounded requirements, SHA-256 baseline/post-verify tamper detection, frozen `tools/result` + async `agent/turn-stopping` hooks, and 10-priority single-action `decide(snapshot)` settlement.
  - Preserved `telemetry.json` (`version: 1`) and `telemetry.json.wal.jsonl` wire format untouched; updated `completedTurns` / `costPerCompletedTurn` labeling for accuracy.

## 0.8.6

- **Inline `wait_agent` Deadlock Guard (`src/protocol.js`, `src/state-machine.js`, `src/host-wiring.js`)**: Blocked `wait_agent` during inline `executing` phase unless a real background subagent was spawned in that execution turn, and clarified inline handoff output (`YOU are now the Executor ... do NOT call wait_agent`) so lightweight Executors never hang waiting for a non-existent worker.
- **Isolated Worker Polling & Preemption Guard**: Blocked `wait_agent` in `planning` phase while Orchestrator isolated Worker(s) are running (when no unmanaged subagent exists), refused `mode: "self"` and `inline` handoffs while an isolated Worker is still active in the workspace, and tightened isolated handoff/resume messages to instruct ending the turn immediately for automatic completion delivery.

## 0.8.5

- **Read-only Shell Guard Wrapper Unwrapping (P1)**: `extractWrappedShellCommands()` and `extractSshRemoteCommand()` now run `unwrapCommandTokens()` before inspecting the command head, closing bypasses with leading env assignments (`CI=1 bash -c ...`) or wrappers (`timeout`, `nohup`, `nice`, `time`, `sudo`, `ionice`, `command`).
- **Tighter Subcommand & Write Allow-Lists (P2)**: Blocked `sort -o`, `uniq` 2-file output, `yq -i`, quoted `sed` `w`/`e` writes, quoted `awk` redirection/`system()`, `git remote` mutating verbs (`add`/`remove`/`set-url`/etc.), mutating `gh`/`go`/`cargo` subcommands, and `npm`/`pnpm`/`yarn` `exec`/`dlx`/`pkg set`/arbitrary `run` scripts.
- **Scoped `final_review` Verification Pass-Through (P3)**: Added `isSafeFinalVerifyCommand()` so `final_review` only passes through safe test/lint/typecheck/build-check runners matching `verifyCommand` (blocking package installers like `npm ci` or `--write`/`--fix` formatters) and logs `final_verify_passthrough` in session history.
- **Benchmark Reporting Transparency (P5)**: Updated `README.md` / `README_en.md` benchmark tables with measured plugin versions (`v0.8.2`/`v0.8.3`), explicit `n = 1` sample-size disclosure, and cost-per-passed-task comparisons alongside Arm B.

## 0.8.4 — Counterfactual Verbosity Calibration & Shell Guard Edge Cases

- **Counterfactual Ledger Calibration (`src/pricing.js`)**:
  - Added cross-model output verbosity & cache-hit calibration in `calculateOrchestratorSavings()`: when `>= 3` Planner steps with output exist, counterfactual Executor output is capped at `1.5×` observed Planner average output, and Executor steps with lower cache hit than the Planner's own steady-state hit are normalized to the Planner's steady cache hit rather than penalizing a concise Planner for a verbose/cold-cache cheap Executor.
- **Read-Only Shell Guard Edge Cases (`src/protocol.js`)**:
  - Allowed POSIX `command -v` / `command -V` lookup-only probes (while still unwrapping and checking `command <cmd>`), `uv python list|find|dir`, and shell `exit` / `return` keywords.

## 0.8.3 — Benchmark-Driven Governance, Shell Guard & Verify Matching Fixes

Six high-impact fixes derived from two full 12-task benchmark rounds (`qwen4-max` + `qwen3.8-flash` and `hy4std` + `hy4flash-free`, zero new config keys):

- **Isolated Worker Wave Step Reset (`waveSteps` & `maxWorkerResumes`)**: `markResumed()` now resets per-wave step/call/error counters (`waveSteps`) while preserving cumulative `steps` for telemetry, preventing resumed Workers from immediately hitting the 50-step ceiling on step 51 (with a 3-wave resume cap).
- **Read-Only Shell Guard & `final_review` Verify Pass-Through (`src/protocol.js`)**: Fixed heredoc body scanning (`python - <<'EOF'`), `for`/`select` loop headers, `env -u`/`-C`/`-S` flag arguments, `export`/`unset`/`arch`/`od`/`nl`/`seq`, `git` global options (`-C`, `-c`, `--version`), `uv` read-only subcommands, and read-only `npx` test/lint/typecheck tools (`tsc`, `jest`, `vitest`, `ava`, `tsd`, `eslint`, `prettier --check`); additionally allows commands matching `verifyCommand` during `final_review` so Planners never spawn expensive workarounds just to run verification.
- **Safe `verifyCommand` Normalization & Deleted Temp File Filtering**: `matchVerifyCommand` safely normalizes exit-code-preserving `2>&1`, `2>/dev/null`, and trailing `&& echo ...` markers (while flagging trailing `| tail`/`| head` pipes as `unconfirmed` instead of `not-observed` and still rejecting extra mutating subcommands); `outOfBoundsFiles` filters out temporary files already deleted from an existing `workspaceRoot`.
- **High-Context Auto-Isolation Priority & Escalating Planning Nudges**: In `executionMode: "auto"`, context `>= 100K` takes precedence over `mode: "inline"` hints; `maxPlanNudgesPerPhase` defaults to `5` with an `URGENT` escalation at step `>= 15`; `mode: "self"` schema explicitly guides 1–3 line scope notes instead of multi-thousand-char plans.
- **Worker Shell-Scripted Edit Tracking**: `IsolatedWorkerRegistry` counts mutating shell calls (`shellWriteCalls`) so bulk script edits do not trigger false `0 files` / `missedTargetFiles` alarms in `final_review`.

## 0.8.2 — Capsule Economics Fix, Self-Execute Scope Guardrail & Docs/Test Hardening

- **Conversation Capsule `pairEconomics` Fix (`evaluatePairEconomics` & `remote.js`)**:
  - Free-Executor pairs (e.g., an unpriced Planner paired with a free Executor such as `hy4flash-free`) now return `matched: true, isFreeExecutor: true` instead of disappearing.
  - Unpriced paid pairs return explicit `unpricedModels` hints rendered in the capsule badge (`pair.unpriced`).
  - Deduplicated concurrent `getCatalog` + `getState` host cost loading and returned fresh `pairEconomics` directly from `updateSession`, `resetSession`, and `forceHandback`, eliminating stale capsule advice after switching models.
- **Planner Self-Execute (`mode: "self"`) Runtime Scope Guardrail**:
  - Tracks distinct files edited and steps taken during a `mode: "self"` planning turn and injects a one-time `[orchestrator: self-execute scope notice]` (plus `planner_self_scope_warn` history) if edits exceed `5` files or `12` steps.
- **Test Integrity Regex & Governance SSOT**:
  - Expanded `TEST_FILE_RE` in `src/policy.js` to cover Go (`*_test.go`), Python (`test_*.py`, `*_test.py`), Java/Kotlin/C# (`*Test.*`, `*Tests.*`, `*Spec.*`), and Ruby (`*_spec.rb`, `*_test.rb`).
  - Consolidated internal classification/anti-thrashing thresholds into `GOVERNANCE_DEFAULTS` in `src/policy.js` and replaced hardcoded export version `'0.8.0'` in `src/export.js` with `package.json` version.
- **Docs, Contributor Guide & CI Drift Guard**:
  - Synced `README.md`, `README_en.md`, `docs/DETAIL.md`, `docs/LIMITATIONS.md`, and `CONTRIBUTING.md` (`12` typert RPCs, `client-src/` build workflow), marked `client.js` as `linguist-generated=true` in `.gitattributes`, and upgraded `scripts/check-docs.mjs` to enforce version/mode/contributing consistency.

## 0.8.1 — Planner Intelligence & Anti-Thrashing Execution Governance

Planner intelligence and anti-thrashing execution governance (zero new config keys or UI complexity):

- **Smart `auto` Mode Classification (`resolveExecutionMode`)**: `mode: "auto"` now deterministically selects `inline` for compact scope (`<=4` target files, `<2,500`-char plan, normal context) and escalates to `isolated` for `>=5` files, `>=2,500`-char plans, or high context (`>=100K`).
- **Planner Self-Execute (`mode: "self"`)**: Planners can claim a turn directly via `orchestrator_handoff_to_executor({ mode: "self", ... })` for subjective aesthetic/UI taste, creative copy, exploratory design, or tiny `<=5`-file tweaks — unlocking file/shell tools for that single turn without weakening the Read-Only Guard on subsequent turns.
- **Anti-Thrashing & Isolated Worker Governance**: Added single-file repeated micro-edit tracking (`>=8×` edits) and 1-tool serial loop auditing (`evaluateExecutionEfficiency`), built-in `45`-step Inline efficiency checkpoints, and runtime Isolated Worker pacing/wrap-up steers (`25`/`40` steps) plus a `50`-step hard cap (`interruptByUser`).
- **Skeptical Evidence-First Review & Prose `verifyCommand` Fallback**: Fixed `planningStepsInPhase` not resetting on Isolated dispatch/settlement (preventing `[planning nudge]` collisions during `[plan review]`); classified natural-language `verifyCommand` strings into `criteria-only` evidence; and upgraded Isolated `final_review` notices to require spot-checking actual workspace diffs/outputs instead of trusting Worker self-reports.

## 0.8.0 — Credible Ledger, WAL Crash Recovery, Guardrails & Empirical Track Records

- **Crash-proof persistence & worker reconciliation**:
  - Added append-only JSONL WAL (`telemetry.json.wal.jsonl`) to `TelemetryStore` with startup replay, deduplication, corrupt-tail tolerance, and automatic compaction so un-flushed steps survive hard crashes.
  - Persisted running `activeWorkers` and `reworkTurns` in `state.json`; `reconcileColdRestart()` now probes `ctx.subagents` to reattach live workers or mark interrupted ones (`interrupted_restart`) instead of losing them.
- **Anti-pitfall guardrails & quality loops (`src/policy.js`)**:
  - **Closed two cold-start leaks**: `direct_exit` back to Planner at `>= 100K` auto-slims via cheap Executor first; KV-cache cooling (`>= 5m` idle at `>= 100K`) surfaces a subtle Composer slimming prompt.
  - **Final-review audits**: Plan Coverage (`missedTargetFiles` + `outOfBoundsFiles`) and **Test Integrity Alert** (`touchedTestFiles` / `undeclaredTestFiles`) are injected into `final_review` and surfaced in the Side Pane.
  - **Suggested verify command, Worker split advice, Stall breaker & Clean-slate brief**: auto-detects repo test commands (`package.json`, `pyproject.toml`, `composer.json`, `go.mod`, `Cargo.toml`, `Makefile`), warns when `>= 8` files are packed into 1 Isolated Worker, detects stall/rework loops, and generates a deterministic de-noised handoff brief (`/orchestrator brief` / `generateBrief`).
- **Credible ledger, subscription mode, budgets, track records & export (`src/pricing.js`, `src/export.js`, `src/remote.js`)**:
  - Added `orchestrationTaxUsd` (`switchTaxUsd + reviewerUsd + reworkUsd`), `costPerPassedTurn`, empirical `evaluatePairEconomics`, `billingMode` (`auto` / `api` / `token-plan` / `free`) with `quotaSavedSteps`, soft per-session budgets (`sessionBudgetUsd`, `sessionBudgetPlannerSteps` / `/orchestrator budget`), empirical `pairTrackRecords` leaderboard, and 1-click JSON/CSV export (`/orchestrator export` / `exportReport`, 12th RPC).
- **Modular client architecture & Golden Replay tests**:
  - Split `client.js` into `client-src/01..09*.js` + `locale/{en,zh}.json` assembled deterministically by `scripts/build-client.mjs` (`--check` enforced in `npm run check`), and added `tests/policy-and-wal.test.mjs` and `tests/golden-replay.test.mjs`.

## 0.7.0 — Zero-friction cost guardrails, out-of-bounds fixes & beginner UX

- **Out-of-bounds false-positive fixes**:
  - Captured session `cwd` as `workspaceRoot` and passed it into `computeOutOfBoundsFiles`, `findOverlappingTargets`, and tool-call path normalization so relative `targetFiles` and absolute `file_path` arguments match cleanly without false alarms.
  - Added per-activation `turnModifiedFiles` tracking in `IsolatedWorkerRegistry`; `resumeWorkerId` clears `turnModifiedFiles` on each rework wave so narrowed `targetFiles` no longer flag earlier waves' legitimate edits as out-of-bounds.
- **Silent beginner cost guardrails**:
  - **Long-context tier cliff guard**: automatically clamps idle compaction threshold to 80% of a model's long-context pricing tier (e.g. `272K` / `200K`) and runs cheap-Executor compaction before expensive Planner steps cross the 2× pricing cliff (`cliff_compact`).
  - **Context-aware Auto → Isolated upgrade**: in `executionMode: 'auto'`, handoffs at `>= 100K` context automatically prefer clean `Isolated Workers` (`spawn`) when available (gracefully falling back to `inline` if unavailable).
  - **Auto-slim before mid-chat Planner switch**: `updateSession` automatically runs `compactSessionNow()` on the cheap Executor before switching to a new Planner when context is `>= 100K` (unless `preSwitchCompact: false`).
  - **One-click history slimming**: added `compactSession` RPC (10th Typert method), `controller.compactSessionNow()`, and `/orchestrator slim` command.
- **Per-segment counterfactual savings & beginner-friendly UI**:
  - Upgraded `calculateOrchestratorSavings` to anchor each step against the active Planner model at that point in the session timeline instead of retroactively repricing historical expensive-Planner steps at a cheaper model selected later.
  - Added plain-language 3-button intent row (`🧠 Orchestrated` / `⚡ Quick Fix (1×)` / `🚀 Fast Direct`), one-click **Slim History** banner, pre-switch cold-prefill guard card (`Use Quick Fix` / `Slim & Switch` / `Switch Anyway`), and plain-language **Savings Tip** banner in Impact & Sessions.

## 0.6.0 — Host-contract fixes, guard overhaul, telemetry & UI hardening

- **Host-contract & Isolated Worker fixes**:
  - Fixed `subagents.startActivation` parameter (`prompt` instead of `content`) so Isolated Workers launch cleanly on DSH `0.2.2-rc.2`.
  - Isolated `origin: 'subagent'` children across **all** controller hooks (`checkGuard`, `onPreStep`, `onTurnStopping`, `onAgentStatus`, `isToolAdmitted`, `getPromptSection`, `stabilizePromptAssembly`) while keeping ordinary historical session forks (`origin` unset) orchestrable.
  - Unified `stopReason` settlement (`completed`, `aborted`, `error`, `max-tokens`, `refusal`) with idempotent single-history-entry emission; `resumeWorkerId` now enforces `maxParallelWorkers` & target/modified-file overlap checks and updates `targetFiles`/`verifyCommand`; Isolated Worker turns now trigger parent final review and record `completedTurns`.
  - `tools/post-execute` now captures structured foreground Bash `exitCode`, `signal`, and `timedOut` so nonzero exits (`isError: false`) fail verification, trigger `smart` review, and withhold `firstPassTurns`.
- **Security, persistence & concurrency**:
  - Hardened `sessions` & `telemetry.sessions` against `__proto__`/`constructor`/`prototype` pollution (`Object.create(null)`, `isValidSessionId`, `Object.hasOwn`).
  - Fixed full-store eviction in `ensureSession`, backed up corrupt `state.json`/`telemetry.json` to `.corrupt-<ts>` (refusing to overwrite newer versions), added text length caps, and serialized per-session RPC mutations so concurrent save failures never cross-corrupt memory and disk.
  - Made `forceHandback` select-before-commit atomic; added `Promise.race` timeout + `(turnSeq, configGen, expectedPhase)` re-validation to idle compaction; stopped running Workers on disable/dispose and required host interrupt support in `stopWorker`.
  - Capped `maxFinalReviewRounds` for **both** dedicated Reviewer and Planner self-review; ensured switching execution mode does not interrupt active `executing`/`reviewing`.
- **Read-only guard & telemetry/UI accuracy**:
  - Upgraded `detectMutatingShellCommand` with structural segment/wrapper unwrapping (`if`/`for`/`(...)`/`{...}`/`env`/`command`/`nohup`/`timeout`), pipe-to-shell detection, and a read-only command allow-list; fail-closed unparseable shell tool args.
  - Counted billed `assistant/attempt` retries and stream-only `assistant/message` usage while separating logical `stepCount` from `attemptCount`; unified `runtimeCostsByKey`, per-session cache/switch aggregation, round-trip break-even calculation (server-authoritative), `approximate` prefix-match flags, `/orchestrator usage` parent-child parity, `getTelemetry` `cacheMetrics`, and independent global vs per-session client refreshes.
- **CI, host-wiring tests & docs**:
  - Extracted `src/host-wiring.js` with FakeCordisHost contract tests (`tests/host-contract.test.mjs`), added per-file `scripts/check-syntax.mjs`, trimmed screenshots from npm `files`, expanded CI to Linux/macOS/Windows + `npm run smoke`, and synced all documentation.

## 0.5.1 — Cordis v4 `static inject` hotfix

- **Fixed `/api/orchestrator/*` HTTP 404**: restored Cordis v4 array syntax (`static inject = ['agents', 'llm', 'tools', 'systemPrompt']`) in `index.js` — Cordis v4 `Inject.resolve()` treats object keys (`{ required, optional }`) as literal required service names, which stalled `OrchestratorService` startup. Optional services (`compaction`, `subagents`, `remoteAccess`, `userQuestions`) continue to resolve dynamically via `ctx.get(...)` and reactive `ctx.inject(['subagents'], ...)`.
- **Hardened `scripts/smoke-host.mjs`**: asserts array `static inject` and `ctx.get(...)` optional service access to prevent regression.

## 0.5.0 — Isolated Workers, parent-child telemetry, compaction inject fix & simplified UI

- **Isolated Worker execution (`spawn` + warm rework)**: added `executionMode` (`auto` / `inline` / `isolated`) and `maxParallelWorkers` (`1..5`). In `isolated` mode, Planner delegates self-contained tasks to clean `ctx.subagents` (`spawn`) Workers without switching the parent model (zero Planner switch tax), enforces `maxParallelWorkers` and `targetFiles` overlap checks, supports `resumeWorkerId` follow-up fixes via `sendMessage` reusing the Worker's warm KV cache, and exposes `stopWorker` (RPC, UI button, and `/orchestrator stop-worker`).
- **Parent-child telemetry merging**: `TelemetryStore` and `src/remote.js` automatically associate child sessions via `parentSession` and fold child Worker steps, cache metrics, and costs into the parent session's Impact & Sessions views.
- **Fixed Cordis `optional inject` wiring (superseded by `v0.5.1`)**: originally declared `compaction`, `subagents`, `remoteAccess`, and `userQuestions` in `static inject.optional` (reverted to array `static inject` + `ctx.get(...)` in `v0.5.1`), and surfaced live `hostCapabilities` in UI & `/orchestrator status`.
- **Modified-file tracking & out-of-bounds review**: tracks files edited via `edit`/`write`/`apply_patch`, surfaces them in `[plan review]` and the right sidebar, and triggers `smart` final review automatically whenever edits fall outside `targetFiles`.
- **Streamlined progressive-disclosure UI**: redesigned Control Center with a 3-step onboarding guide, 3 one-click scenario presets, execution mode cards, host capability health pills, and collapsible advanced drawers; simplified Composer popover; upgraded right sidebar with next-turn forecast, 200K+ switch-tax warning, and live Isolated Worker cards.
- **Host smoke verification**: added `scripts/smoke-host.mjs` (`npm run smoke`) to verify optional host service wiring, all 9 Typert RPCs, and the full Isolated Worker lifecycle.

## 0.4.0 — Direct Executor, native compaction, fallback routing, right sidebar & atomic hardening

- **Direct Executor mode**: added sticky and single-turn (`direct` / `once`) mode in the same session with zero system-prompt/cache mutation, two-layer stuck escalation (`orchestrator_handback_to_planner` + automatic failure-loop circuit breaker), and honest `single` accounting excluded from counterfactual savings.
- **Native host idle compaction & `fallbackExecutor`**: replaced model-callable `compress` steering with DSH `ctx.compaction.compactNow()` on `idle` before switching back to Planner, and added `fallbackExecutor` auto-failover on upstream turn errors plus seamless mid-execution manual Executor swap resume.
- **Per-session right sidebar & header utility button**: registered native `sidebarRightTabs` (`dsh-orchestrator`), `sidebar.right.pane.tab`, conversation top-right utility icon button, and Composer popover shortcut for live phase/mode/cost/timeline control.
- **Upgraded `smart` review & verification matching**: triggers on unobserved/failed `verifyCommand`, `>= 3` unverified writes, or `handoff.review: "required"|"skip"`; `verifyCommand` now supports safe subcommand-subset coverage (splitting top-level `&&`/`;`, ignoring `cd`).
- **Atomic model switching & KV-cache/storage hygiene**:
  - Unified all `agent.model.select()` transitions through `_trySelectModel` with strict select-before-commit semantics so failed model switches never leave `executing`/`reviewing`/`direct` half-committed.
  - Hardened read-only shell guard with recursive unwrapping (`bash -c`/`sh -c`/`eval`/`xargs`/`find -exec`), command substitution (`$(...)` / backticks), expanded Python/Node/Ruby/Perl rules, `git stash`/`pull`/`clone`, `find -delete`, and PowerShell cmdlet/alias rules.
  - Removed `reasoningEffort` from `buildProtocolSection` so effort tweaks no longer invalidate prompt prefixes.
  - Avoided creating empty unused session records on `agent/created`, pruned unused shells first, stripped `history`/`activePlan` from `listSessionsSummary()` (with on-demand fetch in `SessionsTab`), and scoped store rollback snapshots in `src/remote.js`.
  - Fixed RPC session isolation, JSON `tool/call.arguments` parsing, `agent/inbox/claimed` turn-boundary resets, Reviewer counterfactual pricing, single-turn `firstPassTurns` settlement, persistence error rollback, and documentation alignment (`docs/INSTALL.md`, `docs/LIMITATIONS.md`).

## 0.3.3 — Optional dedicated Reviewer & per-role-model token breakdown

- **Optional dedicated Reviewer model**: added an optional `reviewer` route (Control Center, Composer popover, host fallback `reviewerProvider`/`reviewerModel`/`reviewerReasoningEffort`, and `/orchestrator reviewer`) that replaces only the Final Review step (`reviewing` phase with read-only guard, pragmatic diff/verification review prompt, direct fix handoff back to Executor capped at 2 review rounds, pre-return compaction support, and a UI linkage hint when `finalReview === 'off'`).
- **Per-role × per-model token & cost breakdown**: `summarizeSteps` and `calculateStepsCost` now aggregate `byRoleModel` (merging multiple reasoning efforts of the same `provider/model` into one row with effort tags), surfaced in **Impact**, **Sessions & Timeline** (including purple Reviewer waterfall/legend), and `/orchestrator usage`.
- **Follow-up hardening**: `DebouncedNumberInput` ignores empty drafts and unchanged blurs; host repair errors (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`) do not increment error-failover streaks; `getCatalog().routeStatus` reflects saved global routes including `reviewer`.

## 0.3.2 — Correctness and consent hardening

- **Client pricing**: removed the duplicated `resolveClientPricing` logic; the client now reads `mObj.pricing` computed by the server, eliminating the `Number(x)||0` / `!x` drift. Invalid pricing rates now show an inline error instead of silently returning.
- **Unpriced warning**: SessionsTab now surfaces a per-session unpriced-model warning (Impact already had a global banner).
- **Testability**: extracted the 8 typert remote method implementations into dependency-free `src/remote.js`; `index.js` delegates with gateway-safe signatures. Added real execution tests for all 8 methods (including `getTelemetry` with steps, `unpricedModels` propagation, `__proto__` rejection, error paths).
- **Regressions**: added a tool-admission stability test across all phases including disable; added a client inject-contract test explaining service-name vs package-name layers.
- **Repo hygiene**: added `CONTRIBUTING.md`, issue/PR templates, compatibility matrix and npm naming note to both READMEs; `check-docs` now verifies required docs are packaged.
- **Approval gate**: fails closed when no answerer exists; `NO_PROVIDER` is no longer reported as user cancellation; the awaited approval is discarded if the abort signal, session record, routes, handoff budget, or user-turn counter changed in the meantime.
- **Route consent**: `custom` and `unverified` routes both require an explicit `--custom` (CLI) or `confirm<Role>Custom` (remote) before persisting; a provider whose model listing failed is `unverified` rather than silently rejected or silently accepted. Known models are normalised to the catalog's canonical id, and unchanged stored routes are not re-validated.
- **Verification evidence**: only an exact shell-command match on one call id is associated; host repair results (`ToolOutcomeUnknownError` / `ToolNotStartedError`) mean unknown, not failed; an unconfirmed outcome is never reported as success; a new user turn clears prior evidence; status is exposed in the session list and panel without injecting raw commands into prompts.
- **Recommendations**: the composer suggestion only appears when both routes are unset, and saving suggested routes as global defaults is a separate action that does not enable orchestration.

## 0.3.1 — Engineering hardening

- **Fixed**: `getTelemetry(sessionId)` threw `ReferenceError` because `computeSteadyStateHitRate` was used but not imported; the UI silently swallowed the error, leaving Sessions telemetry blank.
- **Fixed**: `finalReview` config schema was `z.boolean()` while storage/UI used `'smart'|'always'|'off'`; the schema now accepts both canonical strings and legacy booleans.
- **Fixed**: `resetSessionOverrides` did not clear `compactBeforePlannerTokens` / `failoverConsecutiveErrors`; overrides are now derived from a single field table.
- **Fixed**: `validateRouteAvailable` now checks the model's supported thinking efforts when a catalog is available, and the "suggested pair" is suppressed when only one model exists.
- **Fixed**: cold restart resets a persisted `executing` phase to `planning` with an audit entry (runtime counters are not persisted).
- **Hardened**: stored pricing overrides reject `__proto__` / `constructor` / `prototype` keys and use a null-prototype map.
- **Hardened**: Planning shell guard also detects `ed`/`ex`, `awk -i inplace`, `ruby -i`, and `git config --global/--local/--system`.
- **Honesty**: unpriced models are surfaced in the Impact panel; `DETAIL.md` documents all counterfactual assumptions; `LIMITATIONS.md` added.
- **UI**: telemetry errors surfaced as a banner; monotonic sequence guards prevent stale responses overwriting newer state; numeric inputs debounced; auto-refresh 5s → 15s and skipped when the tab is hidden; RPC calls have a 15s timeout.
- **Manifest**: added `engines.dsh`/`engines.node`, relaxed the typert peer range, removed the ineffective `dsh.compatibility.dshReleases`, added `scripts.check` and CI workflow; locale metadata now uses the official `meta.*` shape with `meta.detail`.
- **Tests**: added real RPC/Route/config/cold-restart/static-import/unpriced-propagation tests; added `scripts/check-docs.mjs` doc-vs-code consistency guard.

## 0.3.0

- Fast-failover after N consecutive Executor tool errors, first-pass rate tracking, structured handoff (`targetFiles`/`verifyCommand`/`replanIf`), pair-economics guard.

## 0.2.3

- Fixed switch-token display and steady-state cacheWrite counterfactual; effort/role switch detection.

## 0.2.2

- Executor pre-return compaction before Planner; stronger batching nudges.

## 0.2.1

- Smart final review, switch-tax-adjusted savings, transparent cache metrics.

## 0.1.0

- Initial Planner ↔ Executor single-session orchestration with handoff tools and impact panel.
