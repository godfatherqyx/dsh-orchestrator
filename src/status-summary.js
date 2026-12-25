/**
 * Pure, zero-dependency, read-only status summary projector for `contractMode: "on"` (STATUS-01-R3).
 *
 * Security & correctness invariants:
 * - Zero external or Node built-in imports; zero side effects, writes, dispatches, or recovery.
 * - Fail-closed access check runs BEFORE inspecting any snapshot content or calling `readCommitted`.
 * - Read access alone NEVER proves a snapshot belongs to the current task/generation. Caller MUST
 *   positively prove identity via `sameSessionTaskGeneration === true` (with valid snapshot
 *   `taskId` and `generation`) or a complete matching `expectedIdentity: { sessionId, taskId,
 *   generation }` verified against a non-empty caller `sessionId` and valid snapshot identity;
 *   missing/partial/mismatched/conflicting identity returns `progress_unknown` (`verified: null,
 *   total: null`).
 * - Rejects incomplete revisions (`contractRev`/`workRev`), malformed `latestReview`, duplicate
 *   requirement/check IDs, `reviewer:passed` without current-rev approval, `human:passed`, and
 *   overall vs sub-fact terminal contradictions as `evidence_inconsistent` (`verified: null`).
 * - Counts ONLY verified unique requirement items (`items[].status === 'passed'`), NEVER `checks[]`
 *   or prose. Never returns `0/0` when evidence is missing, protected, or identity is unproven.
 * - Emits ONLY closed enum constants and validated integers — zero leakage of commands, paths,
 *   stdout/stderr, task/action/item IDs, review summaries, raw riskIds, or untrusted text.
 */

export const STATUS_STAGE = Object.freeze({
  PROGRESS_UNKNOWN: 'progress_unknown',
  EVIDENCE_INCONSISTENT: 'evidence_inconsistent',
  GUARD_STOPPED: 'guard_stopped',
  INTERRUPTED_RECONCILE: 'interrupted_reconcile',
  ENVIRONMENT_BLOCKED: 'environment_blocked',
  CHECK_FAILED: 'check_failed',
  CHECKING: 'checking',
  AWAITING_REVIEW_AND_HUMAN: 'awaiting_review_and_human',
  AWAITING_REVIEW: 'awaiting_review',
  AWAITING_HUMAN: 'awaiting_human',
  AWAITING_FINAL_REVIEW: 'awaiting_final_review',
  PAUSED: 'paused',
  ABANDONED: 'abandoned',
  COMPLETED: 'completed',
  IN_PROGRESS: 'in_progress',
})

export const STATUS_NEXT = Object.freeze({
  AWAIT_COMMITTED_SNAPSHOT: 'await_committed_snapshot',
  VERIFY_CURRENT_TASK: 'verify_current_task',
  VERIFY_CURRENT_REVIEW_APPROVAL: 'verify_current_review_approval',
  RECONCILE_STATUS_CONFLICT: 'reconcile_status_conflict',
  RECONCILE_EXISTING_ACTION: 'reconcile_existing_action',
  CHECK_ENVIRONMENT: 'check_environment',
  INSPECT_FAILURE_REASON: 'inspect_failure_reason',
  WAIT_FOR_RESULTS: 'wait_for_results',
  REVIEW_AND_HUMAN_CONFIRM: 'review_and_human_confirm',
  REVIEW_CURRENT_REVISION: 'review_current_revision',
  WAIT_FOR_HUMAN_CONFIRMATION: 'wait_for_human_confirmation',
  WAIT_FOR_FINAL_REVIEW: 'wait_for_final_review',
  RESUME_OR_REVIEW_PAUSED: 'resume_or_review_paused',
  TASK_ABANDONED: 'task_abandoned',
  NONE: 'none',
  CONTINUE_EXECUTION: 'continue_execution',
})

export const STATUS_ACTOR = Object.freeze({
  SYSTEM: 'system',
  USER: 'user',
  REVIEWER: 'reviewer',
  HUMAN: 'human',
  EXECUTOR: 'executor',
})

export const STAGE_LABELS = Object.freeze({
  [STATUS_STAGE.PROGRESS_UNKNOWN]: '当前进度未知',
  [STATUS_STAGE.EVIDENCE_INCONSISTENT]: '证据不一致，待核对',
  [STATUS_STAGE.GUARD_STOPPED]: '守卫已阻止越界操作，任务已停止',
  [STATUS_STAGE.INTERRUPTED_RECONCILE]: '中断待核对',
  [STATUS_STAGE.ENVIRONMENT_BLOCKED]: '环境受阻，未验证',
  [STATUS_STAGE.CHECK_FAILED]: '检查失败',
  [STATUS_STAGE.CHECKING]: '检查中',
  [STATUS_STAGE.AWAITING_REVIEW_AND_HUMAN]: '待评审与人工确认',
  [STATUS_STAGE.AWAITING_REVIEW]: '待评审',
  [STATUS_STAGE.AWAITING_HUMAN]: '待人工确认',
  [STATUS_STAGE.AWAITING_FINAL_REVIEW]: '待终审',
  [STATUS_STAGE.PAUSED]: '已暂停',
  [STATUS_STAGE.ABANDONED]: '已放弃',
  [STATUS_STAGE.COMPLETED]: '已完成',
  [STATUS_STAGE.IN_PROGRESS]: '进行中',
})

export const NEXT_LABELS = Object.freeze({
  [STATUS_NEXT.AWAIT_COMMITTED_SNAPSHOT]: '等待当前快照',
  [STATUS_NEXT.VERIFY_CURRENT_TASK]: '核对当前任务',
  [STATUS_NEXT.VERIFY_CURRENT_REVIEW_APPROVAL]: '核对本轮批准',
  [STATUS_NEXT.RECONCILE_STATUS_CONFLICT]: '核对状态冲突',
  [STATUS_NEXT.RECONCILE_EXISTING_ACTION]: '核对已有动作，不自动重试',
  [STATUS_NEXT.CHECK_ENVIRONMENT]: '核对环境',
  [STATUS_NEXT.INSPECT_FAILURE_REASON]: '查看失败原因',
  [STATUS_NEXT.WAIT_FOR_RESULTS]: '等待结果',
  [STATUS_NEXT.REVIEW_AND_HUMAN_CONFIRM]: '等待评审方评审并等待人工确认（分别列出责任方）',
  [STATUS_NEXT.REVIEW_CURRENT_REVISION]: '按当前修订评审',
  [STATUS_NEXT.WAIT_FOR_HUMAN_CONFIRMATION]: '等待人工确认',
  [STATUS_NEXT.WAIT_FOR_FINAL_REVIEW]: '等待终审',
  [STATUS_NEXT.RESUME_OR_REVIEW_PAUSED]: '查看暂停原因并确认后续动作',
  [STATUS_NEXT.TASK_ABANDONED]: '任务已放弃，无需操作',
  [STATUS_NEXT.NONE]: '无需操作',
  [STATUS_NEXT.CONTINUE_EXECUTION]: '继续执行并完成验证',
})

const VALID_VERIFY_BY = new Set(['machine', 'reviewer', 'human'])
const VALID_ITEM_STATUS = new Set([
  'passed',
  'failed',
  'stale',
  'unknown',
  'pending',
  'missing',
  'review_pending',
  'judgment_pending',
])
const VALID_REVIEW_VERDICTS = new Set(['approved', 'changes_requested'])
const ENV_BLOCK_RISK_CODES = new Set(['env_blocked', 'missing_credentials', 'missing_dependency'])
const INTERRUPTED_RISK_CODES = new Set(['interrupted_restart', 'user_interrupt', 'pending_action_unconfirmed'])
const CANCELLED_RISK_CODES = new Set(['cancelled', 'user_edit_conflict', 'approval_invalid', 'permission_denied', 'budget_insufficient'])
const ARTIFACT_RISK_CODES = new Set([
  'out_of_bounds',
  'artifact_violation',
  'artifact_evidence_unknown',
  'suspicious_test_weakening',
  'requirement_conflict',
  'touched_user_edits',
  'untracked_test_artifacts',
  'untracked_test_artifacts_unconfirmed',
  'missing_requested_deliverable',
  'stale_requested_deliverable',
  'ambiguous_requested_deliverable',
  'requested_deliverable_unconfirmed',
])
const MAX_SUPPORTED_SCHEMA_VERSION = 1

function freezePayload({ verified, total, stage, complete, next, nextActors, reasonCodes }) {
  return Object.freeze({
    denied: false,
    payload: Object.freeze({
      verified,
      total,
      stage,
      stageLabel: STAGE_LABELS[stage],
      complete: Boolean(complete),
      next,
      nextLabel: NEXT_LABELS[next],
      nextActors: Object.freeze([...nextActors]),
      reasonCodes: Object.freeze([...reasonCodes]),
    }),
  })
}

function checkAccess(sessionId, canAccessSession, access) {
  if (typeof canAccessSession === 'function') {
    try {
      return canAccessSession(sessionId) === true
    } catch {
      return false
    }
  }
  if (typeof access === 'boolean') return access === true
  return false
}

function hasNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0
}

function isNonNegativeInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

function isPositiveInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1
}

function hasAnyRisk(riskIds, allowedSet) {
  if (!Array.isArray(riskIds)) return false
  for (const r of riskIds) {
    if (typeof r === 'string' && allowedSet.has(r)) return true
  }
  return false
}

function isReviewApprovedForCurrentRev(snapshot) {
  const rev = snapshot?.latestReview
  const contractRev = snapshot?.contractRev
  const workRev = snapshot?.workRev
  return Boolean(
    rev
    && typeof rev === 'object'
    && !Array.isArray(rev)
    && rev.verdict === 'approved'
    && isPositiveInt(contractRev)
    && isNonNegativeInt(workRev)
    && rev.contractRev === contractRev
    && rev.workRev === workRev,
  )
}

function isReviewChangesRequestedForCurrentRev(snapshot) {
  const rev = snapshot?.latestReview
  const contractRev = snapshot?.contractRev
  const workRev = snapshot?.workRev
  return Boolean(
    rev
    && typeof rev === 'object'
    && !Array.isArray(rev)
    && rev.verdict === 'changes_requested'
    && isPositiveInt(contractRev)
    && isNonNegativeInt(workRev)
    && rev.contractRev === contractRev
    && rev.workRev === workRev,
  )
}

function unknownIdentity(reasonCode) {
  return freezePayload({
    verified: null,
    total: null,
    stage: STATUS_STAGE.PROGRESS_UNKNOWN,
    complete: false,
    next: STATUS_NEXT.VERIFY_CURRENT_TASK,
    nextActors: [STATUS_ACTOR.USER],
    reasonCodes: [reasonCode],
  })
}

function verifyPositiveIdentity(safeInput, snapshot) {
  const flag = safeInput.sameSessionTaskGeneration
  if (flag === false) return { ok: false, reasonCode: 'stale_task_or_generation' }
  if (flag !== undefined && flag !== null && typeof flag !== 'boolean') {
    return { ok: false, reasonCode: 'identity_unproven' }
  }

  let hasFullMatchingIdentity = false
  if (safeInput.expectedIdentity !== undefined && safeInput.expectedIdentity !== null) {
    const exp = safeInput.expectedIdentity
    if (typeof exp !== 'object' || Array.isArray(exp)) {
      return { ok: false, reasonCode: 'partial_or_invalid_identity' }
    }
    if (!hasNonEmptyString(exp.sessionId) || !hasNonEmptyString(exp.taskId) || !isPositiveInt(exp.generation)) {
      return { ok: false, reasonCode: 'partial_or_invalid_identity' }
    }
    if (!hasNonEmptyString(safeInput.sessionId)) {
      return { ok: false, reasonCode: 'session_identity_missing' }
    }
    if (exp.sessionId !== safeInput.sessionId) {
      return { ok: false, reasonCode: 'stale_task_or_generation' }
    }
    if (!hasNonEmptyString(snapshot.taskId) || !isPositiveInt(snapshot.generation)) {
      return { ok: false, reasonCode: 'snapshot_identity_missing' }
    }
    if (snapshot.taskId !== exp.taskId || snapshot.generation !== exp.generation) {
      return { ok: false, reasonCode: 'stale_task_or_generation' }
    }
    hasFullMatchingIdentity = true
  }

  if (!hasFullMatchingIdentity && flag !== true) {
    return { ok: false, reasonCode: 'current_task_identity_unproven' }
  }
  if (!hasNonEmptyString(snapshot.taskId) || !isPositiveInt(snapshot.generation)) {
    return { ok: false, reasonCode: 'snapshot_identity_missing' }
  }

  return { ok: true, reasonCode: null }
}

/**
 * Project an already-committed contract ledger snapshot and verified caller context
 * into a redacted, immutable user-facing status summary.
 */
export function projectContractStatusSummary(input = {}) {
  const safeInput = input && typeof input === 'object' ? input : {}

  // Step 0: Fail-closed access gate BEFORE inspecting snapshot content
  if (!checkAccess(safeInput.sessionId, safeInput.canAccessSession, safeInput.access)) {
    return Object.freeze({ denied: true, payload: null })
  }

  const snapshot = safeInput.snapshot

  // Step 1: Missing, protected, newer-version snapshots
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return freezePayload({
      verified: null,
      total: null,
      stage: STATUS_STAGE.PROGRESS_UNKNOWN,
      complete: false,
      next: STATUS_NEXT.AWAIT_COMMITTED_SNAPSHOT,
      nextActors: [STATUS_ACTOR.SYSTEM],
      reasonCodes: ['snapshot_missing'],
    })
  }
  if (
    safeInput.readOnlyProtected === true
    || snapshot._newerVersion === true
    || (typeof snapshot.schemaVersion === 'number' && snapshot.schemaVersion > MAX_SUPPORTED_SCHEMA_VERSION)
  ) {
    return freezePayload({
      verified: null,
      total: null,
      stage: STATUS_STAGE.PROGRESS_UNKNOWN,
      complete: false,
      next: STATUS_NEXT.AWAIT_COMMITTED_SNAPSHOT,
      nextActors: [STATUS_ACTOR.SYSTEM],
      reasonCodes: ['snapshot_protected_or_unsupported'],
    })
  }

  // Step 1b: Positive current-session/task/generation identity proof (R2 Blocker 1)
  const idCheck = verifyPositiveIdentity(safeInput, snapshot)
  if (!idCheck.ok) {
    return unknownIdentity(idCheck.reasonCode)
  }

  // Step 2: Validate requirement items, duplicates, revisions, and review record (R2 Blocker 2)
  if (!Array.isArray(snapshot.items)) {
    return freezePayload({
      verified: null,
      total: null,
      stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
      complete: false,
      next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: ['invalid_items_structure'],
    })
  }
  if (snapshot.items.length === 0) {
    return freezePayload({
      verified: null,
      total: null,
      stage: STATUS_STAGE.PROGRESS_UNKNOWN,
      complete: false,
      next: STATUS_NEXT.AWAIT_COMMITTED_SNAPSHOT,
      nextActors: [STATUS_ACTOR.SYSTEM],
      reasonCodes: ['empty_items_snapshot'],
    })
  }

  const total = snapshot.items.length
  const hasValidContractRev = isPositiveInt(snapshot.contractRev)
  const hasValidWorkRev = isNonNegativeInt(snapshot.workRev)
  const hasAnyRevField = snapshot.contractRev !== undefined || snapshot.workRev !== undefined
  if (hasAnyRevField && (!hasValidContractRev || !hasValidWorkRev)) {
    return freezePayload({
      verified: null,
      total,
      stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
      complete: false,
      next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: ['incomplete_or_invalid_revision'],
    })
  }

  if (snapshot.latestReview !== undefined && snapshot.latestReview !== null) {
    const rev = snapshot.latestReview
    if (
      typeof rev !== 'object'
      || Array.isArray(rev)
      || !VALID_REVIEW_VERDICTS.has(rev.verdict)
      || !isPositiveInt(rev.contractRev)
      || !isNonNegativeInt(rev.workRev)
    ) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.VERIFY_CURRENT_REVIEW_APPROVAL,
        nextActors: [STATUS_ACTOR.REVIEWER, STATUS_ACTOR.USER],
        reasonCodes: ['incomplete_or_invalid_review'],
      })
    }
  }

  const reviewApprovedCurrent = isReviewApprovedForCurrentRev(snapshot)
  const reviewChangesCurrent = isReviewChangesRequestedForCurrentRev(snapshot)

  const seenItemIds = new Set()
  let verifiedCount = 0
  let hasFailedItem = false
  let hasPendingItem = false
  let hasReviewPendingItem = false
  let hasHumanPendingItem = false

  for (const item of snapshot.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['invalid_item_entry'],
      })
    }
    if (!hasNonEmptyString(item.id)) {
      return freezePayload({
        verified: null,
        total: null,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['missing_or_invalid_requirement_id'],
      })
    }
    const normItemId = item.id.trim()
    if (seenItemIds.has(normItemId)) {
      return freezePayload({
        verified: null,
        total: null,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['duplicate_requirement_id'],
      })
    }
    seenItemIds.add(normItemId)
    const verifyBy = item.verifyBy
    const status = item.status
    if (!VALID_VERIFY_BY.has(verifyBy) || !VALID_ITEM_STATUS.has(status)) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['invalid_item_status_or_verifier'],
      })
    }
    if (verifyBy === 'reviewer' && status === 'passed' && !reviewApprovedCurrent) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.VERIFY_CURRENT_REVIEW_APPROVAL,
        nextActors: [STATUS_ACTOR.REVIEWER, STATUS_ACTOR.USER],
        reasonCodes: ['reviewer_pass_without_current_approval'],
      })
    }
    if (verifyBy === 'human' && status === 'passed') {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['human_item_marked_passed'],
      })
    }
    if (status === 'passed') verifiedCount += 1
    else if (status === 'failed') hasFailedItem = true
    else if (status === 'pending') hasPendingItem = true
    else if (status === 'review_pending') hasReviewPendingItem = true
    else if (status === 'judgment_pending') hasHumanPendingItem = true
  }

  // Step 3: Validate checks, detect duplicate check IDs & overall vs sub-fact contradictions
  if (snapshot.checks !== undefined && snapshot.checks !== null && !Array.isArray(snapshot.checks)) {
    return freezePayload({
      verified: null,
      total,
      stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
      complete: false,
      next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: ['invalid_checks_structure'],
    })
  }
  const checks = Array.isArray(snapshot.checks) ? snapshot.checks : []
  const seenCheckIds = new Set()
  for (const c of checks) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['invalid_check_entry'],
      })
    }
    if (!hasNonEmptyString(c.id)) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['missing_or_invalid_check_id'],
      })
    }
    const normCheckId = c.id.trim()
    if (seenCheckIds.has(normCheckId)) {
      return freezePayload({
        verified: null,
        total,
        stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
        complete: false,
        next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
        nextActors: [STATUS_ACTOR.USER],
        reasonCodes: ['duplicate_check_id'],
      })
    }
    seenCheckIds.add(normCheckId)
  }

  const hasFailedCheck = hasFailedItem || checks.some((c) => c && typeof c === 'object' && c.status === 'failed')
  const hasPendingAction = Boolean(
    (typeof snapshot.pendingActionId === 'string' && snapshot.pendingActionId.length > 0)
    || safeInput.pendingAction === true,
  )
  const isInterrupted = Boolean(
    safeInput.interrupted === true
    || hasAnyRisk(snapshot.riskIds, INTERRUPTED_RISK_CODES)
    || (hasPendingAction && snapshot.workStatus === 'paused'),
  )
  const isInFlight = Boolean(
    safeInput.inFlight === true
    || hasPendingItem
    || checks.some((c) => c && typeof c === 'object' && (c.status === 'pending' || (typeof c.inFlight === 'number' && c.inFlight > 0))),
  )
  const isEnvBlocked = Boolean(
    safeInput.confirmedEnvironmentBlock === true
    || snapshot.outcome === 'pause_env'
    || hasAnyRisk(snapshot.riskIds, ENV_BLOCK_RISK_CODES),
  )
  const isCancelledOrPreempted = Boolean(
    safeInput.cancelled === true
    || hasAnyRisk(snapshot.riskIds, CANCELLED_RISK_CODES),
  )
  const hasArtifactOrScopeIssue = Boolean(
    (snapshot.artifactVerdict && typeof snapshot.artifactVerdict === 'object' && snapshot.artifactVerdict.state !== 'satisfied')
    || hasAnyRisk(snapshot.riskIds, ARTIFACT_RISK_CODES),
  )
  const isFinalReviewPending = Boolean(
    safeInput.finalReviewPending === true
    || snapshot.workStatus === 'reviewing'
    || snapshot.verificationStatus === 'pending_review'
    || snapshot.outcome === 'pause_awaiting_reviewer',
  )
  const hasUnverifiedAfterCheck = checks.some(
    (c) => c && typeof c === 'object' && c.when !== 'before' && c.status !== 'passed',
  )

  const outcomeConflictWithComplete = snapshot.outcome !== undefined
    && snapshot.outcome !== null
    && snapshot.outcome !== 'verified'
  const claimsDone = snapshot.workStatus === 'done'
  const claimsVerified = snapshot.verificationStatus === 'verified' || snapshot.outcome === 'verified'
  const claimsComplete = claimsDone || claimsVerified
  const hasBlockingSubFact = Boolean(
    verifiedCount !== total
    || hasFailedCheck
    || hasPendingAction
    || isInterrupted
    || isInFlight
    || isEnvBlocked
    || isCancelledOrPreempted
    || hasArtifactOrScopeIssue
    || isFinalReviewPending
    || hasReviewPendingItem
    || hasHumanPendingItem
    || hasUnverifiedAfterCheck
    || reviewChangesCurrent
    || outcomeConflictWithComplete,
  )

  if (
    claimsComplete
    && (
      hasBlockingSubFact
      || !claimsDone
      || snapshot.verificationStatus !== 'verified'
      || !hasValidContractRev
      || !hasValidWorkRev
    )
  ) {
    return freezePayload({
      verified: null,
      total,
      stage: STATUS_STAGE.EVIDENCE_INCONSISTENT,
      complete: false,
      next: STATUS_NEXT.RECONCILE_STATUS_CONFLICT,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: ['overall_and_item_state_conflict'],
    })
  }

  // Step 4: Operational safety priority classification
  if (snapshot.workStatus === 'paused' && snapshot.outcome === 'guard_violation'
    && Array.isArray(snapshot.riskIds) && snapshot.riskIds.includes('guard_violation')) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.GUARD_STOPPED,
      complete: false,
      next: hasPendingAction ? STATUS_NEXT.RECONCILE_EXISTING_ACTION : STATUS_NEXT.INSPECT_FAILURE_REASON,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: ['guard_violation'],
    })
  }
  if (hasPendingAction) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.INTERRUPTED_RECONCILE,
      complete: false,
      next: STATUS_NEXT.RECONCILE_EXISTING_ACTION,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: [isInterrupted ? 'interrupted_pending_action' : 'pending_action_unsettled'],
    })
  }
  if (isEnvBlocked) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.ENVIRONMENT_BLOCKED,
      complete: false,
      next: STATUS_NEXT.CHECK_ENVIRONMENT,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: ['environment_blocked'],
    })
  }
  if (hasFailedCheck) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.CHECK_FAILED,
      complete: false,
      next: STATUS_NEXT.INSPECT_FAILURE_REASON,
      nextActors: [STATUS_ACTOR.EXECUTOR, STATUS_ACTOR.USER],
      reasonCodes: ['check_failed'],
    })
  }
  if (isInFlight) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.CHECKING,
      complete: false,
      next: STATUS_NEXT.WAIT_FOR_RESULTS,
      nextActors: [STATUS_ACTOR.SYSTEM],
      reasonCodes: ['check_in_flight'],
    })
  }
  if (hasReviewPendingItem && hasHumanPendingItem) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.AWAITING_REVIEW_AND_HUMAN,
      complete: false,
      next: STATUS_NEXT.REVIEW_AND_HUMAN_CONFIRM,
      nextActors: [STATUS_ACTOR.REVIEWER, STATUS_ACTOR.HUMAN],
      reasonCodes: ['review_pending', 'judgment_pending'],
    })
  }
  if (hasReviewPendingItem) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.AWAITING_REVIEW,
      complete: false,
      next: STATUS_NEXT.REVIEW_CURRENT_REVISION,
      nextActors: [STATUS_ACTOR.REVIEWER],
      reasonCodes: ['review_pending'],
    })
  }
  if (hasHumanPendingItem) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.AWAITING_HUMAN,
      complete: false,
      next: STATUS_NEXT.WAIT_FOR_HUMAN_CONFIRMATION,
      nextActors: [STATUS_ACTOR.HUMAN],
      reasonCodes: ['judgment_pending'],
    })
  }
  if (isFinalReviewPending) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.AWAITING_FINAL_REVIEW,
      complete: false,
      next: STATUS_NEXT.WAIT_FOR_FINAL_REVIEW,
      nextActors: [STATUS_ACTOR.REVIEWER],
      reasonCodes: ['final_review_pending'],
    })
  }
  if (snapshot.workStatus === 'abandoned' || snapshot.outcome === 'abandoned') {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.ABANDONED,
      complete: false,
      next: STATUS_NEXT.TASK_ABANDONED,
      nextActors: [],
      reasonCodes: ['abandoned'],
    })
  }
  if (snapshot.workStatus === 'paused' || isCancelledOrPreempted || hasArtifactOrScopeIssue || reviewChangesCurrent) {
    const reasons = []
    if (isCancelledOrPreempted) reasons.push('cancelled_or_preempted')
    if (hasArtifactOrScopeIssue) reasons.push('artifact_or_scope_issue')
    if (reviewChangesCurrent) reasons.push('review_changes_requested')
    if (reasons.length === 0) reasons.push('paused')
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.PAUSED,
      complete: false,
      next: STATUS_NEXT.RESUME_OR_REVIEW_PAUSED,
      nextActors: [STATUS_ACTOR.USER],
      reasonCodes: reasons,
    })
  }
  if (verifiedCount === total && snapshot.workStatus === 'done' && snapshot.verificationStatus === 'verified' && hasValidContractRev && hasValidWorkRev) {
    return freezePayload({
      verified: verifiedCount,
      total,
      stage: STATUS_STAGE.COMPLETED,
      complete: true,
      next: STATUS_NEXT.NONE,
      nextActors: [],
      reasonCodes: ['declared_contract_items_verified'],
    })
  }
  return freezePayload({
    verified: verifiedCount,
    total,
    stage: STATUS_STAGE.IN_PROGRESS,
    complete: false,
    next: STATUS_NEXT.CONTINUE_EXECUTION,
    nextActors: [STATUS_ACTOR.EXECUTOR],
    reasonCodes: ['in_progress'],
  })
}

/**
 * Async convenience helper enforcing fail-closed access checks BEFORE calling `readCommitted`.
 */
export async function readCommittedStatusSummary({
  sessionId,
  canAccessSession,
  readCommitted,
  isReadOnlyProtected,
  ...context
} = {}) {
  if (!checkAccess(sessionId, canAccessSession, context.access)) {
    return Object.freeze({ denied: true, payload: null })
  }
  let protectedFlag = false
  if (typeof isReadOnlyProtected === 'function') {
    try {
      protectedFlag = Boolean(isReadOnlyProtected(sessionId))
    } catch {
      protectedFlag = true
    }
  }
  if (protectedFlag) {
    return projectContractStatusSummary({
      ...context,
      sessionId,
      canAccessSession: () => true,
      readOnlyProtected: true,
      snapshot: null,
    })
  }
  if (typeof readCommitted !== 'function') {
    return projectContractStatusSummary({
      ...context,
      sessionId,
      canAccessSession: () => true,
      snapshot: null,
    })
  }
  let snapshot = null
  try {
    snapshot = await readCommitted(sessionId)
  } catch {
    return projectContractStatusSummary({
      ...context,
      sessionId,
      canAccessSession: () => true,
      readOnlyProtected: true,
      snapshot: null,
    })
  }
  return projectContractStatusSummary({
    ...context,
    sessionId,
    canAccessSession: () => true,
    readOnlyProtected: Boolean(snapshot && snapshot._newerVersion === true),
    snapshot,
  })
}
