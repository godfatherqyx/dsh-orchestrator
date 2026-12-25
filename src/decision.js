import { EVIDENCE_STATUS } from './evidence.js'

export const DEFAULT_CONTRACT_QUOTAS = Object.freeze({
  supplementBatch: 1,
  localFix: 1,
  adjudicate: 1,
  postAdjudicateFix: 1,
  infraRecover: 1,
  escalate: 2,
  maxReviewRounds: 2,
})

/**
 * Evaluate structured risks for `contractMode: "on"`.
 * Resolved risks (e.g. search-zero-match, pre-fix repro later turned green, safely recovered transport error)
 * do NOT permanently force final review.
 */
export function evaluateContractRisks(signals = {}) {
  const unresolved = []
  const resolved = []

  if (signals.outOfBounds) unresolved.push({ id: 'out_of_bounds', kind: 'hard', detail: 'Modified files outside declared writeTargets.' })
  if (signals.suspiciousTestWeakening) unresolved.push({ id: 'test_weakening', kind: 'hard', detail: 'Undeclared edits to test files.' })
  if (signals.userEditConflict) unresolved.push({ id: 'user_edit_conflict', kind: 'hard', detail: 'External user edit detected after baseline.' })
  if (signals.requirementConflict) unresolved.push({ id: 'requirement_conflict', kind: 'hard', detail: 'User requirement conflict requires confirmation.' })
  if (signals.unknownSideEffects) unresolved.push({ id: 'unknown_side_effects', kind: 'hard', detail: 'Side effects could not be confirmed.' })
  if (signals.thrashing) unresolved.push({ id: 'thrashing', kind: 'hard', detail: 'Repeated edit thrashing detected.' })

  if (signals.searchZeroMatch) resolved.push('search_zero_match')
  if (signals.preFixReproTurnedGreen) resolved.push('pre_fix_repro_resolved')
  if (signals.recoveredTransientError) resolved.push('transient_error_recovered')

  return { unresolved, resolved }
}

/**
 * Anti-spin evaluator: nudge at 6 steps without progress, adjudicate/pause at 12.
 * Long check waits do not count as spin.
 */
export function evaluateContractSpin({ stepsWithoutProgress = 0, waitingOnLongCheck = false } = {}) {
  if (waitingOnLongCheck) return { state: 'ok', stepsWithoutProgress }
  if (stepsWithoutProgress >= 12) return { state: 'escalate', stepsWithoutProgress }
  if (stepsWithoutProgress >= 6) return { state: 'nudge', stepsWithoutProgress }
  return { state: 'ok', stepsWithoutProgress }
}

/**
 * Pure 10-priority decision function for `contractMode: "on"`.
 * Returns a single deterministic action based ONLY on unresolved issues and verified facts.
 */
export function decide(snapshot = {}) {
  const owner = snapshot.owner || 'inline'
  const quotas = { ...DEFAULT_CONTRACT_QUOTAS, ...(snapshot.remainingActions || {}) }
  const dedupedFailures = new Set(Array.isArray(snapshot.dedupedFailures) ? snapshot.dedupedFailures : [])
  const checks = Array.isArray(snapshot.checks) ? snapshot.checks : []
  const itemStates = Array.isArray(snapshot.itemStates) ? snapshot.itemStates : []
  const risks = Array.isArray(snapshot.unresolvedRisks) ? snapshot.unresolvedRisks : []

  // Priority 1: Cancellation, invalid approval, permission denied, user edit conflict, insufficient budget
  if (
    snapshot.cancelled
    || snapshot.approvalInvalid
    || snapshot.reviewFailure
    || snapshot.permissionDenied
    || snapshot.userEditConflict
    || snapshot.budgetInsufficient
  ) {
    const reasons = []
    if (snapshot.cancelled) reasons.push('cancelled')
    if (snapshot.approvalInvalid) reasons.push('approval_invalid')
    if (snapshot.reviewFailure) reasons.push(snapshot.reviewFailure)
    if (snapshot.permissionDenied) reasons.push('permission_denied')
    if (snapshot.userEditConflict) reasons.push('user_edit_conflict')
    if (snapshot.budgetInsufficient) reasons.push('budget_insufficient')
    return {
      action: 'pause',
      actor: 'user',
      reasonCodes: reasons,
      evidenceIds: [],
      summary: `Paused (${reasons.join(', ')}); workspace diff and checklist preserved.`,
    }
  }

  // Priority 2: In-flight calls, previous writer active, unknown side effects
  if (snapshot.inFlightCalls > 0 || snapshot.previousWriterActive || snapshot.unknownSideEffects) {
    const reasons = []
    if (snapshot.inFlightCalls > 0) reasons.push('in_flight_calls')
    if (snapshot.previousWriterActive) reasons.push('previous_writer_active')
    if (snapshot.unknownSideEffects) reasons.push('unknown_side_effects')
    return {
      action: 'wait_or_block',
      actor: 'system',
      reasonCodes: reasons,
      evidenceIds: [],
      summary: `Waiting/blocked (${reasons.join(', ')}); reconciling active work before dispatching.`,
    }
  }

  // Priority 3: Transient infra failure vs missing env/credentials/env_blocked
  const envBlockedChecks = checks.filter((c) => Boolean(c.envBlocked))
  const hasEnvBlocked = Boolean(snapshot.envBlocked || envBlockedChecks.length > 0 || snapshot.regressionEnvBlocked)
  if (snapshot.missingCredentials || snapshot.missingDependency || hasEnvBlocked) {
    const reasons = []
    if (snapshot.missingCredentials) reasons.push('missing_credentials')
    if (snapshot.missingDependency) reasons.push('missing_dependency')
    if (hasEnvBlocked) reasons.push('env_blocked')
    const blockedIds = [
      ...envBlockedChecks.map((c) => c.id),
      ...(snapshot.regressionEnvBlocked ? ['__repo_regression__'] : []),
    ]
    return {
      action: 'pause_env',
      actor: 'user',
      reasonCodes: reasons,
      evidenceIds: [...new Set(blockedIds)],
      summary: `Blocked by environment/credentials (${reasons.join(', ')}); cannot be resolved by Planner.`,
    }
  }
  // A returned revision is not a missing verdict. Only a new revision can
  // proceed; never spend another review or execution round on this one.
  if (snapshot.latestReview?.verdict === 'changes_requested'
      && snapshot.latestReview.contractRev === snapshot.contractRev
      && snapshot.latestReview.workRev === snapshot.workRev) {
    return {
      action: 'pause', actor: 'user', reasonCodes: ['review_changes_requested'], evidenceIds: [],
      summary: 'Changes requested. Revise the contract before another review.',
    }
  }
  if (snapshot.transientInfraError) {
    if (quotas.infraRecover > 0) {
      return {
        action: 'infra_recover',
        actor: snapshot.hasFallbackExecutor ? 'fallback_executor' : owner,
        reasonCodes: ['transient_infra_error'],
        evidenceIds: [],
        deductKey: 'infraRecover',
        summary: 'Recovering from transient infrastructure/upstream error.',
      }
    }
    return {
      action: 'settle_partial',
      actor: 'user',
      reasonCodes: ['infra_recover_exhausted'],
      evidenceIds: [],
      summary: 'Transient infrastructure recovery quota exhausted; settling partial.',
    }
  }

  // Priority 4: Out-of-bounds writes, suspicious test weakening, requirement conflict, touched user edits
  if (
    snapshot.outOfBounds
    || (snapshot.artifactVerdict && snapshot.artifactVerdict.state !== 'satisfied')
    || snapshot.suspiciousTestWeakening
    || snapshot.requirementConflict
    || snapshot.touchedUserEdits
  ) {
    const reasons = []
    if (snapshot.outOfBounds) reasons.push('out_of_bounds')
    if (snapshot.artifactVerdict && snapshot.artifactVerdict.state !== 'satisfied') {
      reasons.push(snapshot.artifactVerdict.state === 'violated' ? 'artifact_violation' : 'artifact_evidence_unknown')
    }
    if (snapshot.suspiciousTestWeakening) reasons.push('suspicious_test_weakening')
    if (snapshot.requirementConflict) reasons.push('requirement_conflict')
    if (snapshot.touchedUserEdits) reasons.push('touched_user_edits')
    const askUser = Boolean(snapshot.requirementConflict || snapshot.touchedUserEdits)
    return {
      action: 'freeze_and_escalate',
      actor: askUser ? 'user' : 'planner',
      reasonCodes: reasons,
      evidenceIds: [],
      summary: `Frozen writes due to ${reasons.join(', ')}.`,
    }
  }

  const failedChecks = checks.filter((c) => c.status === EVIDENCE_STATUS.FAILED)
  const missingOrStaleChecks = checks.filter(
    (c) => !c.envBlocked && (c.status === EVIDENCE_STATUS.MISSING || c.status === EVIDENCE_STATUS.STALE || c.status === EVIDENCE_STATUS.UNKNOWN) && c.command,
  )
  const regressionFailed = snapshot.regressionStatus === EVIDENCE_STATUS.FAILED
  const regressionMissingOrStale = !snapshot.regressionEnvBlocked
    && (snapshot.regressionStatus === EVIDENCE_STATUS.MISSING
      || snapshot.regressionStatus === EVIDENCE_STATUS.STALE
      || snapshot.regressionStatus === EVIDENCE_STATUS.UNKNOWN)
    && Boolean(snapshot.hasRegressionCommand)

  // Priority 5: Confirmed implementation failure with untried fix & quota
  if (failedChecks.length > 0 || regressionFailed) {
    const failIds = failedChecks.map((c) => c.id)
    if (regressionFailed) failIds.push('__repo_regression__')
    if (snapshot.singleUsePlanConsumed) {
      return {
        action: 'settle_partial', actor: 'user', evidenceIds: failIds,
        reasonCodes: ['confirmed_check_failure', 'new_execution_plan_required'],
        summary: 'The approved check ran and failed. Re-plan before attempting another execution.',
      }
    }
    const retryGroupKey = snapshot.retryGroupKey || `fail:${failIds.join('+')}:${snapshot.inputsHash || '0'}`
    const alreadyTried = dedupedFailures.has(retryGroupKey)

    if (!alreadyTried && quotas.localFix > 0 && !snapshot.adjudicationDone) {
      return {
        action: 'executor_local_fix',
        actor: owner,
        reasonCodes: ['confirmed_check_failure'],
        evidenceIds: failIds,
        retryGroupKey,
        deductKey: 'localFix',
        summary: `Fix failing check(s) (${failIds.join(', ')}) and re-run invalidated checks.`,
      }
    }
    if (!alreadyTried && snapshot.adjudicationDone && quotas.postAdjudicateFix > 0) {
      return {
        action: 'executor_local_fix',
        actor: owner,
        reasonCodes: ['post_adjudicate_targeted_fix'],
        evidenceIds: failIds,
        retryGroupKey,
        deductKey: 'postAdjudicateFix',
        summary: `Apply adjudicated targeted fix for (${failIds.join(', ')}).`,
      }
    }
  }

  // Priority 6: Missing/stale/unknown checks with known method -> single batched supplement to SAME owner
  if (missingOrStaleChecks.length > 0 || regressionMissingOrStale) {
    const needIds = missingOrStaleChecks.map((c) => c.id)
    if (regressionMissingOrStale) needIds.push('__repo_regression__')
    if (quotas.supplementBatch > 0) {
      return {
        action: 'executor_supplement_checks',
        actor: owner,
        reasonCodes: ['missing_or_stale_checks'],
        evidenceIds: needIds,
        deductKey: 'supplementBatch',
        summary: `Run batched missing/stale check(s): ${needIds.join(', ')}.`,
      }
    }
  }

  // Priority 7: Persistent failure or unclear root cause with adjudicable technical choice
  if ((failedChecks.length > 0 || regressionFailed || snapshot.spinEscalated) && quotas.adjudicate > 0) {
    const failIds = failedChecks.map((c) => c.id)
    if (regressionFailed) failIds.push('__repo_regression__')
    return {
      action: 'planner_adjudicate',
      actor: 'planner',
      reasonCodes: [snapshot.spinEscalated ? 'spin_escalated' : 'persistent_failure_adjudication'],
      evidenceIds: failIds,
      deductKey: 'adjudicate',
      summary: `Escalate compact adjudication packet to Planner for (${failIds.join(', ') || 'spin'}).`,
    }
  }

  // Priority 8: Missing evidence still blocks review. Human judgment is a
  // separate obligation: defer it, but never count either pending state as passed.
  const reviewPendingItems = itemStates.filter((it) => it.status === 'review_pending')
  const judgmentItems = itemStates.filter((it) => it.status === 'judgment_pending')
  const unverifiedItems = itemStates.filter((it) => it.status !== EVIDENCE_STATUS.PASSED)
  const unverifiedChecks = checks.filter((c) => c.status !== EVIDENCE_STATUS.PASSED)
  const unverifiedRegression = snapshot.regressionStatus !== EVIDENCE_STATUS.PASSED
    && (snapshot.hasRegressionCommand || (snapshot.regressionStatus != null && snapshot.regressionStatus !== 'none'))
  const settlePartial = () => {
    const ids = [
      ...unverifiedItems.map((i) => i.id),
      ...unverifiedChecks.map((c) => c.id),
      ...(unverifiedRegression ? ['__repo_regression__'] : []),
    ]
    return {
      action: 'settle_partial',
      actor: 'user',
      reasonCodes: [judgmentItems.length > 0 ? 'requires_user_judgment' : 'unverified_or_quota_exhausted'],
      evidenceIds: [...new Set(ids)],
      summary: `Partial/unconfirmed completion (${itemStates.length - unverifiedItems.length}/${itemStates.length} verified).`,
    }
  }
  if (
    unverifiedItems.some((it) => it.status !== 'review_pending' && it.status !== 'judgment_pending')
    || unverifiedChecks.length > 0
    || unverifiedRegression
  ) return settlePartial()

  // Priority 9: Review may proceed independently of human confirmation.
  const reviewRequired = Boolean(
    snapshot.userRequestedReview
    || snapshot.finalReviewPolicy === 'always'
    || snapshot.contractReviewHint === 'required'
    || risks.length > 0
    || reviewPendingItems.length > 0,
  )
  const reviewApprovedForCurrentRev = Boolean(
    snapshot.latestReview
    && snapshot.latestReview.verdict === 'approved'
    && Number.isSafeInteger(snapshot.contractRev) && snapshot.contractRev > 0
    && Number.isSafeInteger(snapshot.workRev) && snapshot.workRev >= 0
    && snapshot.latestReview.workRev === snapshot.workRev
    && snapshot.latestReview.contractRev === snapshot.contractRev,
  )
  if (reviewRequired && !reviewApprovedForCurrentRev) {
    if (snapshot.finalReviewPolicy === 'off' && (snapshot.userRequestedReview || reviewPendingItems.length > 0)) {
      const reasons = []
      if (snapshot.userRequestedReview) reasons.push('final_review_off_conflicts_with_user_request')
      if (reviewPendingItems.length > 0) reasons.push('final_review_off_conflicts_with_reviewer_item')
      return {
        action: 'pause',
        actor: 'user',
        reasonCodes: reasons,
        evidenceIds: reviewPendingItems.map((i) => i.id),
        summary: snapshot.userRequestedReview
          ? 'finalReview is off but user requested review; confirm before proceeding.'
          : 'finalReview is off but contract has verifyBy: "reviewer" item(s); confirm or enable review before proceeding.',
      }
    }
    if (snapshot.finalReviewPolicy === 'off' && judgmentItems.length > 0) return settlePartial()
    if (snapshot.dedicatedReviewerConfigured && !snapshot.dedicatedReviewerAvailable && !snapshot.preAuthorizedReviewerFallback) {
      return {
        action: 'pause_awaiting_reviewer',
        actor: 'user',
        reasonCodes: ['dedicated_reviewer_unavailable'],
        evidenceIds: [],
        summary: 'Dedicated Reviewer is unavailable and no fallback was pre-authorized; paused awaiting review.',
      }
    }
    if ((snapshot.reviewRoundsUsed || 0) >= Math.min(snapshot.existingReviewCap ?? 2, quotas.maxReviewRounds)) {
      return {
        action: 'settle_partial',
        actor: 'user',
        reasonCodes: ['review_round_cap_reached'],
        evidenceIds: [],
        summary: 'Review round cap reached without approval; settling partial.',
      }
    }
    const finalReviewReasons = []
    if (risks.length > 0) finalReviewReasons.push('unresolved_hard_risk')
    if (reviewPendingItems.length > 0) finalReviewReasons.push('reviewer_item_verification')
    if (finalReviewReasons.length === 0) finalReviewReasons.push('review_required')
    return {
      action: 'final_review',
      actor: snapshot.dedicatedReviewerConfigured ? 'reviewer' : 'planner',
      reasonCodes: finalReviewReasons,
      evidenceIds: [...new Set([...risks.map((r) => r.id), ...reviewPendingItems.map((i) => i.id)])],
      summary: 'Entering read-only Final Review.',
    }
  }

  // Only the evidence tracker can promote a reviewer item after approval.
  if (unverifiedItems.length > 0) return settlePartial()

  // Empty snapshot can never be certified as deliver_done
  if (itemStates.length === 0 && checks.length === 0) {
    return {
      action: 'settle_partial',
      actor: 'user',
      reasonCodes: ['empty_contract_snapshot'],
      evidenceIds: [],
      summary: 'Empty contract snapshot cannot be certified as done.',
    }
  }

  // Priority 10: All declared items (+ configured regression, if any) passed, risks cleared, review satisfied, no in-flight writes
  const regressionVerified = snapshot.hasRegressionCommand && snapshot.regressionStatus === 'passed'
  return {
    action: 'deliver_done',
    actor: owner,
    reasonCodes: [regressionVerified ? 'declared_items_and_regression_verified' : 'declared_items_verified_no_regression'],
    evidenceIds: itemStates.map((i) => i.id),
    summary: regressionVerified
      ? `Verified ${itemStates.length}/${itemStates.length} declared contract item(s) and configured regression check (requirement coverage not externally verified).`
      : `Verified ${itemStates.length}/${itemStates.length} declared contract item(s); no overall regression check configured.`,
  }
}
