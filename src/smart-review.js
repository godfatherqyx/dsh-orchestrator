import {
  analyzePlanCoverage,
  detectTouchedTestFiles,
  evaluateExecutionEfficiency,
} from './policy.js'

/**
 * Evaluate whether `finalReview` should fire for the current turn, scoping
 * isolated worker checks strictly to the active turn/batch.
 */
export function evaluateSmartFinalReview({
  effective,
  state,
  rt,
  sessionId = null,
  workers,
  filterExistingOutOfBounds,
  smartUnverifiedWriteThreshold = 3,
}) {
  const mode = effective?.finalReview
  if (mode === 'off' || mode === false) return { shouldReview: false, reasons: ['final_review_off'] }
  if (mode === 'always' || mode === true) return { shouldReview: true, reasons: ['final_review_always'] }
  if (mode !== 'smart') return { shouldReview: false, reasons: ['final_review_unknown'] }

  const reasons = []
  const verifyMissedOrFailed = Boolean(
    rt.verifyEvidence?.command
    && (rt.verifyEvidence.status === 'not-observed'
      || rt.verifyEvidence.status === 'failed'
      || rt.verifyEvidence.status === 'stale'
      || rt.verifyEvidence.status === 'unknown'
      || rt.verifyEvidence.status === 'observed-pending'),
  )
  if (verifyMissedOrFailed) reasons.push(`verify_${rt.verifyEvidence.status || 'missed'}`)

  const modFiles = [...(rt.modifiedFiles || []), ...(rt.isolatedWorkerModifiedFiles || [])]
  const targetFiles = rt.targetFiles?.length ? rt.targetFiles : (rt.isolatedWorkerTargetFiles || [])
  const cov = analyzePlanCoverage(targetFiles, modFiles, rt.workspaceRoot)
  const oobFiles = typeof filterExistingOutOfBounds === 'function'
    ? filterExistingOutOfBounds(cov.outOfBoundsFiles, rt.workspaceRoot)
    : cov.outOfBoundsFiles
  const testAudit = detectTouchedTestFiles(modFiles, targetFiles, rt.workspaceRoot)
  const inlineEff = evaluateExecutionEfficiency({
    steps: rt.executorStepsInTurn,
    toolCalls: rt.executorToolCallsInTurn,
    fileEditCounts: rt.executorFileEditCounts,
    toolErrors: rt.toolErrorsInTurn,
  })
  const sid = sessionId || state?.sessionId || ''
  const allWorkers = ((rt.isolatedWorkersDispatchedInTurn || 0) > 0 && sid && workers)
    ? workers.listForParent(sid)
    : []
  const batchIds = rt.isolatedWorkerBatchIds
  const sessionWorkers = (batchIds && batchIds.size > 0)
    ? allWorkers.filter((w) => batchIds.has(w.workerId))
    : allWorkers.filter((w) => (w.parentTurnSeq || 0) === (rt.userTurnSeq || 0))
  const unverifiedBatchWorkers = sessionWorkers.filter((w) => {
    const wModCount = (w.waveModifiedFiles?.length || 0) + (w.waveShellWriteCalls || 0)
    return wModCount > 0 && (w.waveVerifyStatus || w.verifyStatus) !== 'passed'
  })
  const isolatedUnverifiedEdits = Boolean(
    rt.isolatedWorkersDispatchedInTurn > 0
    && unverifiedBatchWorkers.length > 0,
  )
  rt.lastUnverifiedWorkerDetails = isolatedUnverifiedEdits
    ? unverifiedBatchWorkers.map((w) => ({
        workerId: w.workerId,
        summary: w.summary,
        verifyStatus: w.waveVerifyStatus || w.verifyStatus,
        targetFiles: w.targetFiles,
      }))
    : []

  if (rt.hadHandbackInTurn) reasons.push('had_handback')
  if (rt.toolErrorsInTurn > 0) reasons.push('tool_errors')
  if (rt.isolatedWorkerHadFailureInTurn) reasons.push('isolated_worker_failure')
  if (rt.isolatedWorkerVerifyFailed) reasons.push('isolated_verify_failed')
  if (rt.isolatedWorkerVerifyMissed) reasons.push('isolated_verify_missed')
  if (rt.isolatedWorkerHadThrashing) reasons.push('isolated_thrashing')
  if (rt.isolatedWorkerHardCapped) reasons.push('isolated_hard_capped')
  if (inlineEff.thrashing) reasons.push('inline_thrashing')
  if (rt.verifyEvidence?.status === 'criteria-only' && modFiles.length > 0) reasons.push('criteria_only_edits')
  if (rt.isolatedWorkerCriteriaOnly && modFiles.length > 0) reasons.push('isolated_criteria_only_edits')
  if (isolatedUnverifiedEdits) reasons.push('isolated_unverified_edits')
  if (cov.missedTargetFiles.length > 0 && modFiles.length > 0) reasons.push('missed_target_files')
  if (testAudit.undeclaredTestFiles.length > 0) reasons.push('undeclared_test_files')
  if (state.handoffsInTurn > 1 && (rt.reviewRoundsInTurn || 0) === 0) reasons.push('multi_handoff_no_review')
  if (oobFiles.length > 0) reasons.push('out_of_bounds_files')
  if (reasons.length > 0) {
    if (rt.handoffReviewHint === 'required' || rt.isolatedWorkerReviewRequired) reasons.push('review_hint_required')
    return { shouldReview: true, reasons }
  }
  if (rt.handoffReviewHint === 'required' || rt.isolatedWorkerReviewRequired) {
    return { shouldReview: true, reasons: ['review_hint_required'] }
  }
  if (rt.handoffReviewHint === 'skip') {
    return { shouldReview: false, reasons: ['review_hint_skip'] }
  }
  if (!rt.verifyEvidence?.command && (rt.executorWriteCallsInTurn || 0) >= smartUnverifiedWriteThreshold) {
    return { shouldReview: true, reasons: ['unverified_writes_threshold'] }
  }
  return { shouldReview: false, reasons: [] }
}

/**
 * Record completed, first-pass (no-rework), rework, and verified turn counters.
 * Keeps `firstPassTurns` backward-compatible with legacy piped/unconfirmed turns
 * while exposing `verifiedTurns` strictly for turns with positive verification evidence.
 */
export function recordTurnOutcome(state, rt, store) {
  if (!rt.hadExecutedInTurn || rt.turnOutcomeRecorded) return
  // Pure zero-handoff self-execution (both legacy and contract) stays out of Executor turn denominators (0, 0, 0).
  if (rt.executedSelfInTurn && state.handoffsInTurn === 0) {
    rt.turnOutcomeRecorded = true
    rt.hadExecutedInTurn = false
    return
  }
  const isContractTurn = Boolean(rt.hadContractInTurn || rt.contract || rt.contractOutcomeInTurn !== null)
  // Interrupted/paused/partial contracts are NOT completed deliverables and must stay out of completedTurns.
  if (isContractTurn && rt.contractOutcomeInTurn !== 'verified') {
    rt.turnOutcomeRecorded = true
    rt.hadExecutedInTurn = false
    return
  }
  state.completedTurns = (state.completedTurns || 0) + 1
  const verifyClean = rt.verifyEvidence?.status !== 'failed'
    && rt.verifyEvidence?.status !== 'stale'
    && !rt.verifyNotStartedInTurn
  const contractCleanFirstPass = !isContractTurn || !rt.hadContractLocalFixInTurn
  const cleanFirstPass = !rt.hadHandbackInTurn
    && !rt.hadAutoFailoverInTurn
    && !rt.hadReviewReworkInTurn
    && !rt.isolatedWorkerHadFailureInTurn
    && !rt.isolatedWorkerVerifyFailed
    && !rt.isolatedWorkerVerifyMissed
    && state.handoffsInTurn === 1
    && verifyClean
    && contractCleanFirstPass
  if (cleanFirstPass) {
    state.firstPassTurns = (state.firstPassTurns || 0) + 1
  } else {
    state.reworkTurns = (state.reworkTurns || 0) + 1
  }
  const workerBlocked = rt.isolatedWorkersDispatchedInTurn > 0
    && (rt.isolatedWorkerHadFailureInTurn
      || rt.isolatedWorkerVerifyFailed
      || rt.isolatedWorkerVerifyMissed
      || rt.isolatedWorkerCriteriaOnly
      || (rt.lastUnverifiedWorkerDetails?.length > 0))
  const positivelyVerified = isContractTurn
    ? rt.contractOutcomeInTurn === 'verified'
    : (!workerBlocked && (rt.verifyEvidence?.status === 'passed' || rt.isolatedWorkersDispatchedInTurn > 0))
  if (positivelyVerified) {
    state.verifiedTurns = (state.verifiedTurns || 0) + 1
  }
  rt.turnOutcomeRecorded = true
  rt.hadExecutedInTurn = false
  store?.scheduleSave?.()
}
