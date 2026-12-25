# How to tell whether a task is done

**Read the stage before the count.** `1/1` means one item passed verification. If the stage is `Awaiting final review`, the task is still waiting for a decision. `Completed` is the orchestrator's completion decision, not a substitute for inspecting the deliverable.

> This guide covers versions with a task progress card. Older versions may not show it. Viewing status does not require changing settings or turning on another mode.

## Check the original conversation

1. Open the conversation where the task started. In its right sidebar, open **Orchestrator** and look for **Task Progress**. Global statistics and other conversations cannot confirm this task's status.
2. In the same conversation, enter `/orchestrator status` and look for **Task progress**. This is a chat command, not a terminal command.
3. Compare the stage and verified count. For example, `1/1` with `Awaiting final review` in the sidebar means the same as `1/1 verified. Awaiting final review.` in the command output: **not done yet**. If they disagree, check the conversation, allow for changes between reads, and refresh. Do not resubmit the task to refresh progress.

## What to do next

The examples below describe different possible tasks, not a required sequence.

| Sidebar | Next step |
|---|---|
| `In progress` · `1/3` | One of three items has passed. Review the rest. This is not a time estimate. |
| `Checking` | Wait for the running check. Do not start a second one. |
| `Awaiting review`, `Awaiting approval`, or `Awaiting review & approval` | Review, human confirmation, or both are outstanding. Check whose decision is needed. |
| `Awaiting final review` · `1/1` | Wait for the final decision even though the item passed. |
| `Completed` · `2/2` | Open the deliverable and check it against your requirements. |
| `Progress unknown`, `Progress unconfirmed`, or `Evidence inconsistent` | Inspect the evidence. Missing counts are not zeroes. |
| `Interrupted (reconcile)` · `0/1` | Check what ran and what was produced. `0/1` does not mean nothing ran. Do not resend blindly. |
| `Stopped by guard` · `guard_stopped` | **Incomplete**, even at `3/3`. Counts may be unconfirmed. Stop dispatch, manually check side effects and pending actions, and do not auto-retry or restart. |
| `Environment blocked` or `Check failed` | Check prerequisites or the failed check before deciding what to do. |
| `Paused` or `Abandoned` | Check why work paused, or decide whether the abandoned task is still needed. |

RC10's strict dispatch lock is separate from a successful ledger save. Preview `/orchestrator contract reconcile` without options and compare the task, generation, revisions and actual files. Only a matching, committed contract confirms `paused` / `guard_violation`. Do not reuse stale counts after evidence loss, a failed save or a reload. Cancellation does not undo work already started.

## Host quota is not task progress

Where sidebar access is authorized, the host owner can open **Host llm/stream attempt limit** in the session sidebar and expand **Counting rules and recent events**. All sessions share the limit for this plugin lifetime. `/orchestrator status` points there without printing host totals. A missing card can mean revoked access or a stale response, not zero usage. `Unlimited` only means this plugin cap is disabled; numeric fields are `null`.

For example, `Used 2 of 2 · Remaining 0 · Blocked 0` means **exhausted, but no over-limit refusal yet**. Only an actual quota refusal increases `blocked`. Never send a probe. Earlier strict refusals do not count. Retries, auxiliary calls and child streams reaching the quota gate are subject to it. Admissions reserve slots before dispatch; failures do not refund them. The last 20 sanitized in-memory events are not an audit log. Counts are not steps, adapter dispatches, HTTP requests or costs. [Fields and permissions](CONFIG.md#reading-the-host-limit)

## Why 4/5 after final approval?

The mixed RC8 case had four review items (`reviewer`) and one human confirmation (`human`) in the same turn:

1. `0/5` · `Awaiting review & approval`: both decisions are pending. The human item must not cause final review of the other items to be skipped.
2. `4/5` · `Awaiting approval`: final review approved the current revision. Only the four reviewer items count. **The task is not complete.** Final review cannot substitute for human confirmation. There is no new way to approve the human item.

Displaying this progress requires a successful save in the same turn and a valid cached record. Recovery is not guaranteed after a reload, a change of turn or loss of evidence. If the outcome is unknown, check the original conversation and deliverables. Do not resend.

By contrast, in one RC9 reviewer-only task without commands, both the card and status command showed `3/3` completed. Review and settlement matched the same revision with no pending action. This does not establish [turn-stop compliance](LIMITATIONS.md#strict-file-acceptance) and is not a live result for `1.0.0` or RC10.

## Missing status or uncertain changes

- **No supported shell.** A blocked contract check has not passed. Do not drop or weaken checks. Undispatched work is withdrawn, but earlier pending actions still need reconciliation. Preview `/orchestrator contract reconcile` without options. Do not resend.
- **No progress line:** there may be no task to display. `Contract mode: off` is the default, not an error or a completion decision. Do not change modes just to show the card.
- **`No active session.`** Open the original conversation. **`Session status unavailable.`** Status cannot be verified right now. Check access and read again when it is restored. Unavailable status does not mean the task is absent.
- **`Mode update unconfirmed` or `Session update unconfirmed`:** refresh and check the current selection before considering another change. Do not click repeatedly.
- **`Changes saved. Details unavailable. Verify the current settings when access is restored. Do not resubmit.`** means the change was saved but details are unavailable. Do not submit it again. Verify settings once access returns.

If you need help, report the stage, count, message and observation time. Leave out private conversation content, credentials and raw logs.

## Before retrying a handoff

A second handoff in the same session while the first is pending is rejected, not queued. If the outcome is unclear, check worker activity and completion notices in the original session. The rework count is a local record, not a delivery receipt. Missing entries do not rule out delivery, particularly after a restart.
