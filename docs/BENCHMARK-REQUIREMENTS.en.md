# Benchmark Design Requirements: DSH-Orchestrator Three-Arm Controlled Comparison

> This document is the requirements brief handed to the benchmark-design agent. Your task is to **design and implement the task suite** (tasks, repository snapshots, prompts, acceptance scripts, run-and-recording conventions) — not to run the evaluation itself, and not to write marketing copy.

## 1. Experiment Objective

Run the same set of real development tasks through three working configurations under identical conditions, and quantitatively answer:

1. Compared with an all-flagship run, how much cost does the orchestration mode (flagship Planner + cheap/free Executor) save, and is the pass rate preserved?
2. Compared with an all-cheap/free run, how much pass rate does orchestration recover, and how much idling and test-breaking behavior does it eliminate?
3. Where are the boundaries of orchestration: which task types yield large gains, and which incur heavy orchestration overhead with small or zero net savings?

The conclusions must allow "orchestration is not worth it" samples to exist. Report credibility takes priority over favorable-looking results.

## 2. Experiment Arms (fixed, not negotiable)

| Arm | Configuration | Role |
|---|---|---|
| Baseline A | Flagship model end to end | Quality ceiling, and simultaneously the cost/quota-consumption ceiling |
| Baseline B | Cheap/free model end to end | Cost floor; used to expose its low pass rate, idling, and tendency to break existing tests |
| Arm C (experiment) | DSH-Orchestrator: flagship Planner + cheap/free Executor | The configuration under test; must exercise all three modes — isolated / inline / self — in practice |

## 3. Fairness Constraints (task design must satisfy these)

- All three arms share: the same repository snapshot, the same task prompt, and the same acceptance criteria and verifyCommand. Prompt wording must be neutral and must not hint at any particular working configuration.
- Every task must be independently resettable to its initial snapshot (pinned git commit or initialization script), with no state leakage between arms or between runs.
- Pass/fail is determined by automated verification (tests / verifyCommand / scriptable checks), never by subjective judgment. Task types that cannot be fully automated must come with an alternative adjudication scheme (see 4.3).
- Cost accounting must use one unified convention: token usage × model unit price (or quota consumption), with the same conversion table for all three arms.
- Tasks must not be selected for being "easy for the orchestration arm to win." The "expected win margin" stated for each task type below is a **hypothesis to be tested, not a selection criterion**. Do not cherry-pick tasks by expected outcome, and do not drop unfavorable samples after the fact.

## 4. Task Suite Composition (10–11 tasks total)

### 4.1 Multi-file refactoring / new feature development — 3–4 tasks

- Design intent: orchestration's home turf. Tasks are decomposable, subtask boundaries are clear, and acceptance is objective.
- Hard requirements: each task involves coordinated changes across ≥3 files; acceptance is explicit and automatable.
- Coverage requirement: the task mix must trigger both isolated (independent subtasks delegated in parallel) and inline (sequential delegation within context) forms. Note in each task's design notes which form it is expected to trigger.
- Hypothesis under test: Arm C reaches flagship-level pass rate while cutting cost by 50%–70%.

### 4.2 Bug fixes with real unit tests — 3 tasks

- Hard requirements: the repository ships with real unit tests; the bug is exposed by an existing failing test (do not write new "toy tests" just for the benchmark); verifyCommand can automatically confirm the fix succeeds without breaking other tests.
- Design intent: validate the full loop — Planner pinpoints the root cause → Executor applies the fix → verifyCommand closes the loop.
- Difficulty gradient: the three tasks must span a range of localization difficulty (e.g., stack trace points straight at the faulty file / cross-file reasoning required / symptom separated from root cause).

### 4.3 Aesthetic / fine-tuning micro-tasks — 2 tasks

- Hard requirements: small change footprint, subjective judgment involved (e.g., copy polishing, style tweaks, naming improvements, minor cleanup), weak or no test coverage.
- Design intent: test the judgment of `mode: "self"` — when a task is too small or too subjective, the orchestrator should do it itself rather than delegate.
- Special acceptance requirement: unit tests alone are not sufficient. Each task must come with an operable adjudication scheme, e.g., an explicit rubric + reviewer-agent scoring, before/after screenshot or snapshot comparison, or scriptable style checks. The adjudication standard must be identical across all three arms.

### 4.4 High-difficulty / strongly ambiguous tasks — 2 tasks

- Hard requirements: the requirement statement is naturally ambiguous (missing information, conflicting goals, unclear acceptance criteria), or the technical difficulty is significantly above the rest of the suite; expect frequent rework and many Planner–Executor round trips.
- Design intent: deliberately collect genuine samples where orchestration "saves only 15%, ties the baseline, or does worse." These tasks **must remain in the final report** — do not avoid, substitute, or drop them.
- Ambiguity must arise from natural requirement wording; do not plant deliberate traps or pose unsolvable tasks. Every task must have a feasible solution.

## 5. Per-Task Deliverables (the design agent's output checklist)

One independent directory per task, containing at minimum:

1. **Repository snapshot**: pinned commit or initialization script, guaranteeing resettable state;
2. **Task prompt**: a single version shared by all three arms, neutrally worded;
3. **Acceptance scheme**: verifyCommand / acceptance script + pass/fail definition; type-4.3 tasks must include the alternative adjudication scheme;
4. **Recording conventions**: cost conversion method, definition of rework-round counting, and the method for checking quality side effects (broken existing tests / regressions);
5. **Design notes**: task-type classification, what is being tested, expected orchestration mode triggered, and the expected-win-margin hypothesis with its rationale.

Also required: a suite overview — task list, composition check against the 3–4 / 3 / 2 / 2 quota, and a difficulty-distribution summary.

## 6. Aggregate Metric Definitions (used at evaluation time; design must guarantee collectability)

- **Pass rate**: automatically verified passes / total tasks, reported per arm;
- **Cost**: tokens × unit price, or quota consumption, recorded per task and per arm;
- **Rework rounds**: number of Planner–Executor round trips in Arm C, quantifying the orchestration tax;
- **Quality side effects**: whether existing tests were broken or regressions introduced, recorded per task.

## 7. Prohibitions

- Do not filter tasks, adjust the composition, or drop unfavorable samples to make results look better;
- Do not introduce any difference between arms in prompts, snapshots, acceptance, or budget caps;
- Do not treat "expected 70% savings" as a design constraint and engineer tasks to hit it;
- Do not pass off unsolvable tasks or deliberate traps as "high-difficulty / strongly ambiguous" tasks.

## 8. Open Questions (clarify with the requester before design starts)

- Tech stack and repository sources (real open-source repos / purpose-built repos; language and framework scope);
- Exact model IDs and unit-price table for the flagship and the cheap/free models;
- Per-task and total budget caps, and timeout policy;
- Execution environment (local machine / containers) and concurrency constraints.
