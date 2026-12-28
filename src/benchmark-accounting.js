// Offline task-level benchmark accounting & strategy cohort comparator.
// Zero paid LLM calls. Enforces the invariants from docs/strategy/PROJECT-GOALS.zh.md:
//   - 1 row = 1 pre-assigned task (denominator never shrinks when tasks go unstarted)
//   - parent + child worker + retry + review costs deduplicated by entry id/session
//   - internal `verified` / `exitCode: 0` NEVER substitutes for independent external acceptance
//   - unpriced steps withhold net cost-per-verified-delivery claims (known spend floor only)
//   - "direct_low_cost" (no orchestration needed) is a valid winning verdict

import { calculateStepsCost } from './pricing.js'

function extractExplicitGlobalEventId(step) {
  if (typeof step?.eventId === 'string' && step.eventId.trim()) return step.eventId.trim()
  if (step?.id != null && String(step.id).trim()) return String(step.id).trim()
  return null
}

function stepDedupKey(sessionId, step, idx) {
  const globalId = extractExplicitGlobalEventId(step)
  if (globalId !== null) return JSON.stringify(['gid', globalId])
  if (typeof step?.seq === 'number' && Number.isSafeInteger(step.seq) && step.seq >= 0) {
    return JSON.stringify(['seq', String(sessionId), step.seq])
  }
  if (step?.ts != null && step?.turn != null && step?.step != null) {
    return JSON.stringify([
      'fb',
      String(sessionId),
      step.ts,
      step.turn,
      step.step,
      step.provider || '',
      step.model || '',
      step.isAttempt ? 1 : 0,
    ])
  }
  return JSON.stringify(['idx', String(sessionId), idx])
}

function stepIdentityKeys(sessionId, step, idx) {
  const keys = []
  const globalId = extractExplicitGlobalEventId(step)
  if (globalId !== null) keys.push(JSON.stringify(['gid', globalId]))
  if (typeof step?.seq === 'number' && Number.isSafeInteger(step.seq) && step.seq >= 0) {
    keys.push(JSON.stringify(['seq', String(sessionId), step.seq]))
  }
  if (keys.length === 0) keys.push(stepDedupKey(sessionId, step, idx))
  return keys
}

function areBenchmarkStepsCompatible(a, b, ownerA, ownerB) {
  const sigA = stepContentSignature(a, ownerA)
  const sigB = stepContentSignature(b, ownerB)
  if (sigA !== sigB) return false
  const gidA = extractExplicitGlobalEventId(a)
  const gidB = extractExplicitGlobalEventId(b)
  if (gidA !== null && gidB !== null && gidA !== gidB) return false
  return true
}

function stepContentSignature(step, fallbackOwner = null) {
  const effectiveSid = step?.sessionId ?? fallbackOwner?.sid ?? null
  const effectiveParentSid = step?.parentSessionId !== undefined
    ? step.parentSessionId
    : (fallbackOwner?.parentSessionId ?? null)
  return JSON.stringify([
    effectiveSid,
    effectiveParentSid,
    step?.role ?? null,
    step?.turn ?? null,
    step?.step ?? null,
    Boolean(step?.isAttempt),
    step?.provider ?? '',
    step?.model ?? '',
    String(step?.reasoningEffort ?? '').trim(),
    Number(step?.uncachedInput ?? 0),
    Number(step?.cacheRead ?? 0),
    Number(step?.cacheWrite ?? 0),
    Number(step?.output ?? 0),
    Number(step?.reasoningTokens ?? 0),
    step?.billedInput ?? null,
    step?.requestId ?? null,
    step?.retryOfRequestId ?? null,
    step?.attemptIndex ?? null,
    step?.providerRequestId ?? null,
    step?.providerBillingId ?? null,
  ])
}

/**
 * Classify a single pre-assigned task row strictly from independent external acceptance
 * and delivery status. Internal verification claims only distinguish `false_pass` from
 * `blocked_error_undelivered`.
 */
export function classifyTaskOutcome(run) {
  if (!run) {
    return 'missing_row'
  }
  if (run.unstartedReason === 'budget_exhausted') {
    return 'unstarted_budget_exhausted'
  }
  if (run.started === false) {
    return 'missing_row'
  }
  const delivered = Boolean(run.delivered)
  const externallyAccepted = run.externalAccepted === true
  const internalClaimedDone = Boolean(run.internalVerified || run.claimedDone)
  const initialDirectWouldPass = run.initialDirectPassed === true

  if (delivered && externallyAccepted) {
    if (run.initialDirectPassed === true) {
      return 'correct_skip_review'
    }
    if (run.initialDirectPassed === false && (run.usedReview || run.hadFailureThenRetried || run.escalated)) {
      return 'rescued_and_delivered'
    }
    return 'correct_skip_review'
  }
  if (run.externalAccepted === null || run.externalAccepted === undefined) {
    return 'pending_external_verification'
  }
  if (initialDirectWouldPass && !externallyAccepted) {
    return 'regressed_by_orchestration'
  }
  if (internalClaimedDone && !externallyAccepted) {
    return 'false_pass'
  }
  return 'blocked_error_undelivered'
}

/**
 * Roll up one strategy's runs against a fixed pre-assigned task list.
 */
export function evaluateTaskCohort({
  strategy = 'unknown',
  preassignedTasks = [],
  runs = [],
  budgetCapUsd = null,
  deadlineS = null,
  judgeVersion = null,
  pricingVersion = null,
  pricingOverrides = {},
  runtimeCosts = {},
} = {}) {
  const taskIds = Array.isArray(preassignedTasks)
    ? preassignedTasks.map((t) => (typeof t === 'string' ? t : t?.id)).filter(Boolean)
    : []
  const runsByTask = new Map()
  let extraRowCount = 0
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r?.taskId) continue
    if (!taskIds.includes(r.taskId)) extraRowCount += 1
    if (!runsByTask.has(r.taskId)) runsByTask.set(r.taskId, [])
    runsByTask.get(r.taskId).push(r)
  }

  const rows = []
  let totalKnownUsd = 0
  let totalPricedSteps = 0
  let totalSteps = 0
  let deliveredAcceptedCount = 0
  let rescuedCount = 0
  let regressedCount = 0
  let falsePassCount = 0
  let claimObservedCount = 0
  let unobservedClaimCount = 0
  let pendingExternalCount = 0
  let blockedUndeliveredCount = 0
  let unstartedCount = 0
  let missingRowCount = 0
  let duplicateRowCount = 0
  let eventConflictCount = 0
  let missingUsageCount = 0
  let totalHumanInterventions = 0
  let totalWaitMs = 0
  const unpricedModels = new Set()
  const eventConflicts = []
  // Cohort-wide registry strictly for explicit global event IDs (never local seq/fallback keys).
  // First pass detects any explicit global ID reused across distinct tasks so BOTH tasks'
  // copies are excluded from knownSpendFloorUsd regardless of preassignedTasks order.
  const cohortGlobalSeen = new Map()
  const cohortDisputedGlobalIds = new Set()
  for (const taskId of taskIds) {
    const rawTaskRuns = runsByTask.get(taskId)
    if (!rawTaskRuns) continue
    for (const r of rawTaskRuns) {
      for (const st of Array.isArray(r?.steps) ? r.steps : []) {
        const gid = extractExplicitGlobalEventId(st)
        if (gid === null) continue
        const priorTask = cohortGlobalSeen.get(gid)
        if (priorTask !== undefined && priorTask !== taskId) cohortDisputedGlobalIds.add(gid)
        else if (priorTask === undefined) cohortGlobalSeen.set(gid, taskId)
      }
      for (const child of Array.isArray(r?.childSessions) ? r.childSessions : []) {
        for (const st of Array.isArray(child?.steps) ? child.steps : []) {
          const gid = extractExplicitGlobalEventId(st)
          if (gid === null) continue
          const priorTask = cohortGlobalSeen.get(gid)
          if (priorTask !== undefined && priorTask !== taskId) cohortDisputedGlobalIds.add(gid)
          else if (priorTask === undefined) cohortGlobalSeen.set(gid, taskId)
        }
      }
    }
  }

  for (const taskId of taskIds) {
    const rawTaskRuns = runsByTask.get(taskId)
    if (!rawTaskRuns || rawTaskRuns.length === 0) {
      missingRowCount += 1
      rows.push({
        taskId,
        outcome: 'missing_row',
        delivered: false,
        externalAccepted: false,
        internalVerified: false,
        isRegressed: false,
        isFalsePass: false,
        knownSpendUsd: 0,
        hasUnpricedSteps: false,
        stepCount: 0,
        pricedStepCount: 0,
        humanInterventions: 0,
        waitMs: 0,
      })
      continue
    }
    if (rawTaskRuns.length > 1) {
      const attemptKeys = rawTaskRuns.map((r) => (r?.attempt == null ? '__none__' : String(r.attempt)))
      if (new Set(attemptKeys).size !== attemptKeys.length) {
        duplicateRowCount += rawTaskRuns.length - new Set(attemptKeys).size
      }
    }
    const sortedRuns = rawTaskRuns.slice().sort((a, b) => (Number(a.attempt) || 0) - (Number(b.attempt) || 0))
    const finalRun = sortedRuns[sortedRuns.length - 1]
    const outcome = classifyTaskOutcome(finalRun)

    // Deduplicate and merge steps across ALL attempts, parent session, child worker sessions, retries, and reviews.
    // First pass identifies ALL disputed keys so both sides of any conflict are excluded from knownSpendFloorUsd
    // regardless of input order (FLOOR-1).
    const seenById = new Map()
    const disputedKeys = new Set()
    const stepEntries = []
    const stepGroups = []
    for (const r of sortedRuns) {
      const hasExplicitRootSid = typeof r.sessionId === 'string' && Boolean(r.sessionId.trim())
      const rootSid = hasExplicitRootSid ? r.sessionId : `${taskId}:a${r.attempt || 0}`
      if (Array.isArray(r.steps)) {
        stepGroups.push({
          sid: rootSid,
          explicitSid: hasExplicitRootSid,
          parentSessionId: null,
          explicitParent: hasExplicitRootSid,
          steps: r.steps,
        })
      }
      for (const child of Array.isArray(r.childSessions) ? r.childSessions : []) {
        if (Array.isArray(child?.steps)) {
          const hasExplicitChildSid = typeof child.sessionId === 'string' && Boolean(child.sessionId.trim())
          const hasExplicitChildParent = child.parentSessionId !== undefined
          stepGroups.push({
            sid: hasExplicitChildSid ? child.sessionId : `${taskId}:child`,
            explicitSid: hasExplicitChildSid,
            parentSessionId: hasExplicitChildParent ? child.parentSessionId : rootSid,
            explicitParent: hasExplicitChildParent || hasExplicitRootSid,
            steps: child.steps,
          })
        }
      }
    }
    for (const group of stepGroups) {
      for (let i = 0; i < group.steps.length; i += 1) {
        const st = group.steps[i]
        const effectiveSid = st?.sessionId != null && String(st.sessionId).trim()
          ? String(st.sessionId).trim()
          : group.sid
        const globalId = extractExplicitGlobalEventId(st)
        const idKeys = stepIdentityKeys(effectiveSid, st, i)
        const dk = idKeys[0]
        const hasSidMismatch = group.explicitSid && st?.sessionId != null && String(st.sessionId) !== String(group.sid)
        const hasParentMismatch = group.explicitParent && st?.parentSessionId !== undefined && (st.parentSessionId ?? null) !== (group.parentSessionId ?? null)
        if (hasSidMismatch || hasParentMismatch) {
          eventConflictCount += 1
          eventConflicts.push(globalId || dk)
          for (const k of idKeys) disputedKeys.add(k)
          continue
        }
        const sig = stepContentSignature(st, group)
        if (globalId !== null && cohortDisputedGlobalIds.has(globalId)) {
          eventConflictCount += 1
          eventConflicts.push(globalId)
          for (const k of idKeys) disputedKeys.add(k)
          continue
        }
        const matchedKey = idKeys.find((k) => seenById.has(k))
        if (matchedKey !== undefined) {
          const prev = seenById.get(matchedKey)
          if (!areBenchmarkStepsCompatible(prev.st, st, prev.group, group)) {
            eventConflictCount += 1
            eventConflicts.push(globalId || matchedKey)
            for (const k of [...prev.idKeys, ...idKeys]) disputedKeys.add(k)
          }
          continue
        }
        const record = { idKeys, st, group, sig }
        for (const k of idKeys) seenById.set(k, record)
        stepEntries.push({ idKeys, st })
      }
    }
    // Exclude disputed keys completely from both exact spend and undisputed floor (order-independent).
    const uniqueSteps = stepEntries.filter((item) => !item.idKeys.some((k) => disputedKeys.has(k))).map((item) => item.st)

    const started = sortedRuns.some((r) => r && r.started !== false && r.unstartedReason !== 'budget_exhausted')
    const claimObserved = started && (finalRun.claimedDone !== null && finalRun.claimedDone !== undefined
      || finalRun.internalVerified !== null && finalRun.internalVerified !== undefined)
    if (started) {
      if (claimObserved) claimObservedCount += 1
      else unobservedClaimCount += 1
    }
    // GAP-1: check EVERY started attempt (not just merged task steps) for missing usage
    // unless independently proven unsent (`unsent === true`).
    const hasMissingAttemptUsage = sortedRuns.some((r) => {
      if (!r || r.started === false || r.unstartedReason === 'budget_exhausted' || r.unsent === true) return false
      if (r.missingUsage === true) return true
      const ownSteps = Array.isArray(r.steps) ? r.steps.length : 0
      const childSteps = (Array.isArray(r.childSessions) ? r.childSessions : [])
        .reduce((acc, c) => acc + (Array.isArray(c?.steps) ? c.steps.length : 0), 0)
      return ownSteps + childSteps === 0
    })
    const missingUsage = (started && uniqueSteps.length === 0 && disputedKeys.size === 0) || hasMissingAttemptUsage
    if (missingUsage) missingUsageCount += 1

    const cost = calculateStepsCost(uniqueSteps, pricingOverrides, runtimeCosts)
    const rowHasUnpriced = missingUsage || (Array.isArray(cost.unpricedModels) && cost.unpricedModels.length > 0)
    for (const m of cost.unpricedModels || []) unpricedModels.add(m)
    if (missingUsage) unpricedModels.add('missing_usage')
    const rowPricedSteps = uniqueSteps.filter((st) => {
      const mk = st?.provider && st?.model ? `${st.provider}/${st.model}` : (st?.model || st?.provider || 'unknown')
      return !cost.unpricedModels?.includes(mk)
    }).length

    totalKnownUsd += cost.totalUsd
    totalPricedSteps += rowPricedSteps
    totalSteps += uniqueSteps.length
    totalHumanInterventions += sortedRuns.reduce((acc, r) => acc + (Number(r.humanInterventions) || 0), 0)
    totalWaitMs += sortedRuns.reduce((acc, r) => acc + (Number(r.waitMs) || 0), 0)

    const isRegressed = outcome === 'regressed_by_orchestration'
    const isFalsePass = outcome === 'false_pass'
      || (started && finalRun.externalAccepted === false && Boolean(finalRun.internalVerified || finalRun.claimedDone))
    if (outcome === 'correct_skip_review' || outcome === 'rescued_and_delivered') {
      deliveredAcceptedCount += 1
      if (outcome === 'rescued_and_delivered') rescuedCount += 1
    } else if (outcome === 'pending_external_verification') {
      pendingExternalCount += 1
    } else if (outcome === 'unstarted_budget_exhausted') {
      unstartedCount += 1
    } else if (outcome === 'missing_row') {
      missingRowCount += 1
    } else if (!isRegressed && !isFalsePass) {
      blockedUndeliveredCount += 1
    }
    if (isRegressed) regressedCount += 1
    if (isFalsePass) falsePassCount += 1

    rows.push({
      taskId,
      outcome,
      delivered: outcome === 'correct_skip_review' || outcome === 'rescued_and_delivered',
      externalAccepted: finalRun.externalAccepted === true,
      internalVerified: claimObserved ? Boolean(finalRun.internalVerified || finalRun.claimedDone) : null,
      claimObserved,
      isRegressed,
      isFalsePass,
      knownSpendUsd: cost.totalUsd,
      hasUnpricedSteps: rowHasUnpriced,
      stepCount: uniqueSteps.length,
      pricedStepCount: rowPricedSteps,
      humanInterventions: sortedRuns.reduce((acc, r) => acc + (Number(r.humanInterventions) || 0), 0),
      waitMs: sortedRuns.reduce((acc, r) => acc + (Number(r.waitMs) || 0), 0),
    })
  }

  const preassignedCount = taskIds.length
  const hasUnpricedSteps = unpricedModels.size > 0 || missingUsageCount > 0
  const hasExactSpend = !hasUnpricedSteps && eventConflictCount === 0
  const deliveryRate = preassignedCount > 0 ? deliveredAcceptedCount / preassignedCount : null
  const withinBudget = budgetCapUsd == null || (hasExactSpend && totalKnownUsd <= budgetCapUsd + 1e-12)

  return {
    strategy,
    preassignedCount,
    deliveredAcceptedCount,
    deliveryRate,
    rescuedCount,
    regressedCount,
    falsePassCount,
    falsePassOrNull: unobservedClaimCount > 0 ? null : falsePassCount,
    claimObservedCount,
    unobservedClaimCount,
    pendingExternalCount,
    blockedUndeliveredCount,
    unstartedCount,
    missingRowCount,
    duplicateRowCount,
    extraRowCount,
    eventConflictCount,
    eventConflicts,
    missingUsageCount,
    budgetCapUsd,
    deadlineS,
    judgeVersion,
    pricingVersion,
    knownSpendFloorUsd: totalKnownUsd,
    totalSpendUsd: hasExactSpend ? totalKnownUsd : null,
    costPerVerifiedDelivery: (hasExactSpend && deliveredAcceptedCount > 0)
      ? totalKnownUsd / deliveredAcceptedCount
      : null,
    hasUnpricedSteps,
    unpricedModels: [...unpricedModels].sort(),
    pricedStepCount: totalPricedSteps,
    totalStepCount: totalSteps,
    humanInterventions: totalHumanInterventions,
    totalWaitMs,
    withinBudget,
    rows,
  }
}

/**
 * Compare strategy cohorts under identical pre-assigned tasks & budget caps.
 * Explicitly permits `direct_low_cost` ("no orchestration needed") to win when
 * it delivers at least as many externally accepted tasks at lower or equal cost.
 */
export function compareStrategyCohorts(cohorts = []) {
  const list = Array.isArray(cohorts) ? cohorts : []
  if (list.length === 0) return { winner: null, reason: 'no_cohorts', ranking: [] }
  const summaryRows = (items) => items.map((c) => ({
    strategy: c.strategy,
    deliveredAcceptedCount: c.deliveredAcceptedCount,
    deliveryRate: c.deliveryRate,
    knownSpendFloorUsd: c.knownSpendFloorUsd,
    hasUnpricedSteps: c.hasUnpricedSteps,
    withinBudget: c.withinBudget,
  }))
  if (list.some((c) => (c.duplicateRowCount || 0) > 0)) {
    return { winner: null, reason: 'duplicate_row', ranking: summaryRows(list) }
  }
  if (list.some((c) => (c.eventConflictCount || 0) > 0)) {
    return { winner: null, reason: 'event_conflict', ranking: summaryRows(list) }
  }
  if (list.some((c) => (c.missingRowCount || 0) > 0)) {
    return { winner: null, reason: 'missing_row', ranking: summaryRows(list) }
  }
  const taskOrderKey = (c) => (Array.isArray(c.rows) ? c.rows.map((r) => r.taskId).join('\0') : '')
  const ref = list[0]
  const refKey = taskOrderKey(ref)
  const metaMismatch = (c) => (
    (ref.budgetCapUsd != null || c.budgetCapUsd != null) && ref.budgetCapUsd !== c.budgetCapUsd
    || (ref.deadlineS != null || c.deadlineS != null) && ref.deadlineS !== c.deadlineS
    || (ref.judgeVersion != null || c.judgeVersion != null) && ref.judgeVersion !== c.judgeVersion
    || (ref.pricingVersion != null || c.pricingVersion != null) && ref.pricingVersion !== c.pricingVersion
    || (c.extraRowCount || 0) > 0
  )
  if (list.some((c) => taskOrderKey(c) !== refKey || metaMismatch(c))) {
    return { winner: null, reason: 'mismatched_tasks', ranking: summaryRows(list) }
  }
  if (list.some((c) => (c.pendingExternalCount || 0) > 0)) {
    return { winner: null, reason: 'pending_acceptance', ranking: summaryRows(list) }
  }
  if (list.some((c) => c.hasUnpricedSteps || c.missingUsageCount > 0)) {
    return { winner: null, reason: 'unpriced_steps_present', ranking: summaryRows(list) }
  }
  if (list.some((c) => c.withinBudget === false)) {
    return { winner: null, reason: 'over_budget', ranking: summaryRows(list) }
  }
  const spendMicro = (c) => (c.totalSpendUsd == null ? null : Math.round(c.totalSpendUsd * 1e6))
  const cmp = (a, b) => {
    if (b.deliveredAcceptedCount !== a.deliveredAcceptedCount) return b.deliveredAcceptedCount - a.deliveredAcceptedCount
    const bothClaimsObserved = (a.unobservedClaimCount || 0) === 0 && (b.unobservedClaimCount || 0) === 0
    if (bothClaimsObserved && a.falsePassCount !== b.falsePassCount) return a.falsePassCount - b.falsePassCount
    const am = spendMicro(a)
    const bm = spendMicro(b)
    if (am !== bm) return am - bm
    if (a.humanInterventions !== b.humanInterventions) return a.humanInterventions - b.humanInterventions
    return a.totalWaitMs - b.totalWaitMs
  }
  const ranked = list.slice().sort(cmp)
  if (ranked.length >= 2) {
    const top = ranked[0]
    const runner = ranked[1]
    // RANK-2: if delivery counts tie and any compared cohort has unobserved claims,
    // false-pass comparison is invalid — refuse to declare a winner.
    if (top.deliveredAcceptedCount === runner.deliveredAcceptedCount
      && ((top.unobservedClaimCount || 0) > 0 || (runner.unobservedClaimCount || 0) > 0)) {
      return { winner: null, reason: 'unobserved_claim', ranking: ranked }
    }
    if (cmp(top, runner) === 0) {
      return { winner: null, reason: 'tie', ranking: ranked }
    }
  }
  const top = ranked[0]
  let reason = 'lower_cost'
  if (top.strategy === 'direct_low_cost') {
    reason = 'no_orchestration_needed'
  } else if (ranked.length >= 2 && top.deliveredAcceptedCount > ranked[1].deliveredAcceptedCount) {
    reason = 'more_deliveries'
  } else if (ranked.length >= 2 && (top.unobservedClaimCount || 0) === 0 && (ranked[1].unobservedClaimCount || 0) === 0 && top.falsePassCount < ranked[1].falsePassCount) {
    reason = 'fewer_false_passes'
  }
  return { winner: top.strategy, reason, ranking: ranked }
}
