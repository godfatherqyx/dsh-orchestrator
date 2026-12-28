import { formatRoute, toModelSelection, validateRouteAvailable } from './catalog.js'
import { buildReviewNotice } from './protocol.js'
import { commitPhaseTransition } from './session-transitions.js'

/**
 * Execute queued host compaction while the agent is idle (still on the cheap
 * Executor model when possible), then switch to Planner or trigger Final Review.
 */
export async function runIdleCompaction({
  agent,
  status,
  runtime,
  store,
  llm,
  logger,
  compactTimeoutMs,
  getCompaction,
  isSubagentSession,
  inactiveAgent,
  isReady,
  trySelectModel,
  finalizeTurn,
  syncSessionPhaseTools,
  checkControlledDispatchAllowed = null,
} = {}) {
  if (status !== 'idle' || !agent?.id || inactiveAgent(agent)) return
  if (isSubagentSession(agent)) return
  const sessionId = agent.id
  const rt = runtime.get(sessionId)
  if (!rt?.pendingIdleCompact || rt.compactingNow || rt.guardStop) return

  const job = rt.pendingIdleCompact
  rt.pendingIdleCompact = null

  const preEffective = store.getEffective(sessionId)
  const preState = store.getSession(sessionId)
  if (
    !isReady(preEffective) || !preState
    || rt.guardStop || runtime.get(sessionId) !== rt || inactiveAgent(agent)
    || (rt.userTurnSeq || 0) !== job.turnSeq
    || (rt.configGen || 0) !== job.configGen
    || preState.phase !== job.expectedPhase
  ) {
    return
  }

  rt.compactingNow = true

  const compaction = typeof getCompaction === 'function' ? getCompaction() : null
  let compactResult = null
  if (compaction && typeof compaction.compactNow === 'function') {
    if (job.selectExecutorFirst && job.executorRoute && validateRouteAvailable(llm, job.executorRoute).ok) {
      trySelectModel(agent, job.executorRoute)
    }
    const ac = new AbortController()
    let timer
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ac.abort()
        reject(new Error(`Idle compaction timed out after ${compactTimeoutMs}ms`))
      }, compactTimeoutMs)
    })
    try {
      compactResult = await Promise.race([
        Promise.resolve(compaction.compactNow(agent, ac.signal)),
        timeoutPromise,
      ])
    } catch (err) {
      logger?.warn?.('[dsh-orchestrator] Idle pre-return compaction failed: %s', err instanceof Error ? err.message : String(err))
    } finally {
      clearTimeout(timer)
      rt.compactingNow = false
    }
  } else {
    rt.compactingNow = false
  }

  const effective = store.getEffective(sessionId)
  if (!isReady(effective)) return
  const state = store.getSession(sessionId)
  if (!state) return

  // Guard against stale compaction finishing after a new user turn or mode/phase change.
  if (
    rt.guardStop || runtime.get(sessionId) !== rt || inactiveAgent(agent)
    || (rt.userTurnSeq || 0) !== job.turnSeq
    || (rt.configGen || 0) !== job.configGen
    || state.phase !== job.expectedPhase
  ) {
    return
  }

  if (compactResult) {
    const savedK = compactResult.shadowedTokenCount
      ? Math.round(compactResult.shadowedTokenCount / 1000)
      : Math.round((job.tokens || 0) / 1000)
    const histType = job.reason === 'cliff_compact'
      ? 'cliff_compact'
      : (job.reason === 'pre_switch' ? 'pre_switch_compact' : (job.reason === 'manual' ? 'manual_compact' : 'pre_return_compact'))
    const summary = job.reason === 'cliff_compact'
      ? `Auto-slimmed ~${savedK}K before ${Math.round((job.cliffTokens || 0) / 1000)}K price cliff`
      : `Compacted ~${savedK}K via host compaction before ${formatRoute(job.targetRoute || effective.planner)}`
    store.pushHistory(sessionId, {
      type: histType,
      fromModel: formatRoute(job.executorRoute),
      toModel: formatRoute(job.executorRoute),
      summary,
    })
    rt.lastBilledInput = 0
  }

  if (job.enterFinalReview) {
    if (typeof checkControlledDispatchAllowed === 'function' && !checkControlledDispatchAllowed(sessionId).ok) {
      rt.pendingReview = {
        kind: 'final_review',
        blockedByLock: true,
        planSummary: job.planSummary || state.activePlanSummary || 'Final review',
        ts: Date.now(),
      }
      store.scheduleSave()
      return
    }
    const reviewerRoute = effective.reviewer || null
    const reviewerSel = reviewerRoute ? toModelSelection(reviewerRoute) : null
    let useDedicatedReviewer = Boolean(job.useDedicatedReviewer && reviewerRoute && reviewerSel && validateRouteAvailable(llm, reviewerRoute).ok)
    let targetRoute = useDedicatedReviewer ? reviewerRoute : effective.planner
    let selRes = trySelectModel(agent, targetRoute)
    if (!selRes.ok && useDedicatedReviewer) {
      logger?.warn?.('[dsh-orchestrator] Dedicated reviewer switch failed (%s), falling back to Planner', selRes.error || 'unknown')
      useDedicatedReviewer = false
      targetRoute = effective.planner
      selRes = trySelectModel(agent, targetRoute)
    }
    if (!selRes.ok) {
      finalizeTurn(state, rt, null, {
        sessionId,
        agent,
        nextPhase: 'planning',
        resetExecutorSteps: true,
        scheduleSave: true,
      })
      return
    }
    commitPhaseTransition(state, useDedicatedReviewer ? 'reviewing' : 'planning', {
      resetExecutorSteps: true,
      touch: true,
      sessionId,
      agent,
      syncTools: syncSessionPhaseTools,
    })
    rt.reviewRoundsInTurn = (rt.reviewRoundsInTurn || 0) + 1
    rt.activeReviewKind = 'final_review'
    rt.compactedBeforeReturn = false
    rt.compactedBeforeFinalReview = false
    store.pushHistory(sessionId, {
      type: 'final_review',
      fromModel: formatRoute(job.executorRoute),
      toModel: formatRoute(targetRoute),
      summary: job.planSummary || state.activePlanSummary || 'Final review',
    })
    store.scheduleSave()
    const notice = buildReviewNotice('final_review', {
      executor: formatRoute(job.executorRoute),
      reviewer: useDedicatedReviewer ? formatRoute(reviewerRoute) : undefined,
      dedicatedReviewer: useDedicatedReviewer,
      compacted: Boolean(compactResult),
      planSummary: job.planSummary || state.activePlanSummary,
      verification: job.verification || rt.verifyEvidence,
    })
    if (typeof agent.followup === 'function') {
      agent.followup(notice)
    } else {
      agent.steer(notice)
    }
    return
  }

  if (job.targetRoute) {
    trySelectModel(agent, job.targetRoute)
  } else if (state.phase === 'planning') {
    trySelectModel(agent, effective.planner)
  }
  store.scheduleSave()
}
