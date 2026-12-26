/**
 * Typert remote-method core, extracted from index.js so it can be unit-tested
 * without resolving host packages (@deepseek-ai/cordis, dsh-tools, typert).
 *
 * OrchestratorService keeps the 12 public methods with their simple signatures
 * (required by the typert gateway) and delegates here. All dependencies are
 * injected explicitly; no `ctx` or host service is imported.
 */
import { classifyRoute, fetchModelCatalog, suggestDefaultPair } from './catalog.js'
import { applySessionModePhase } from './session-transitions.js'
import {
  attachCatalogPricing,
  calculateOrchestratorSavings,
  calculateStepsCost,
  detectBillingMode,
  estimateSwitchColdCost,
  evaluatePairEconomics,
  extractRuntimeCostsByKey,
} from './pricing.js'
import { computePairTrackRecords, evaluateSessionBudget } from './policy.js'
import { exportTelemetryReport } from './export.js'
import { aggregateCacheTelemetry, aggregateSessionTelemetry, summarizeSteps } from './telemetry.js'
import { isValidSessionId, normalizeRoute } from './storage.js'

export function createOrchestratorRemote({
  store,
  telemetry,
  observations = null,
  contracts = null,
  quotaStore = null,
  controller,
  llm,
  getAgents = () => [],
  getAgent = () => undefined,
  syncAgentModelForPhase = () => false,
  canAccessSession = () => true,
  isOwnerCaller = () => false,
  recoverHostQuota = null,
  onCatalogUpdated = null,
} = {}, shared = { mutationQueues: new Map() }) {
  const { mutationQueues } = shared

  async function ensureCatalogRaw(force = false) {
    const now = Date.now()
    if (!force && shared.catalogCache && (now - shared.catalogCache.ts) < 15000) {
      return shared.catalogCache.raw
    }
    if (!force && shared.catalogInflight) {
      return shared.catalogInflight
    }
    const seq = (shared.catalogSeq || 0) + 1
    shared.catalogSeq = seq
    const p = (async () => {
      const raw = await fetchModelCatalog(llm)
      if (seq >= (shared.catalogCommittedSeq || 0)) {
        shared.catalogCommittedSeq = seq
        shared.catalogCache = { ts: Date.now(), raw }
        if (typeof onCatalogUpdated === 'function') {
          try { onCatalogUpdated(extractRuntimeCostsByKey(raw)) } catch { /* ignore */ }
        }
      }
      return shared.catalogCache?.raw ?? raw
    })()
    if (!force) shared.catalogInflight = p
    try {
      return await p
    } finally {
      if (shared.catalogInflight === p) shared.catalogInflight = null
    }
  }

  async function ensureRuntimeCostsByKey() {
    if (shared.catalogCache?.raw) return extractRuntimeCostsByKey(shared.catalogCache.raw)
    if (llm && typeof llm.listProviders === 'function') {
      try {
        const raw = await ensureCatalogRaw(false)
        return raw ? extractRuntimeCostsByKey(raw) : {}
      } catch {
        return {}
      }
    }
    return {}
  }

  function computeSessionPairEconomics(sessionId, snap, overrides, runtimeCosts) {
    if (!snap?.effective?.planner || !snap?.effective?.executor) return null
    const agg = aggregateSessionTelemetry(telemetry, sessionId, {
      canAccessSession: sessionAllowed,
      overrides,
      runtimeCostsByKey: runtimeCosts,
    })
    const sessionTelSteps = agg.steps.filter((st) => st?.role !== 'single')
    const sessionHit = agg.cacheMetrics?.sameModelSteadyHitRate ?? null
    const sessionFirstPass = (snap.session?.completedTurns || 0) > 0
      ? (snap.session.firstPassTurns || 0) / snap.session.completedTurns
      : null
    const sessionAvgOut = sessionTelSteps.length > 0
      ? Math.max(100, Math.round(sessionTelSteps.reduce((a, st) => a + (st.output || 0), 0) / sessionTelSteps.length))
      : undefined
    return evaluatePairEconomics(
      snap.effective.planner,
      snap.effective.executor,
      overrides,
      runtimeCosts,
      snap.session?.lastBilledInput || 100000,
      {
        empirical: Boolean(sessionTelSteps.length > 0 || (snap.session?.lastBilledInput || 0) > 0),
        ...(sessionHit !== null ? { steadyHitRate: sessionHit } : {}),
        ...(sessionAvgOut ? { avgOutputTokens: sessionAvgOut } : {}),
        ...(sessionFirstPass !== null ? { firstPassRate: sessionFirstPass } : {}),
        billingMode: snap.effective?.billingMode || 'auto',
      },
    )
  }

  function enqueueMutation(key, fn) {
    const prev = mutationQueues.get(key) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    mutationQueues.set(key, next)
    next.finally(() => {
      if (mutationQueues.get(key) === next) mutationQueues.delete(key)
    }).catch(() => {})
    return next
  }

  function currentRuntimeCostsByKey() {
    return shared.catalogCache?.raw ? extractRuntimeCostsByKey(shared.catalogCache.raw) : {}
  }

  function buildStorageHealth() {
    const sh = typeof store.getHealth === 'function' ? store.getHealth() : {}
    const th = typeof telemetry?.getHealth === 'function' ? telemetry.getHealth() : {}
    const oh = typeof observations?.getHealth === 'function' ? observations.getHealth() : {}
    const ch = typeof contracts?.getHealth === 'function' ? contracts.getHealth() : {}
    const qh = typeof quotaStore?.getHealth === 'function' ? quotaStore.getHealth() : {}
    const stateCorruptDetected = Boolean(sh.corruptBackupPath)
    const telemetryCorruptDetected = Boolean(th.corruptBackupPath)
    const quotaCorruptDetected = Boolean(qh.corrupt || qh.corruptBackupPath)
    const quotaWriteFaultDetected = Boolean(qh.writeFault)
    const contractCorruptCount = ch.corruptSessionCount || 0
    const contractNewerVersionCount = ch.newerVersionSessionCount || 0
    const newerVersionDetected = Boolean(sh.newerVersionDetected || th.newerVersionDetected || contractNewerVersionCount > 0)
    const writeFailures = (sh.writeFailures || 0)
      + (th.writeFailures || 0)
      + (th.walWriteFailures || 0)
      + (oh.droppedCount || 0)
      + (ch.writeFailures || 0)
      + (qh.writeFailures || 0)
    const lastWriteError = sh.lastWriteError || th.lastWriteError || oh.lastError || ch.lastWriteError || qh.lastWriteError || null
    const summary = {
      healthy: !stateCorruptDetected && !telemetryCorruptDetected && !quotaCorruptDetected && !quotaWriteFaultDetected && contractCorruptCount === 0 && !newerVersionDetected && writeFailures === 0,
      stateCorruptDetected,
      telemetryCorruptDetected,
      quotaCorruptDetected,
      quotaWriteFaultDetected,
      contractCorruptCount,
      contractNewerVersionCount,
      newerVersionDetected,
      writeFailures,
      hasWriteError: Boolean(lastWriteError),
    }
    const ownerView = typeof isOwnerCaller === 'function' && isOwnerCaller() === true
    if (!ownerView) return summary
    return {
      ...summary,
      stateCorruptBackup: sh.corruptBackupPath || null,
      telemetryCorruptBackup: th.corruptBackupPath || null,
      quotaCorruptBackup: qh.corruptBackupPath || null,
      lastWriteError,
      stores: {
        state: sh,
        telemetry: th,
        observations: oh,
        contracts: ch,
        ...(quotaStore ? { quota: qh } : {}),
      },
    }
  }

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
    const runtimeCosts = currentRuntimeCostsByKey()
    const rawSessions = controller.listSessionsSummary().filter((s) => sessionAllowed(s.sessionId))
    const rawSessionIds = new Set(rawSessions.map((s) => s.sessionId))

    const hiddenChildIds = new Set()
    for (const [cid, rec] of Object.entries(telemetry.data.sessions || {})) {
      const pid = rec?.parentSessionId
      if (!pid || !sessionAllowed(cid) || !rawSessionIds.has(pid)) continue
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
    let anyPrunedOrIncomplete = false
    let totalSwitchTaxUsd = 0
    let totalOrchestrationTaxUsd = 0
    let totalReworkUsd = 0
    let totalPricedSteps = 0
    let totalOrchStepsForPricing = 0
    let pricedSessionCount = 0
    let pricedActualUsd = 0
    let pricedCompletedTurns = 0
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
    const approximateModelSet = new Set()

    const sessions = rawSessions.filter((s) => !hiddenChildIds.has(s.sessionId)).map((s) => {
      const agg = aggregateSessionTelemetry(telemetry, s.sessionId, {
        canAccessSession: sessionAllowed,
        overrides,
        runtimeCostsByKey: runtimeCosts,
      })
      const cum = typeof telemetry?.getCumulativeUsageEntries === 'function'
        ? telemetry.getCumulativeUsageEntries(s.sessionId, { canAccessSession: sessionAllowed })
        : null
      const cumIncomplete = Boolean(cum?.incomplete)
      const hasCumEntries = Boolean(cum && Array.isArray(cum.entries) && cum.entries.length > 0)
      const useCumulative = Boolean(cum && (cum.prunedStepCount > 0 || (hasCumEntries && cum.entries.length > agg.steps.length)))
      const steps = useCumulative ? cum.entries : agg.steps
      const tel = steps.length > 0
        ? (useCumulative ? summarizeSteps(steps) : agg.summary)
        : null
      const orchSteps = steps.filter((st) => st?.role !== 'single')
      const singleSteps = steps.filter((st) => st?.role === 'single')
      const isOrchestrated = Boolean(s.enabled || s.totalHandoffs > 0 || orchSteps.length > 0)
      const orchGroups = useCumulative
        ? (orchSteps.length > 0 ? [orchSteps] : [])
        : agg.sessionStepGroups
            .map((g) => g.filter((st) => st?.role !== 'single'))
            .filter((g) => g.length > 0)
      const rawSavings = orchSteps.length > 0 && s.planner
        ? calculateOrchestratorSavings(orchGroups, s.planner, overrides, runtimeCosts)
        : null
      // When steps were pruned into buckets, sequence-dependent counterfactual savings are withheld
      // if unpriced models exist OR exact turn/cache sequence is no longer available.
      const savings = rawSavings && useCumulative && (cum.prunedStepCount > 0 || cumIncomplete)
        ? { ...rawSavings, savedUsd: null, savedPct: null, hasPrunedHistory: true }
        : rawSavings
      const cacheMetrics = agg.cacheMetrics

      if (singleSteps.length > 0) {
        totalSingleSteps += singleSteps.reduce((acc, st) => acc + (st?.isAttempt ? 0 : (st?.isBucket ? (st.stepCount || 0) : 1)), 0)
        totalSingleUsd += calculateStepsCost(singleSteps, overrides, runtimeCosts).totalUsd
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
          if (savings.hasPrunedHistory || (useCumulative && (cum.prunedStepCount > 0 || cumIncomplete))) {
            anyPrunedOrIncomplete = true
          }
          totalActualUsd += savings.actualUsd
          totalActualPlannerUsd += savings.byRole?.planner || 0
          totalActualExecutorUsd += savings.byRole?.executor || 0
          totalActualReviewerUsd += savings.byRole?.reviewer || 0
          totalSwitchTaxUsd += savings.switchTaxUsd || 0
          totalOrchestrationTaxUsd += savings.orchestrationTaxUsd || 0
          totalReworkUsd += savings.orchestrationTaxBreakdown?.reworkUsd || 0
          for (const key of savings.unpricedModels || []) unpricedModelSet.add(key)
          for (const key of savings.approximateModels || []) approximateModelSet.add(key)
          totalPricedSteps += savings.pricedStepCount || 0
          totalOrchStepsForPricing += savings.totalStepCount || 0
          if (savings.fullyPriced !== false && !cumIncomplete) {
            pricedActualUsd += savings.actualUsd || 0
            pricedCompletedTurns += s.completedTurns || 0
          }
          if (savings.fullyPriced !== false && typeof savings.plannerOnlyUsd === 'number' && typeof savings.savedUsd === 'number') {
            totalPlannerOnlyUsd += savings.plannerOnlyUsd
            totalSavedUsd += savings.savedUsd
            pricedSessionCount += 1
          }
        }
      }

      const effForSession = store.getEffective(s.sessionId)
      const plannerModelPricing = effForSession?.planner
        ? attachCatalogPricing({ providers: [{ id: effForSession.planner.provider || '', models: [{ id: effForSession.planner.model, cost: runtimeCosts[`${effForSession.planner.provider || ''}/${effForSession.planner.model}`] || null }] }] }, overrides).providers?.[0]?.models?.[0]?.pricing || null
        : null
      const billingMode = detectBillingMode(
        effForSession?.planner?.provider || s.planner?.provider,
        effForSession?.planner?.model || s.planner?.model,
        plannerModelPricing,
        effForSession?.billingMode || 'auto',
      )
      const sessionExecSteps = tel?.byRole?.executor?.stepCount || 0
      const sessionPlannerSteps = tel?.byRole?.planner?.stepCount || 0
      // `completedTurns` excludes zero-handoff `self` turns and unverified (`paused`/`partial`/aborted) contract turns:
      // non-pure-`self` turns that actually enter contract execution require `deliver_done` (`verified`) to increment `completedTurns`;
      // turns on the legacy path (including fallback when `contractMode: "on"` does not activate) follow legacy finalized non-`self` counting without guaranteeing an external acceptance pass.
      // USD spend still accumulates when `completedTurns === 0`, while per-turn cost is `null`. Per-session RPC exposes `costPerPassedTurn`; `impact` exposes both `costPerCompletedTurn` and legacy alias `costPerPassedTurn`.
      const completedTurns = s.completedTurns || 0
      const costPerPassedTurn = (completedTurns > 0 && savings && savings.fullyPriced !== false) ? (savings.actualUsd / completedTurns) : null
      let cumulativeSpendUsd = (savings?.actualUsd || 0) + (singleSteps.length > 0 ? calculateStepsCost(singleSteps, overrides, runtimeCosts).totalUsd : 0)
      if (cum && !cumIncomplete && Array.isArray(cum.entries) && cum.entries.length > 0) {
        cumulativeSpendUsd = calculateStepsCost(cum.entries, overrides, runtimeCosts).totalUsd
      }
      const budgetStatus = evaluateSessionBudget({
        actualUsd: cumulativeSpendUsd,
        plannerSteps: sessionPlannerSteps,
        budgetUsd: effForSession?.sessionBudgetUsd || 0,
        budgetPlannerSteps: effForSession?.sessionBudgetPlannerSteps || 0,
        incomplete: cumIncomplete,
      })

      return {
        ...s,
        billingMode,
        quotaSavedSteps: sessionExecSteps,
        costPerPassedTurn,
        budgetStatus,
        childCount: agg.childSessions.length,
        childSteps: agg.childSessions.reduce((acc, c) => acc + (c.stepCount || 0), 0),
        telemetry: tel
          ? {
              ...tel,
              executorSteadyHitRate: cacheMetrics?.executorSteadyHitRate ?? null,
              cacheMetrics: tel.cacheMetrics || null,
            }
          : null,
        savings,
      }
    })

    const impactSummary = summarizeSteps(orchestratedSteps)
    const impactCost = calculateStepsCost(orchestratedSteps, overrides, runtimeCosts)
    const firstPassRate = totalCompletedTurns > 0 ? totalFirstPassTurns / totalCompletedTurns : null
    const reworkTurns = Math.max(0, totalCompletedTurns - totalFirstPassTurns)
    const orchStepCount = (impactSummary.byRole?.planner?.stepCount || 0)
      + (impactSummary.byRole?.executor?.stepCount || 0)
      + (impactSummary.byRole?.reviewer?.stepCount || 0)
    const pairTrackRecords = computePairTrackRecords(sessions)
    const globalCfg = store.getGlobal()
    const globalBillingMode = detectBillingMode(globalCfg?.planner?.provider, globalCfg?.planner?.model, null, globalCfg?.billingMode || 'auto')
    const costPerPassedTurn = pricedCompletedTurns > 0 ? (pricedActualUsd / pricedCompletedTurns) : null
    const quotaSavedSteps = impactSummary.byRole?.executor?.stepCount || 0
    const avgContextTokens = orchStepCount > 0
      ? Math.round((impactSummary.billedInput || 0) / orchStepCount)
      : (orchestratedSteps.length > 0
          ? Math.round(orchestratedSteps.reduce((acc, st) => acc + (st.billedInput || 0), 0) / orchestratedSteps.length)
          : 100000)
    const avgOutputTokens = orchStepCount > 0
      ? Math.max(100, Math.round((impactSummary.output || 0) / orchStepCount))
      : (orchestratedSteps.length > 0
          ? Math.max(100, Math.round(orchestratedSteps.reduce((acc, st) => acc + (st.output || 0), 0) / orchestratedSteps.length))
          : 600)
    const impact = {
      sessionCount: orchestratedCount,
      pricedSessionCount,
      billingMode: globalBillingMode,
      summary: impactSummary,
      overallHitRate: aggOverallBilled > 0 ? aggOverallRead / aggOverallBilled : null,
      sameModelSteadyHitRate: aggSameModelBilled > 0 ? aggSameModelRead / aggSameModelBilled : null,
      executorSteadyHitRate: aggExecSameBilled > 0 ? aggExecSameRead / aggExecSameBilled : null,
      switchCount: aggSwitchCount,
      switchHitRate: aggSwitchBilled > 0 ? aggSwitchRead / aggSwitchBilled : null,
      switchUncachedTokens: aggSwitchUncached,
      switchTaxUsd: pricedSessionCount > 0 ? totalSwitchTaxUsd : null,
      orchestrationTaxUsd: pricedSessionCount > 0 ? totalOrchestrationTaxUsd : null,
      orchestrationTaxBreakdown: pricedSessionCount > 0
        ? {
            total: totalOrchestrationTaxUsd,
            switchTaxUsd: totalSwitchTaxUsd,
            reviewerUsd: totalActualReviewerUsd,
            reworkUsd: totalReworkUsd,
          }
        : null,
      costPerPassedTurn,
      costPerCompletedTurn: costPerPassedTurn,
      quotaSavedSteps,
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
      plannerOnlyUsd: (pricedSessionCount > 0 && !anyPrunedOrIncomplete) ? totalPlannerOnlyUsd : null,
      savedUsd: (pricedSessionCount > 0 && !anyPrunedOrIncomplete && unpricedModelSet.size === 0) ? totalSavedUsd : null,
      savedPct: (pricedSessionCount > 0 && !anyPrunedOrIncomplete && unpricedModelSet.size === 0 && totalPlannerOnlyUsd > 0) ? totalSavedUsd / totalPlannerOnlyUsd : null,
      pricedStepCount: totalPricedSteps,
      totalStepCount: totalOrchStepsForPricing,
      hasUnpricedSteps: unpricedModelSet.size > 0,
      unpricedModels: [...unpricedModelSet].sort(),
      approximateModels: [...approximateModelSet].sort(),
      pairTrackRecords,
      empiricalDefaults: {
        contextTokens: avgContextTokens,
        steadyHitRate: aggSameModelBilled > 0 ? aggSameModelRead / aggSameModelBilled : null,
        avgOutputTokens,
        firstPassRate,
      },
    }
    return { sessions, impact }
  }

  async function getCatalog(force) {
    const raw = await ensureCatalogRaw(Boolean(force))
    const overrides = store.getPricingOverrides()
    const runtimeCosts = extractRuntimeCostsByKey(raw)
    const enriched = attachCatalogPricing(raw, overrides)
    const suggestedPair = suggestDefaultPair(enriched)
    const g = store.getGlobal()
    const statusFor = (r) => (!r ? 'unconfigured' : classifyRoute(llm, r, raw).status)
    const pairEconomics = (g.planner && g.executor)
      ? evaluatePairEconomics(g.planner, g.executor, overrides, runtimeCosts)
      : null
    return {
      ...enriched,
      suggestedPair,
      pairEconomics,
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
    if (sessionId != null && sessionId !== '') {
      if (!isValidSessionId(sessionId)) {
        throw new Error('Invalid sessionId.')
      }
      const requireAccess = () => {
        if (!sessionAllowed(sessionId)) {
          throw new Error('Forbidden: caller does not have access to this session.')
        }
      }
      requireAccess()
      const runtimeCosts = await ensureRuntimeCostsByKey()
      requireAccess()
      const snap = controller.getSnapshot(sessionId)
      const overrides = store.getPricingOverrides()
      const agg = aggregateSessionTelemetry(telemetry, sessionId, {
        canAccessSession: sessionAllowed,
        overrides,
        runtimeCostsByKey: runtimeCosts,
      })
      const sessionTelSteps = agg.steps.filter((st) => st?.role !== 'single')
      const pairEconomics = computeSessionPairEconomics(sessionId, snap, overrides, runtimeCosts)
      const sessSavings = (sessionTelSteps.length > 0 && snap.effective?.planner)
        ? calculateOrchestratorSavings(agg.sessionStepGroups.map((g) => g.filter((st) => st?.role !== 'single')).filter((g) => g.length > 0), snap.effective.planner, overrides, runtimeCosts)
        : null
      if (snap.session) {
        let cumulativeSpendUsd = (sessSavings?.actualUsd || 0)
        const cum = typeof telemetry?.getCumulativeUsageEntries === 'function'
          ? telemetry.getCumulativeUsageEntries(sessionId, { canAccessSession: sessionAllowed })
          : null
        const cumIncomplete = Boolean(cum?.incomplete)
        let plannerStepsForBudget = agg.summary?.byRole?.planner?.stepCount || 0
        if (cum && !cumIncomplete && Array.isArray(cum.entries) && cum.entries.length > 0) {
          cumulativeSpendUsd = calculateStepsCost(cum.entries, overrides, runtimeCosts).totalUsd
          if (cum.prunedStepCount > 0) {
            plannerStepsForBudget = summarizeSteps(cum.entries).byRole?.planner?.stepCount || plannerStepsForBudget
          }
        }
        snap.session.budgetStatus = evaluateSessionBudget({
          actualUsd: cumulativeSpendUsd,
          plannerSteps: plannerStepsForBudget,
          budgetUsd: snap.effective?.sessionBudgetUsd || 0,
          budgetPlannerSteps: snap.effective?.sessionBudgetPlannerSteps || 0,
          incomplete: cumIncomplete,
        })
      }
      if (snap.session?.contextHealth && snap.effective?.planner) {
        const switchEst = estimateSwitchColdCost(
          snap.effective.planner,
          snap.effective.planner,
          snap.session.contextHealth.billedInput,
          overrides,
          runtimeCosts,
        )
        if (switchEst) {
          snap.session.contextHealth.stayWarmStepUsd = switchEst.stayWarmStepUsd
          snap.session.contextHealth.coldSwitchEstimateUsd = switchEst.coldPrefillUsd
        }
      }
      const taskProgress = typeof controller.getTaskProgress === 'function'
        ? controller.getTaskProgress(sessionId, canAccessSession)
        : { v: 1, stage: 'progress_unknown', verified: null, total: null, complete: null }
      let contractReconcile
      if (typeof controller.inspectContractReconcile === 'function') {
        const rec = await controller.inspectContractReconcile(sessionId).catch(() => null)
        requireAccess()
        if (rec && (rec.ledger || rec.readOnlyProtected)) {
          contractReconcile = {
            readOnlyProtected: Boolean(rec.readOnlyProtected),
            hasPending: Boolean(rec.hasPending),
            taskId: rec.ledger?.taskId || null,
            generation: rec.ledger?.generation || 1,
            contractRev: rec.ledger?.contractRev || 1,
            workRev: rec.ledger?.workRev || 0,
            owner: rec.ledger?.owner || 'inline',
            workStatus: rec.ledger?.workStatus || null,
            verificationStatus: rec.ledger?.verificationStatus || null,
            outcome: rec.ledger?.outcome || null,
            pendingActionId: rec.ledger?.pendingActionId || null,
            writerStopped: Boolean(rec.writerStopped),
            inFlightCalls: rec.inFlightCalls || 0,
            runningWorkers: rec.runningWorkers || 0,
            hasMatchingTerminalEvidence: Boolean(rec.hasMatchingTerminalEvidence),
          }
        }
      }
      const result = {
        ...snap,
        pairEconomics,
        storageHealth: buildStorageHealth(),
        taskProgress,
        ...(contractReconcile ? { contractReconcile } : {}),
      }
      requireAccess()
      return result
    }
    const runtimeCosts = await ensureRuntimeCostsByKey()
    const snap = controller.getSnapshot(undefined)
    const { sessions, impact } = buildImpactAndSessions()
    const overrides = store.getPricingOverrides()
    const emp = impact?.empiricalDefaults || {}
    const pairEconomics = (snap.global?.planner && snap.global?.executor)
      ? evaluatePairEconomics(
          snap.global.planner,
          snap.global.executor,
          overrides,
          runtimeCosts,
          emp.contextTokens || 100000,
          {
            empirical: Boolean((impact?.sessionCount || 0) > 0),
            ...(emp.steadyHitRate !== null && emp.steadyHitRate !== undefined ? { steadyHitRate: emp.steadyHitRate } : {}),
            ...(emp.avgOutputTokens ? { avgOutputTokens: emp.avgOutputTokens } : {}),
            ...(emp.firstPassRate !== null && emp.firstPassRate !== undefined ? { firstPassRate: emp.firstPassRate } : {}),
            billingMode: snap.global?.billingMode || 'auto',
          },
        )
      : null
    return {
      ...snap,
      pairEconomics,
      storageHealth: buildStorageHealth(),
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
    if (needsCatalog) catalog = (await getCatalog(false))
    const normalized = {}
    for (const role of routeFields) {
      if (!patch[role]) continue
      const r = normalizeRoute(patch[role])
      if (!r) return { ok: false, error: `Invalid ${role} route.` }
      if (current && routeKey(current[role]) === routeKey(r)) continue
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

  function updateGlobal(patch) {
    return enqueueMutation('__global__', async () => {
      if (patch && typeof patch === 'object' && patch.recoverHostQuota && typeof patch.recoverHostQuota === 'object') {
        if (!isOwnerCaller()) {
          return { ok: false, error: 'Forbidden: only the host owner can recover a locked host quota ledger.' }
        }
        const req = patch.recoverHostQuota
        if (req.confirm !== true) {
          return { ok: false, error: 'Quota recovery requires explicit confirm: true.' }
        }
        if (typeof recoverHostQuota !== 'function') {
          return { ok: false, error: 'Host quota recovery is unavailable.' }
        }
        const res = await recoverHostQuota({
          reason: req.reason,
          floorUsed: Number.isSafeInteger(req.floorUsed) && req.floorUsed >= 0 ? req.floorUsed : 0,
        })
        if (!res?.ok) return { ok: false, error: res?.error || 'Quota recovery failed.' }
        return { ok: true, global: store.getGlobal(), quotaRecovered: res }
      }
      const checked = await validateRoutePatch(patch, store.getGlobal())
      if (!checked.ok) return { ok: false, error: checked.error }
      const effectivePatch = checked.normalized ? patch && typeof patch === 'object' ? { ...patch, ...checked.normalized } : patch : patch
      const restore = snapshotGlobal()
      const next = store.updateGlobal(effectivePatch)
      const rollbackErr = await flushOrRollback(restore, 'Failed to persist global settings')
      if (rollbackErr) return rollbackErr
      for (const agent of getAgents()) {
        controller.bumpConfigGen?.(agent.id)
        if (agent.status === 'idle') syncAgentModelForPhase(agent)
        controller.syncSessionPhaseTools?.(agent.id, agent)
      }
      return { ok: true, global: next }
    })
  }

  // Permissions can change while an operation is queued or suspended. A failed
  // authorization lookup is not permission to return even an error from the host.
  function sessionAllowed(sessionId) {
    try { return canAccessSession(sessionId) === true } catch { return false }
  }

  function forbiddenSession() {
    return { ok: false, error: 'Forbidden: caller does not have access to this session.' }
  }

  function savedNotice() {
    return {
      ok: true,
      outcome: 'saved_without_details',
      notice: 'Changes saved. Details unavailable. Verify the current settings when access is restored. Do not resubmit.',
    }
  }

  function updateSession(sessionId, patch) {
    if (!isValidSessionId(sessionId)) return Promise.resolve({ ok: false, error: 'Invalid sessionId.' })
    const forbidden = forbiddenSession()
    const allowed = () => sessionAllowed(sessionId)
    if (!allowed()) return Promise.resolve(forbidden)
    return enqueueMutation(sessionId, async () => {
      if (!allowed()) return forbidden
      const current = store.getEffective(sessionId)
      let checked
      try {
        checked = await validateRoutePatch(patch, current)
      } catch (err) {
        if (!allowed()) return forbidden
        throw err
      }
      if (!allowed()) return forbidden
      if (!checked.ok) return { ok: false, error: checked.error }
      const effectivePatch = checked.normalized ? patch && typeof patch === 'object' ? { ...patch, ...checked.normalized } : patch : patch
      const restore = snapshotSession(sessionId)
      if (effectivePatch?.enabled === true) {
        applySessionModePhase(store, sessionId, { enabled: true, entered: true })
      } else if (effectivePatch?.enabled === false) {
        applySessionModePhase(store, sessionId, { enabled: false })
      }
      store.updateSession(sessionId, effectivePatch)
      controller.bumpConfigGen?.(sessionId)
      if (effectivePatch && 'executor' in effectivePatch && typeof controller.onExecutorRouteUpdated === 'function') {
        controller.onExecutorRouteUpdated(sessionId)
      }
      const prevPhaseBeforePatch = store.getSession(sessionId)?.phase || 'planning'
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
      if (!allowed()) return rollbackErr ? forbidden : savedNotice()
      if (rollbackErr) return rollbackErr
      if (effectivePatch?.enabled === false) {
        if (typeof controller.stopAllWorkers === 'function') {
          try {
            await controller.stopAllWorkers(sessionId)
          } catch (err) {
            if (!allowed()) return savedNotice()
            throw err
          }
          if (!allowed()) return savedNotice()
        }
        if (typeof controller.clearRuntime === 'function') {
          controller.clearRuntime(sessionId)
        }
      }
      const agent = getAgent(sessionId)
      let preSwitchCompacted = false
      let preSwitchCompactQueued = false
      const plannerModelChanged = Boolean(
        effectivePatch?.planner
        && current?.planner
        && modelKey(current.planner) !== modelKey(effectivePatch.planner),
      )
      const exitedDirectHighContext = Boolean(
        effectivePatch
        && effectivePatch.directExecutor === false
        && prevPhaseBeforePatch === 'direct',
      )
      const wantPreSwitchSlim = patch?.preSwitchCompact !== false
      const ctxTokens = controller.getSnapshot(sessionId)?.session?.lastBilledInput || 0
      const canCompact = Boolean(controller.getHostCapabilities?.()?.compaction)
      if (
        (plannerModelChanged || exitedDirectHighContext)
        && wantPreSwitchSlim
        && agent
        && (patch?.preSwitchCompact === true || ctxTokens >= 100000)
        && canCompact
        && typeof controller.compactSessionNow === 'function'
      ) {
        if (!allowed()) return savedNotice()
        let cmpRes
        try {
          cmpRes = await controller.compactSessionNow(sessionId, agent, {
            reason: exitedDirectHighContext && !plannerModelChanged ? 'direct_exit' : 'pre_switch',
            targetRoute: effectivePatch.planner || current?.planner,
          })
        } catch (err) {
          if (!allowed()) return savedNotice()
          throw err
        }
        if (!allowed()) return savedNotice()
        preSwitchCompacted = Boolean(cmpRes?.compacted)
        preSwitchCompactQueued = Boolean(cmpRes?.queued)
      }
      if (agent && !preSwitchCompactQueued && (agent.status === 'idle' || effectivePatch?.enabled === true || effectivePatch?.planner || effectivePatch?.executor || 'fallbackExecutor' in (effectivePatch || {}) || 'reviewer' in (effectivePatch || {}) || 'directExecutor' in (effectivePatch || {}))) {
        syncAgentModelForPhase(agent)
      }
      if (agent) controller.syncSessionPhaseTools?.(sessionId, agent)
      const savedWithoutDetails = savedNotice()
      if (!allowed()) return savedWithoutDetails
      const nextSnap = controller.getSnapshot(sessionId)
      const runtimeCosts = await ensureRuntimeCostsByKey()
      if (!allowed()) return savedWithoutDetails
      const pairEconomics = computeSessionPairEconomics(sessionId, nextSnap, store.getPricingOverrides(), runtimeCosts)
      const result = {
        ok: true,
        ...(preSwitchCompacted ? { preSwitchCompacted: true } : {}),
        ...(preSwitchCompactQueued ? { preSwitchCompactQueued: true } : {}),
        ...nextSnap,
        pairEconomics,
      }
      return allowed() ? result : savedWithoutDetails
    })
  }

  function resetSession(sessionId) {
    if (!isValidSessionId(sessionId)) return Promise.resolve({ ok: false, error: 'Invalid sessionId.' })
    if (!sessionAllowed(sessionId)) return Promise.resolve(forbiddenSession())
    return enqueueMutation(sessionId, async () => {
      if (!sessionAllowed(sessionId)) return forbiddenSession()
      const restore = snapshotSession(sessionId)
      store.resetSessionOverrides(sessionId)
      controller.bumpConfigGen?.(sessionId)
      const rollbackErr = await flushOrRollback(restore, 'Failed to persist session reset')
      if (!sessionAllowed(sessionId)) return rollbackErr ? forbiddenSession() : savedNotice()
      if (rollbackErr) return rollbackErr
      const agent = getAgent(sessionId)
      if (agent && agent.status === 'idle') syncAgentModelForPhase(agent)
      if (agent) controller.syncSessionPhaseTools?.(sessionId, agent)
      const nextSnap = controller.getSnapshot(sessionId)
      const runtimeCosts = await ensureRuntimeCostsByKey()
      if (!sessionAllowed(sessionId)) return savedNotice()
      const pairEconomics = computeSessionPairEconomics(sessionId, nextSnap, store.getPricingOverrides(), runtimeCosts)
      const result = { ok: true, ...nextSnap, pairEconomics }
      return sessionAllowed(sessionId) ? result : savedNotice()
    })
  }

  function forceHandback(sessionId) {
    if (!isValidSessionId(sessionId)) return Promise.resolve({ ok: false, error: 'Invalid sessionId.' })
    if (!sessionAllowed(sessionId)) return Promise.resolve(forbiddenSession())
    return enqueueMutation(sessionId, async () => {
      if (!sessionAllowed(sessionId)) return forbiddenSession()
      const restore = snapshotSession(sessionId)
      const snap = controller.forceHandback(sessionId, getAgent(sessionId))
      if (snap && snap.ok === false) {
        restore()
        return { ok: false, error: snap.error || 'Failed to hand back to Planner.' }
      }
      const rollbackErr = await flushOrRollback(restore, 'Failed to persist handback')
      if (!sessionAllowed(sessionId)) return rollbackErr ? forbiddenSession() : savedNotice()
      if (rollbackErr) return rollbackErr
      const runtimeCosts = await ensureRuntimeCostsByKey()
      if (!sessionAllowed(sessionId)) return savedNotice()
      const pairEconomics = computeSessionPairEconomics(sessionId, snap, store.getPricingOverrides(), runtimeCosts)
      const result = { ok: true, ...snap, pairEconomics }
      return sessionAllowed(sessionId) ? result : savedNotice()
    })
  }

  async function getTelemetry(sessionId) {
    if (sessionId != null && sessionId !== '') {
      if (!isValidSessionId(sessionId)) {
        throw new Error('Invalid sessionId.')
      }
      if (!sessionAllowed(sessionId)) {
        throw new Error('Forbidden: caller does not have access to this session.')
      }
      const overrides = store.getPricingOverrides()
      const runtimeCosts = currentRuntimeCostsByKey()
      const agg = aggregateSessionTelemetry(telemetry, sessionId, {
        canAccessSession: sessionAllowed,
        overrides,
        runtimeCostsByKey: runtimeCosts,
      })
      const enrichedChildren = (agg.childSessions || []).map((c) => {
        const cTel = telemetry.getSessionTelemetry(c.sessionId)
        const cCost = calculateStepsCost(cTel.steps, overrides, runtimeCosts)
        return Array.isArray(cCost.unpricedModels) && cCost.unpricedModels.length > 0
          ? { ...c, unpricedModels: cCost.unpricedModels }
          : c
      })
      const sessionTel = {
        sessionId: agg.sessionId,
        updatedAt: agg.updatedAt,
        steps: agg.steps,
        summary: agg.summary,
        childSessions: enrichedChildren,
      }
      if (agg.steps.length > 0) {
        const eff = store.getEffective(sessionId)
        sessionTel.cost = calculateStepsCost(agg.steps, overrides, runtimeCosts)
        const orchGroups = agg.sessionStepGroups
          .map((g) => g.filter((st) => st?.role !== 'single'))
          .filter((g) => g.length > 0)
        const rawDetailSavings = eff?.planner
          ? calculateOrchestratorSavings(orchGroups, eff.planner, overrides, runtimeCosts)
          : null
        const cumDetail = typeof telemetry.getCumulativeUsageEntries === 'function'
          ? telemetry.getCumulativeUsageEntries(sessionId, { canAccessSession: sessionAllowed })
          : null
        sessionTel.savings = rawDetailSavings && cumDetail && (cumDetail.prunedStepCount > 0 || cumDetail.incomplete)
          ? { ...rawDetailSavings, savedUsd: null, savedPct: null, hasPrunedHistory: true }
          : rawDetailSavings
      }
      if (!sessionAllowed(sessionId)) throw new Error(forbiddenSession().error)
      return { session: sessionTel }
    }
    return {
      session: null,
      sessions: telemetry.listSessionSummaries().filter((t) => sessionAllowed(t.sessionId)),
    }
  }

  function updatePricingOverride(modelKeyParam, pricing) {
    if (!modelKeyParam || typeof modelKeyParam !== 'string') return Promise.resolve({ ok: false, error: 'modelKey is required.' })
    return enqueueMutation('__global__', async () => {
      const restore = snapshotPricing()
      const overrides = store.setPricingOverride(modelKeyParam, pricing)
      const rollbackErr = await flushOrRollback(restore, 'Failed to persist pricing override')
      if (rollbackErr) return rollbackErr
      return { ok: true, pricingOverrides: overrides, catalog: await getCatalog(false) }
    })
  }

  async function runSessionAction(sessionId, action, failure, persistLabel, includeSnapshot) {
    if (!sessionAllowed(sessionId)) return forbiddenSession()
    let res
    try {
      res = await action()
    } catch (err) {
      if (!sessionAllowed(sessionId)) return forbiddenSession()
      throw err
    }
    if (!sessionAllowed(sessionId)) return forbiddenSession()
    if (!res?.ok) return res || { ok: false, error: failure }
    try {
      await store.flush()
    } catch (err) {
      if (!sessionAllowed(sessionId)) return forbiddenSession()
      return { ok: false, error: `Failed to persist ${persistLabel}: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (!sessionAllowed(sessionId)) return savedNotice()
    const result = includeSnapshot ? { ...res, ...controller.getSnapshot(sessionId) } : res
    return sessionAllowed(sessionId) ? result : savedNotice()
  }

  async function stopWorker(sessionId, workerId) {
    if (!isValidSessionId(sessionId)) return { ok: false, error: 'Invalid sessionId.' }
    if (!workerId || typeof workerId !== 'string') return { ok: false, error: 'workerId is required.' }
    if (!sessionAllowed(sessionId)) return forbiddenSession()
    if (typeof controller.stopWorker !== 'function') return { ok: false, error: 'Isolated workers are not supported.' }
    return runSessionAction(sessionId, () => controller.stopWorker(sessionId, workerId),
      'Failed to stop worker.', 'worker stop', false)
  }

  function compactSession(sessionId) {
    if (!isValidSessionId(sessionId)) return Promise.resolve({ ok: false, error: 'Invalid sessionId.' })
    if (!sessionAllowed(sessionId)) return Promise.resolve(forbiddenSession())
    if (typeof controller.compactSessionNow !== 'function') {
      return Promise.resolve({ ok: false, error: 'Session compaction is not supported by controller.' })
    }
    return enqueueMutation(sessionId, () => runSessionAction(sessionId,
      () => controller.compactSessionNow(sessionId, getAgent(sessionId), { reason: 'manual' }),
      'Failed to compact session.', 'compaction state', true))
  }

  async function generateBrief(sessionId) {
    if (!isValidSessionId(sessionId)) return { ok: false, error: 'Invalid sessionId.' }
    if (!sessionAllowed(sessionId)) return forbiddenSession()
    if (typeof controller.generateCleanSlateBrief !== 'function') {
      return { ok: false, error: 'Brief generation is not supported by controller.' }
    }
    const overrides = store.getPricingOverrides()
    const runtimeCosts = currentRuntimeCostsByKey()
    const agg = telemetry
      ? aggregateSessionTelemetry(telemetry, sessionId, { canAccessSession: sessionAllowed, overrides, runtimeCostsByKey: runtimeCosts })
      : null
    try {
      const brief = await controller.generateCleanSlateBrief(sessionId, agg?.summary || null)
      return sessionAllowed(sessionId) ? brief : forbiddenSession()
    } catch (err) {
      if (!sessionAllowed(sessionId)) return forbiddenSession()
      throw err
    }
  }

  async function exportReport(format, sessionId) {
    const fmt = typeof format === 'string' && format.trim().toLowerCase() === 'csv' ? 'csv' : 'json'
    if (sessionId != null && sessionId !== '') {
      if (!isValidSessionId(sessionId)) return { ok: false, error: 'Invalid sessionId.' }
      if (!sessionAllowed(sessionId)) return forbiddenSession()
      let obs = null
      if (typeof observations?.readSession === 'function') {
        try {
          obs = await observations.readSession(sessionId)
        } catch (err) {
          if (!sessionAllowed(sessionId)) return forbiddenSession()
          throw err
        }
        if (!sessionAllowed(sessionId)) return forbiddenSession()
      }
      // Aggregate only after the read so child visibility is current as well.
      const overrides = store.getPricingOverrides()
      const runtimeCosts = currentRuntimeCostsByKey()
      const agg = telemetry
        ? aggregateSessionTelemetry(telemetry, sessionId, { canAccessSession: sessionAllowed, overrides, runtimeCostsByKey: runtimeCosts })
        : { steps: [], summary: null }
      const eff = store.getEffective(sessionId)
      const billingMode = detectBillingMode(eff?.planner?.provider, eff?.planner?.model, null, eff?.billingMode || 'auto')
      const report = exportTelemetryReport({
        format: fmt,
        scope: 'session',
        sessionId,
        sessionDetail: {
          sessionId,
          billingMode,
          steps: agg.steps || [],
          summary: agg.summary || null,
          ...(obs ? { observations: obs.observations, observationMissing: obs.missing } : {}),
        },
        observationHealth: isOwnerCaller() ? (observations?.getHealth?.() || null) : null,
      })
      return sessionAllowed(sessionId) ? report : forbiddenSession()
    }
    const { sessions, impact } = buildImpactAndSessions()
    return exportTelemetryReport({
      format: fmt,
      scope: 'all',
      impact,
      sessions,
      observationHealth: isOwnerCaller() ? (observations?.getHealth?.() || null) : null,
    })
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
    compactSession,
    generateBrief,
    exportReport,
  }
}
