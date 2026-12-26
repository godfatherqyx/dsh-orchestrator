import { evaluateExecutionEfficiency } from './policy.js'
import { formatRoute } from './catalog.js'
import { isWorkerActiveStatus, mapStopReasonToWorkerStatus } from './workers.js'

/**
 * Settle a specific worker wave idempotently.
 * Enforces `expectedInstanceGen`, `expectedWave`, and `expectedRunId` when provided
 * so a late callback from an earlier wave or superseded worker instance can never
 * overwrite a resumed or newer worker.
 */
export function settleWorkerWave({
  sessionId,
  workerId,
  stopReason = null,
  error = null,
  expectedInstanceGen = null,
  expectedWave = null,
  expectedRunId = null,
  workers,
  store,
  runtimeFor,
  syncPersistedWorkers,
} = {}) {
  const mapped = mapStopReasonToWorkerStatus(stopReason, error)
  const settled = workers.markSettled(workerId, {
    status: mapped.status,
    error,
    stopReason,
    expectedInstanceGen,
    expectedWave,
    expectedRunId,
  })
  if (!settled) return null
  const effective = store.getEffective(sessionId)
  const rt = runtimeFor(sessionId)
  rt.planningStepsInPhase = 0
  rt.planNudgesSentInPhase = 0
  rt.pendingPlanningNudge = null
  if (mapped.status === 'failed' || mapped.status === 'stopped') {
    if ((settled.parentTurnSeq || 0) === (rt.userTurnSeq || 0)) {
      rt.isolatedWorkerHadFailureInTurn = true
    }
  }
  const isLateTurnSettlement = Number.isSafeInteger(settled.parentTurnSeq)
    && settled.parentTurnSeq !== (rt.userTurnSeq || 0)
  if (isLateTurnSettlement) {
    if (!Array.isArray(rt.lateSettledWorkers)) rt.lateSettledWorkers = []
    const key = `${workerId}:${settled.wave || 1}`
    if (!rt.lateSettledWorkers.some((e) => `${e.workerId}:${e.wave || 1}` === key)) {
      rt.lateSettledWorkers.push({
        workerId,
        wave: settled.wave || 1,
        summary: settled.summary,
        status: mapped.status,
        verifyStatus: settled.waveVerifyStatus || settled.verifyStatus,
        error: settled.lastError || null,
        parentTurnSeq: settled.parentTurnSeq,
        taskId: settled.taskId || null,
        modifiedFiles: [...(settled.waveModifiedFiles || settled.turnModifiedFiles || settled.modifiedFiles)],
        endedAt: settled.endedAt,
      })
    }
  } else {
    const settledTurnFiles = settled.waveModifiedFiles || settled.turnModifiedFiles || settled.modifiedFiles
    for (const fp of settledTurnFiles) {
      rt.isolatedWorkerModifiedFiles.add(fp)
    }
    rt.isolatedWorkerShellWrites = (rt.isolatedWorkerShellWrites || 0) + (settled.waveShellWriteCalls || 0)
    const wStatus = settled.waveVerifyStatus || settled.verifyStatus
    if (wStatus === 'failed') {
      rt.isolatedWorkerVerifyFailed = true
    } else if (wStatus === 'criteria-only') {
      rt.isolatedWorkerCriteriaOnly = true
    } else if (settled.verifyNotStarted || (settled.verifyCommand && (wStatus === 'not-observed' || wStatus === 'unknown' || wStatus === 'observed-pending' || wStatus === 'stale'))) {
      rt.isolatedWorkerVerifyMissed = true
    }
    const wEff = evaluateExecutionEfficiency({
      steps: settled.steps,
      toolCalls: settled.toolCalls,
      fileEditCounts: settled.fileEditCounts,
      toolErrors: settled.toolErrors,
      hardCapped: settled.hardCapped,
    })
    if (wEff.thrashing) rt.isolatedWorkerHadThrashing = true
    if (settled.hardCapped) rt.isolatedWorkerHardCapped = true
    if (settled.toolErrors > 0) {
      rt.toolErrorsInTurn = (rt.toolErrorsInTurn || 0) + settled.toolErrors
    }
  }
  syncPersistedWorkers(sessionId)
  const execLabel = settled.executor || formatRoute(effective.executor)
  const planLabel = formatRoute(effective.planner)
  if (mapped.historyType === 'isolated_complete') {
    const fileLabel = settled.modifiedFiles.size === 0 && (settled.shellWriteCalls || 0) > 0
      ? 'shell-scripted edits'
      : `${settled.modifiedFiles.size} files`
    store.pushHistory(sessionId, {
      type: 'isolated_complete',
      fromModel: execLabel,
      toModel: planLabel,
      summary: `Worker finished (${settled.steps} steps, ${fileLabel}): ${settled.summary}`,
    })
  } else if (mapped.historyType === 'isolated_stopped') {
    store.pushHistory(sessionId, {
      type: 'isolated_stopped',
      fromModel: execLabel,
      toModel: planLabel,
      summary: `Stopped Worker ${workerId.slice(0, 12)}: ${settled.summary}`,
    })
  } else {
    const reasonStr = error
      ? String(error).slice(0, 180)
      : (stopReason ? `stopReason: ${stopReason}` : 'Worker failed')
    store.pushHistory(sessionId, {
      type: 'isolated_failed',
      fromModel: execLabel,
      toModel: planLabel,
      summary: `Worker failed: ${settled.summary}`,
      reason: reasonStr,
    })
  }
  store.scheduleSave()
  return settled
}

/**
 * Request interruption for an active worker without declaring terminal quiescence.
 * Only a real terminal event (`subagent/end` or `receipt.result`) may settle the
 * worker and release its target file ownership.
 */
export async function requestStopWorker({
  sessionId,
  workerId,
  workers,
  getSubagents,
  syncPersistedWorkers,
} = {}) {
  if (!sessionId || !workerId) return { ok: false, error: 'sessionId and workerId are required.' }
  const w = workers.getWorker(workerId)
  if (!w || workers.getParentSessionId(workerId) !== sessionId) {
    return { ok: false, error: `Worker "${workerId}" not found for this session.` }
  }
  if (isWorkerActiveStatus(w.status)) {
    const subagents = typeof getSubagents === 'function' ? getSubagents() : null
    const canInterrupt = Boolean(
      subagents && (typeof subagents.interruptByUser === 'function' || typeof subagents.interrupt === 'function'),
    )
    if (!canInterrupt) {
      return { ok: false, error: 'Host does not expose a worker interrupt method.' }
    }
    try {
      let intRes
      if (typeof subagents.interruptByUser === 'function') {
        intRes = await subagents.interruptByUser(workerId)
      } else {
        intRes = await subagents.interrupt(workerId, { kind: 'user' })
      }
      if (intRes && typeof intRes === 'object' && intRes.accepted === false) {
        return { ok: false, error: intRes.reason || 'Host rejected worker interrupt.' }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    workers.markStopRequested(workerId)
    if (typeof syncPersistedWorkers === 'function') syncPersistedWorkers(sessionId)
  }
  return { ok: true, status: w.status, stopRequested: w.status === 'stopRequested' }
}

/**
 * Send interrupt requests to all active workers in a session without falsely
 * marking them stopped before terminal confirmation arrives.
 */
export async function requestStopAllWorkers({
  sessionId,
  workers,
  getSubagents,
  logger = null,
  syncPersistedWorkers = null,
} = {}) {
  if (!sessionId) return
  const list = workers.listForParent(sessionId).filter((w) => isWorkerActiveStatus(w.status))
  if (list.length === 0) return
  const subagents = typeof getSubagents === 'function' ? getSubagents() : null
  let changed = false
  for (const w of list) {
    if (subagents) {
      try {
        if (typeof subagents.interruptByUser === 'function') {
          await subagents.interruptByUser(w.workerId)
        } else if (typeof subagents.interrupt === 'function') {
          await subagents.interrupt(w.workerId, { kind: 'user' })
        }
      } catch (err) {
        logger?.warn?.('[dsh-orchestrator] Failed to interrupt worker %s: %s', w.workerId, err instanceof Error ? err.message : String(err))
      }
    }
    if (workers.markStopRequested(w.workerId)) changed = true
  }
  if (changed && typeof syncPersistedWorkers === 'function') {
    syncPersistedWorkers(sessionId)
  }
}
