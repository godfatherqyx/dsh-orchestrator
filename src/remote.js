/**
 * Typert remote-method core, extracted from index.js so it can be unit-tested
 * without resolving host packages (@deepseek-ai/cordis, dsh-tools, typert).
 *
 * OrchestratorService keeps the 8 public methods with their simple signatures
 * (required by the typert gateway) and delegates here. All dependencies are
 * injected explicitly; no `ctx` or host service is imported.
 */
import { classifyRoute, fetchModelCatalog, suggestDefaultPair } from './catalog.js'
import { attachCatalogPricing, calculateOrchestratorSavings, calculateStepsCost } from './pricing.js'
import { analyzeCacheTelemetry, computeSteadyStateHitRate, summarizeSteps } from './telemetry.js'
import { normalizeRoute } from './storage.js'

export function createOrchestratorRemote({
  store,
  telemetry,
  controller,
  llm,
  getAgents = () => [],
  getAgent = () => undefined,
  syncAgentModelForPhase = () => false,
  canAccessSession = () => true,
} = {}) {
  let catalogCache = null

  function snapshotGlobal() {
    const prev = structuredClone(store.data.global)
    return () => { store.data.global = prev }
  }

  function snapshotSession(sessionId) {
    const existed = Object.prototype.hasOwnProperty.call(store.data.sessions, sessionId)
    const prev = existed ? structuredClone(store.data.sessions[sessionId]) : undefined
    return () => {
      if (existed) store.data.sessions[sessionId] = prev
      else delete store.data.sessions[sessionId]
    }
  }

  function snapshotPricing() {
    const overrides = Object.create(null)
    if (store.data.pricingOverrides && typeof store.data.pricingOverrides === 'object') {
      for (const [k, v] of Object.entries(store.data.pricingOverrides)) overrides[k] = structuredClone(v)
    }
    return () => { store.data.pricingOverrides = overrides }
  }

  async function flushOrRollback(restore, errPrefix) {
    try {
      await store.flush()
      return null
    } catch (err) {
      restore()
      return { ok: false, error: `${errPrefix}: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  function buildImpactAndSessions() {
    const overrides = store.getPricingOverrides()
    const telMap = new Map(telemetry.listSessionSummaries().map((t) => [t.sessionId, t.summary]))
    const rawSessions = controller.listSessionsSummary().filter((s) => canAccessSession(s.sessionId))
    const rawSessionIds = new Set(rawSessions.map((s) => s.sessionId))

    // Group child worker telemetry under their parent session when the parent exists.
    const childrenByParent = new Map()
    const hiddenChildIds = new Set()
    for (const [cid, rec] of Object.entries(telemetry.data.sessions || {})) {
      const pid = rec?.parentSessionId
      if (!pid || !canAccessSession(cid) || !rawSessionIds.has(pid)) continue
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, [])
      childrenByParent.get(pid).push(cid)
      hiddenChildIds.add(cid)
    }

    const orchestratedSteps = []
    let orchestratedCount = 0
    let totalActualUsd = 0
    let totalActualPlannerUsd = 0
    let totalActualExecutorUsd = 0
    let totalActualReviewerUsd = 0
    let totalPlannerOnlyUsd = 0
    let totalSavedUsd = 0
    let totalSwitchTaxUsd = 0
    let pricedSessionCount = 0
    let aggOverallBilled = 0
    let aggOverallRead = 0
    let aggSameModelBilled = 0
    let aggSameModelRead = 0
    let aggExecSameBilled = 0
    let aggExecSameRead = 0
    let aggSwitchCount = 0
    let aggSwitchBilled = 0
    let aggSwitchRead = 0
    let aggSwitchUncached = 0
    let totalCompletedTurns = 0
    let totalFirstPassTurns = 0
    let totalAutoFailovers = 0
    let totalSingleUsd = 0
    let totalSingleSteps = 0
    const unpricedModelSet = new Set()

    const sessions = rawSessions.filter((s) => !hiddenChildIds.has(s.sessionId)).map((s) => {
      const childIds = childrenByParent.get(s.sessionId) || []
      const baseSteps = telemetry.data.sessions?.[s.sessionId]?.steps || []
      const childStepsList = childIds.flatMap((cid) => telemetry.data.sessions?.[cid]?.steps || [])
      const steps = childStepsList.length > 0
        ? [...baseSteps, ...childStepsList].sort((a, b) => (a.ts || 0) - (b.ts || 0))
        : baseSteps
      const tel = childStepsList.length > 0 ? summarizeSteps(steps) : (telMap.get(s.sessionId) || null)
      const orchSteps = steps.filter((st) => st?.role !== 'single')
      const singleSteps = steps.filter((st) => st?.role === 'single')
      const isOrchestrated = Boolean(s.enabled || s.totalHandoffs > 0 || orchSteps.length > 0)
      const savings = orchSteps.length > 0 && s.planner ? calculateOrchestratorSavings(steps, s.planner, overrides) : null
      const cacheMetrics = orchSteps.length > 0 ? analyzeCacheTelemetry(orchSteps) : null

      if (singleSteps.length > 0) {
        totalSingleSteps += singleSteps.length
        totalSingleUsd += calculateStepsCost(singleSteps, overrides).totalUsd
      }

      if (isOrchestrated && (orchSteps.length > 0 || (s.completedTurns || 0) > 0)) {
        totalCompletedTurns += s.completedTurns || 0
        totalFirstPassTurns += s.firstPassTurns || 0
        totalAutoFailovers += s.autoFailoverCount || 0
      }

      if (isOrchestrated && orchSteps.length > 0) {
        orchestratedCount += 1
        orchestratedSteps.push(...orchSteps)
        if (cacheMetrics?.raw) {
          aggOverallBilled += cacheMetrics.raw.overallBilled
          aggOverallRead += cacheMetrics.raw.overallRead
          aggSameModelBilled += cacheMetrics.raw.sameModelBilled
          aggSameModelRead += cacheMetrics.raw.sameModelRead
          aggExecSameBilled += cacheMetrics.raw.executorSameModelBilled
          aggExecSameRead += cacheMetrics.raw.executorSameModelRead
          aggSwitchCount += cacheMetrics.raw.switchCount
          aggSwitchBilled += cacheMetrics.raw.switchBilled
          aggSwitchRead += cacheMetrics.raw.switchRead
          aggSwitchUncached += cacheMetrics.raw.switchUncachedTokens
        }
        if (savings) {
          totalActualUsd += savings.actualUsd
          totalActualPlannerUsd += savings.byRole?.planner || 0
          totalActualExecutorUsd += savings.byRole?.executor || 0
          totalActualReviewerUsd += savings.byRole?.reviewer || 0
          totalSwitchTaxUsd += savings.switchTaxUsd || 0
          for (const key of savings.unpricedModels || []) unpricedModelSet.add(key)
          if (typeof savings.plannerOnlyUsd === 'number') {
            totalPlannerOnlyUsd += savings.plannerOnlyUsd
            totalSavedUsd += savings.savedUsd || 0
            pricedSessionCount += 1
          }
        }
      }

      return {
        ...s,
        childCount: childIds.length,
        childSteps: childStepsList.length,
        telemetry: tel
          ? {
              ...tel,
              executorSteadyHitRate: cacheMetrics?.executorSteadyHitRate ?? null,
              cacheMetrics: cacheMetrics
                ? {
                    overallHitRate: cacheMetrics.overallHitRate,
                    sameModelSteadyHitRate: cacheMetrics.sameModelSteadyHitRate,
                    executorSteadyHitRate: cacheMetrics.executorSteadyHitRate,
                    switchCount: cacheMetrics.switchCount,
                    switchHitRate: cacheMetrics.switchHitRate,
                    switchUncachedTokens: cacheMetrics.switchUncachedTokens,
                  }
                : null,
            }
          : null,
        savings,
      }
    })

    const impactSummary = summarizeSteps(orchestratedSteps)
    const impactCost = calculateStepsCost(orchestratedSteps, overrides)
    const firstPassRate = totalCompletedTurns > 0 ? totalFirstPassTurns / totalCompletedTurns : null
    const reworkTurns = Math.max(0, totalCompletedTurns - totalFirstPassTurns)
    const orchStepCount = (impactSummary.byRole?.planner?.stepCount || 0)
      + (impactSummary.byRole?.executor?.stepCount || 0)
      + (impactSummary.byRole?.reviewer?.stepCount || 0)
    const impact = {
      sessionCount: orchestratedCount,
      pricedSessionCount,
      summary: impactSummary,
      overallHitRate: aggOverallBilled > 0 ? aggOverallRead / aggOverallBilled : null,
      sameModelSteadyHitRate: aggSameModelBilled > 0 ? aggSameModelRead / aggSameModelBilled : null,
      executorSteadyHitRate: aggExecSameBilled > 0 ? aggExecSameRead / aggExecSameBilled : null,
      switchCount: aggSwitchCount,
      switchHitRate: aggSwitchBilled > 0 ? aggSwitchRead / aggSwitchBilled : null,
      switchUncachedTokens: aggSwitchUncached,
      switchTaxUsd: pricedSessionCount > 0 ? totalSwitchTaxUsd : null,
      completedTurns: totalCompletedTurns,
      firstPassTurns: totalFirstPassTurns,
      reworkTurns,
      firstPassRate,
      autoFailoverCount: totalAutoFailovers,
      lowFirstPassWarning: totalCompletedTurns >= 3 && firstPassRate !== null && firstPassRate < 0.70,
      stepOffloadRate: orchStepCount > 0 ? impactSummary.byRole.executor.stepCount / orchStepCount : null,
      avgPlannerStepMs: impactSummary.byRole?.planner?.avgDurationMs || 0,
      avgExecutorStepMs: impactSummary.byRole?.executor?.avgDurationMs || 0,
      singleSteps: totalSingleSteps,
      singleUsd: totalSingleUsd,
      actualUsd: totalActualUsd,
      actualByRole: { planner: totalActualPlannerUsd, executor: totalActualExecutorUsd, reviewer: totalActualReviewerUsd },
      actualByRoleModel: impactCost.byRoleModel,
      plannerOnlyUsd: pricedSessionCount > 0 ? totalPlannerOnlyUsd : null,
      savedUsd: pricedSessionCount > 0 ? totalSavedUsd : null,
      savedPct: totalPlannerOnlyUsd > 0 ? totalSavedUsd / totalPlannerOnlyUsd : null,
      unpricedModels: [...unpricedModelSet].sort(),
    }
    return { sessions, impact }
  }

  async function getCatalog(force) {
    let raw
    if (!force && catalogCache && (Date.now() - catalogCache.ts) < 15000) {
      raw = catalogCache.raw
    } else {
      raw = await fetchModelCatalog(llm)
      catalogCache = { ts: Date.now(), raw }
    }
    const enriched = attachCatalogPricing(raw, store.getPricingOverrides())
    const suggestedPair = suggestDefaultPair(enriched)
    const g = store.getGlobal()
    const statusFor = (r) => (!r ? 'unconfigured' : classifyRoute(llm, r, raw).status)
    return {
      ...enriched,
      suggestedPair,
      routeStatus: {
        planner: statusFor(g.planner),
        executor: statusFor(g.executor),
        fallbackExecutor: statusFor(g.fallbackExecutor),
        reviewer: statusFor(g.reviewer),
      },
      catalogAvailable: Array.isArray(raw?.providers) && raw.providers.length > 0,
    }
  }

  async function getState(sessionId) {
    if (typeof sessionId === 'string' && sessionId.trim()) {
      if (!canAccessSession(sessionId)) {
        throw new Error('Forbidden: caller does not have access to this session.')
      }
      return controller.getSnapshot(sessionId)
    }
    const snap = controller.getSnapshot(undefined)
    const { sessions, impact } = buildImpactAndSessions()
    return {
      ...snap,
      hostCapabilities: typeof controller.getHostCapabilities === 'function' ? controller.getHostCapabilities() : null,
      sessions,
      impact,
    }
  }

  function routeKey(r) {
    return `${r?.provider || ''}/${r?.model || ''}@${r?.reasoningEffort || ''}`
  }

  function modelKey(r) {
    return `${r?.provider || ''}/${r?.model || ''}`
  }

  async function validateRoutePatch(patch, current) {
    if (!patch || typeof patch !== 'object') return { ok: true }
    const routeFields = ['planner', 'executor', 'fallbackExecutor', 'reviewer']
    const needsCatalog = routeFields.some((role) => patch[role])
    let catalog = null
    if (needsCatalog) catalog = (await getCatalog(false)) // fresh/TTL catalog for writes
    const normalized = {}
    for (const role of routeFields) {
      if (!patch[role]) continue
      const r = normalizeRoute(patch[role])
      if (!r) return { ok: false, error: `Invalid ${role} route.` }
      if (current && routeKey(current[role]) === routeKey(r)) continue // unchanged stored custom route
      const sameStoredModel = Boolean(current && current[role] && modelKey(current[role]) === modelKey(r))
      const av = classifyRoute(llm, r, catalog?.providers ? catalog : null)
      if (!av.ok) return { ok: false, error: av.error }
      let finalRoute = r
      if (av.status === 'known' && av.modelEntry?.id) finalRoute = { ...r, model: av.modelEntry.id }
      if ((av.status === 'custom' || av.status === 'unverified')
          && !sameStoredModel
          && patch[`confirm${role[0].toUpperCase()}${role.slice(1)}Custom`] !== true) {
        return {
          ok: false,
          status: 'custom-requires-confirmation',
          error: `${role} model ${r.provider}/${r.model} is ${av.status}. Set confirm${role[0].toUpperCase()}${role.slice(1)}Custom=true to use it explicitly.`,
        }
      }
      normalized[role] = finalRoute
    }
    return { ok: true, normalized }
  }

  async function updateGlobal(patch) {
    const checked = await validateRoutePatch(patch, store.getGlobal())
    if (!checked.ok) return { ok: false, error: checked.error }
    const effectivePatch = checked.normalized ? patch && typeof patch === 'object' ? { ...patch, ...checked.normalized } : patch : patch
    const restore = snapshotGlobal()
    const next = store.updateGlobal(effectivePatch)
    const rollbackErr = await flushOrRollback(restore, 'Failed to persist global settings')
    if (rollbackErr) return rollbackErr
    for (const agent of getAgents()) {
      if (agent.status === 'idle') syncAgentModelForPhase(agent)
    }
    return { ok: true, global: next }
  }

  async function updateSession(sessionId, patch) {
    if (!sessionId || typeof sessionId !== 'string') return { ok: false, error: 'sessionId is required.' }
    if (!canAccessSession(sessionId)) return { ok: false, error: 'Forbidden: caller does not have access to this session.' }
    const current = store.getEffective(sessionId)
    const checked = await validateRoutePatch(patch, current)
    if (!checked.ok) return { ok: false, error: checked.error }
    const effectivePatch = checked.normalized ? patch && typeof patch === 'object' ? { ...patch, ...checked.normalized } : patch : patch
    const restore = snapshotSession(sessionId)
    if (effectivePatch?.enabled === true) {
      const state = store.ensureSession(sessionId)
      state.entered = true
      state.phase = 'planning'
      state.directOnce = false
      state.executorStepsSinceReview = 0
    } else if (effectivePatch?.enabled === false) {
      const state = store.getSession(sessionId)
      if (state) {
        state.phase = 'planning'
        state.directOnce = false
        state.executorStepsSinceReview = 0
      }
    }
    store.updateSession(sessionId, effectivePatch)
    if (effectivePatch && 'executor' in effectivePatch && typeof controller.onExecutorRouteUpdated === 'function') {
      controller.onExecutorRouteUpdated(sessionId)
    }
    if (effectivePatch && 'directExecutor' in effectivePatch) {
      if (typeof controller.setDirectMode !== 'function') {
        restore()
        return { ok: false, error: 'Direct mode is not supported by controller.' }
      }
      const dm = controller.setDirectMode(sessionId, effectivePatch.directExecutor, getAgent(sessionId))
      if (!dm?.ok) {
        restore()
        return { ok: false, error: dm?.error || 'Failed to update Direct Executor mode.' }
      }
    }
    const rollbackErr = await flushOrRollback(restore, 'Failed to persist session settings')
    if (rollbackErr) return rollbackErr
    if (effectivePatch?.enabled === false && typeof controller.clearRuntime === 'function') {
      controller.clearRuntime(sessionId)
    }
    const agent = getAgent(sessionId)
    if (agent && (agent.status === 'idle' || effectivePatch?.enabled === true || effectivePatch?.planner || effectivePatch?.executor || 'fallbackExecutor' in (effectivePatch || {}) || 'reviewer' in (effectivePatch || {}) || 'directExecutor' in (effectivePatch || {}))) {
      syncAgentModelForPhase(agent)
    }
    return { ok: true, ...controller.getSnapshot(sessionId) }
  }

  async function resetSession(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return { ok: false, error: 'sessionId is required.' }
    if (!canAccessSession(sessionId)) return { ok: false, error: 'Forbidden: caller does not have access to this session.' }
    const restore = snapshotSession(sessionId)
    store.resetSessionOverrides(sessionId)
    const rollbackErr = await flushOrRollback(restore, 'Failed to persist session reset')
    if (rollbackErr) return rollbackErr
    const agent = getAgent(sessionId)
    if (agent && agent.status === 'idle') syncAgentModelForPhase(agent)
    return { ok: true, ...controller.getSnapshot(sessionId) }
  }

  async function forceHandback(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return { ok: false, error: 'sessionId is required.' }
    if (!canAccessSession(sessionId)) return { ok: false, error: 'Forbidden: caller does not have access to this session.' }
    const restore = snapshotSession(sessionId)
    const snap = controller.forceHandback(sessionId, getAgent(sessionId))
    const rollbackErr = await flushOrRollback(restore, 'Failed to persist handback')
    if (rollbackErr) return rollbackErr
    return { ok: true, ...snap }
  }

  async function getTelemetry(sessionId) {
    if (typeof sessionId === 'string' && sessionId.trim()) {
      if (!canAccessSession(sessionId)) {
        throw new Error('Forbidden: caller does not have access to this session.')
      }
      const sessionTel = telemetry.getSessionTelemetry(sessionId)
      const overrides = store.getPricingOverrides()
      const childIds = typeof telemetry.getChildSessionIds === 'function'
        ? telemetry.getChildSessionIds(sessionId).filter((cid) => canAccessSession(cid))
        : []
      const childSessions = []
      if (childIds.length > 0) {
        const mergedSteps = sessionTel.steps.slice()
        for (const cid of childIds) {
          const cTel = telemetry.getSessionTelemetry(cid)
          if (cTel.steps.length > 0) {
            mergedSteps.push(...cTel.steps)
            const cCost = calculateStepsCost(cTel.steps, overrides)
            childSessions.push({
              sessionId: cid,
              workerKind: telemetry.data.sessions?.[cid]?.workerKind || 'subagent',
              stepCount: cTel.summary.stepCount,
              total: cTel.summary.total,
              cacheHitRate: cTel.summary.cacheHitRate,
              costUsd: cCost.totalUsd,
            })
          }
        }
        mergedSteps.sort((a, b) => (a.ts || 0) - (b.ts || 0))
        sessionTel.steps = mergedSteps
        sessionTel.summary = summarizeSteps(mergedSteps)
      }
      if (sessionTel && sessionTel.steps.length > 0) {
        const eff = store.getEffective(sessionId)
        sessionTel.summary.executorSteadyHitRate = computeSteadyStateHitRate(sessionTel.steps, 'executor')
        sessionTel.cost = calculateStepsCost(sessionTel.steps, overrides)
        sessionTel.savings = eff?.planner
          ? calculateOrchestratorSavings(sessionTel.steps, eff.planner, overrides)
          : null
      }
      return { session: { ...sessionTel, childSessions } }
    }
    return {
      session: null,
      sessions: telemetry.listSessionSummaries().filter((t) => canAccessSession(t.sessionId)),
    }
  }

  async function updatePricingOverride(modelKey, pricing) {
    if (!modelKey || typeof modelKey !== 'string') return { ok: false, error: 'modelKey is required.' }
    const restore = snapshotPricing()
    const overrides = store.setPricingOverride(modelKey, pricing)
    const rollbackErr = await flushOrRollback(restore, 'Failed to persist pricing override')
    if (rollbackErr) return rollbackErr
    return { ok: true, pricingOverrides: overrides, catalog: await getCatalog(false) }
  }

  async function stopWorker(sessionId, workerId) {
    if (!sessionId || typeof sessionId !== 'string') return { ok: false, error: 'sessionId is required.' }
    if (!workerId || typeof workerId !== 'string') return { ok: false, error: 'workerId is required.' }
    if (!canAccessSession(sessionId)) return { ok: false, error: 'Forbidden: caller does not have access to this session.' }
    if (typeof controller.stopWorker !== 'function') return { ok: false, error: 'Isolated workers are not supported.' }
    const res = await controller.stopWorker(sessionId, workerId)
    if (!res?.ok) return res || { ok: false, error: 'Failed to stop worker.' }
    try {
      await store.flush()
    } catch (err) {
      return { ok: false, error: `Failed to persist worker stop: ${err instanceof Error ? err.message : String(err)}` }
    }
    return res
  }

  return {
    buildImpactAndSessions,
    getCatalog,
    getState,
    updateGlobal,
    updateSession,
    resetSession,
    forceHandback,
    getTelemetry,
    updatePricingOverride,
    stopWorker,
  }
}
