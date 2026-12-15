import { dirname, posix } from 'node:path'

export const CONTRACT_TOOL = 'orchestrator_contract'
export const MAX_CONTRACT_ITEMS = 8
export const MAX_CONTRACT_FINDINGS = 12

function normRelPath(fp) {
  const s = String(fp || '').trim().replace(/\\/g, '/')
  if (!s) return ''
  return posix.normalize(s.replace(/^\.\//, ''))
}

function normTextForQuote(s) {
  return String(s || '')
    .replace(/^[`"'“”‘’「」『』]+|[`"'“”‘’「」『』]+$/g, '')
    .replace(/[`"'“”‘’「」『』]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Check whether an agent/session is eligible for the v0.9.0 `contractMode: "on"` path.
 * Ineligible sessions fall back to the legacy compatibility path before contract activation.
 */
export function evaluateContractEligibility({
  effective,
  state,
  rt,
  hostCapabilities = null,
  activeWorkerCount = 0,
  autoIsolatedContextTokens = 100000,
} = {}) {
  const reasons = []
  if ((effective?.contractMode || 'off') !== 'on') reasons.push('contract_mode_not_on')
  if (!effective?.enabled || !effective?.planner || !effective?.executor) reasons.push('orchestrator_not_ready')
  if ((effective?.executionMode || 'auto') !== 'auto') reasons.push('fixed_execution_mode')
  if (state?.phase === 'direct') reasons.push('direct_mode')
  if (Number(activeWorkerCount) > 0) reasons.push('active_workers_running')
  if ((Number(autoIsolatedContextTokens) || 0) > 0 && (Number(rt?.lastBilledInput) || 0) >= Number(autoIsolatedContextTokens)) {
    reasons.push('high_context')
  }
  if (hostCapabilities && hostCapabilities.contractReady === false) {
    reasons.push('host_capabilities_insufficient')
  }
  return { eligible: reasons.length === 0, reasons }
}

/**
 * Deterministic controller-side owner selection for `contractMode: "on"` (`self` vs `inline`).
 * Planner submits task facts only; the controller decides who owns execution.
 */
export function resolveContractOwner({
  writeTargets = [],
  readFiles = new Set(),
  inspectedDirs = new Set(),
  items = [],
  checks = [],
  replanIf = [],
  isSupplementOnly = false,
} = {}) {
  const targets = Array.isArray(writeTargets) ? writeTargets.map(normRelPath).filter(Boolean) : []
  if (isSupplementOnly) {
    return { owner: 'inline', reasonCodes: ['supplement_checks_never_self'] }
  }
  if (targets.length === 0 || targets.length > 2) {
    return { owner: 'inline', reasonCodes: [targets.length === 0 ? 'empty_write_targets' : 'more_than_two_targets'] }
  }
  if (Array.isArray(replanIf) && replanIf.length > 0) {
    return { owner: 'inline', reasonCodes: ['has_replan_tradeoffs'] }
  }
  const hasBeforeOrCompare = (Array.isArray(checks) ? checks : []).some((c) => c.when === 'before' || Boolean(c.compareTo))
  if (hasBeforeOrCompare) {
    return { owner: 'inline', reasonCodes: ['has_before_or_compare_checks'] }
  }
  const hasSharedArtifactChain = (Array.isArray(checks) ? checks : []).some((c) => Boolean(c.artifact))
    || (Array.isArray(items) ? items : []).some((it) => Boolean(it.deliverAt))
  if (hasSharedArtifactChain) {
    return { owner: 'inline', reasonCodes: ['shared_artifact_or_deliver_at'] }
  }

  const readSet = readFiles instanceof Set ? readFiles : new Set(Array.isArray(readFiles) ? readFiles : [])
  const dirSet = inspectedDirs instanceof Set ? inspectedDirs : new Set(Array.isArray(inspectedDirs) ? inspectedDirs : [])
  const normReads = new Set([...readSet].map(normRelPath))
  const normDirs = new Set([...dirSet].map(normRelPath))

  for (const t of targets) {
    if (normReads.has(t)) continue
    const parent = normRelPath(dirname(t))
    const parentInspected = normDirs.has(parent) || (parent === '.' && normDirs.has('.'))
    if (!parentInspected || normReads.size === 0) {
      return { owner: 'inline', reasonCodes: ['target_not_read_or_grounded'] }
    }
  }
  return { owner: 'self', reasonCodes: ['grounded_local_1_to_2_targets'] }
}

/**
 * Validate and normalize `orchestrator_contract({ action: "submit", ... })`.
 */
export function validateContractSubmit(args, { userText = '', existingContract = null } = {}) {
  const errors = []
  const plan = typeof args?.plan === 'string' ? args.plan.trim() : ''
  if (!plan) errors.push({ field: 'plan', code: 'MISSING', message: 'plan is required and must be non-empty.' })

  const rawItems = Array.isArray(args?.items) ? args.items : []
  if (rawItems.length === 0) {
    errors.push({ field: 'items', code: 'MISSING', message: 'items must be a non-empty array of user requirements.' })
  } else if (rawItems.length > MAX_CONTRACT_ITEMS) {
    errors.push({
      field: 'items',
      code: 'OVER_LIMIT',
      message: `items has ${rawItems.length} entries (max ${MAX_CONTRACT_ITEMS}); do not truncate—confirm phased delivery or use legacy compatibility path.`,
    })
  }

  const rawFindings = Array.isArray(args?.findings) ? args.findings : []
  if (rawFindings.length > MAX_CONTRACT_FINDINGS) {
    errors.push({
      field: 'findings',
      code: 'OVER_LIMIT',
      message: `findings has ${rawFindings.length} entries (max ${MAX_CONTRACT_FINDINGS}); include only delta facts affecting the next step.`,
    })
  }

  const rawChecks = Array.isArray(args?.checks) ? args.checks : []
  const checkMap = new Map()
  const checks = []
  for (let i = 0; i < rawChecks.length; i += 1) {
    const c = rawChecks[i]
    if (!c || typeof c !== 'object') {
      errors.push({ field: `checks[${i}]`, code: 'INVALID', message: 'check entry must be an object.' })
      continue
    }
    const id = typeof c.id === 'string' ? c.id.trim() : ''
    if (!id) {
      errors.push({ field: `checks[${i}].id`, code: 'MISSING', message: 'check id is required.' })
      continue
    }
    if (checkMap.has(id)) {
      errors.push({ field: `checks[${i}].id`, code: 'DUPLICATE', message: `duplicate check id "${id}".` })
      continue
    }
    const when = c.when === 'before' ? 'before' : 'after'
    const command = typeof c.command === 'string' ? c.command.trim() : ''
    const cwd = typeof c.cwd === 'string' ? c.cwd.trim() : ''
    const artifact = typeof c.artifact === 'string' ? c.artifact.trim() : ''
    const compareTo = typeof c.compareTo === 'string' ? c.compareTo.trim() : ''
    const assertions = Array.isArray(c.assertions) ? c.assertions.map((a) => String(a || '').trim()).filter(Boolean) : []
    const entry = {
      id,
      when,
      command: command || null,
      cwd: cwd || null,
      artifact: artifact || null,
      compareTo: compareTo || null,
      assertions,
      bound: Boolean(command),
    }
    checks.push(entry)
    checkMap.set(id, entry)
  }

  for (const c of checks) {
    if (c.compareTo && !checkMap.has(c.compareTo)) {
      errors.push({ field: `checks.${c.id}.compareTo`, code: 'UNKNOWN_REF', message: `compareTo references unknown check "${c.compareTo}".` })
    }
  }

  const normUser = normTextForQuote(userText)
  const items = []
  const seenItemIds = new Set()
  for (let i = 0; i < rawItems.length && i < MAX_CONTRACT_ITEMS; i += 1) {
    const it = rawItems[i]
    if (!it || typeof it !== 'object') {
      errors.push({ field: `items[${i}]`, code: 'INVALID', message: 'item must be an object.' })
      continue
    }
    const id = typeof it.id === 'string' ? it.id.trim() : ''
    const quote = typeof it.quote === 'string' ? it.quote.trim() : ''
    const expect = typeof it.expect === 'string' ? it.expect.trim() : ''
    const deliverAt = typeof it.deliverAt === 'string' ? normRelPath(it.deliverAt) : ''
    const hasJudgment = it.judgment !== undefined
    if (hasJudgment && typeof it.judgment !== 'boolean') {
      errors.push({
        field: `items[${i}].judgment`,
        code: 'INVALID_TYPE',
        message: `item "${id || i}" judgment must be a boolean (true or false), got ${typeof it.judgment}. Example: { id: "${id || 'it-1'}", quote: "...", expect: "...", checks: ["chk-1"] } or { id: "${id || 'it-1'}", quote: "...", expect: "...", judgment: true }.`,
      })
    }
    const judgment = it.judgment === true
    const itemChecks = Array.isArray(it.checks) ? it.checks.map((cid) => String(cid || '').trim()).filter(Boolean) : []

    if (!id) errors.push({ field: `items[${i}].id`, code: 'MISSING', message: 'item id is required.' })
    else if (seenItemIds.has(id)) errors.push({ field: `items[${i}].id`, code: 'DUPLICATE', message: `duplicate item id "${id}".` })
    else seenItemIds.add(id)

    if (!quote) {
      errors.push({ field: `items[${i}].quote`, code: 'MISSING', message: 'item quote is required.' })
    } else if (normUser) {
      const qNorm = normTextForQuote(quote)
      if (qNorm.length >= 2 && !normUser.includes(qNorm)) {
        errors.push({ field: `items[${i}].quote`, code: 'UNGROUNDED_QUOTE', message: `quote "${quote}" could not be matched in user input.` })
      }
    }
    if (!expect) errors.push({ field: `items[${i}].expect`, code: 'MISSING', message: 'item expect is required.' })
    if (!judgment && itemChecks.length === 0 && (!hasJudgment || typeof it.judgment === 'boolean')) {
      errors.push({ field: `items[${i}].checks`, code: 'MISSING', message: `item "${id || i}" needs at least one check id or judgment: true.` })
    }
    for (const cid of itemChecks) {
      if (!checkMap.has(cid)) {
        errors.push({ field: `items[${i}].checks`, code: 'UNKNOWN_REF', message: `item "${id || i}" references unknown check "${cid}".` })
      }
    }

    items.push({
      id,
      quote,
      expect,
      checks: itemChecks,
      judgment,
      ...(deliverAt ? { deliverAt } : {}),
    })
  }

  const writeTargets = Array.isArray(args?.writeTargets)
    ? [...new Set(args.writeTargets.map(normRelPath).filter(Boolean))]
    : []
  const findings = rawFindings.slice(0, MAX_CONTRACT_FINDINGS).map((f) => ({
    path: normRelPath(f?.path || ''),
    note: typeof f?.note === 'string' ? f.note.trim() : '',
  })).filter((f) => f.path || f.note)

  const replanIf = Array.isArray(args?.replanIf)
    ? args.replanIf.map((r) => String(r || '').trim()).filter(Boolean)
    : []
  const verifyCommand = typeof args?.verifyCommand === 'string' ? args.verifyCommand.trim() : ''
  const rawReview = typeof args?.review === 'string' ? args.review.trim().toLowerCase() : 'auto'
  const prevStickyRequired = existingContract?.reviewHint === 'required'
  const reviewHint = prevStickyRequired ? 'required' : (rawReview === 'required' || rawReview === 'skip' ? rawReview : 'auto')

  if (errors.length > 0) {
    return { ok: false, errors, contract: null }
  }

  const nextRev = (existingContract?.contractRev || 0) + 1
  return {
    ok: true,
    errors: [],
    contract: {
      taskId: existingContract?.taskId || `task-${Date.now()}`,
      generation: (existingContract?.generation || 0) + 1,
      contractRev: nextRev,
      workRev: existingContract?.workRev || 0,
      plan,
      summary: (typeof args?.summary === 'string' && args.summary.trim()) || plan.slice(0, 72),
      writeTargets,
      findings,
      items,
      checks,
      verifyCommand: verifyCommand || null,
      replanIf,
      reviewHint,
    },
  }
}

/**
 * Summarize bound vs unbound checks after `submit` so the Executor knows whether `bind` is needed.
 */
export function formatContractSubmitGuidance(contract) {
  const checks = Array.isArray(contract?.checks) ? contract.checks : []
  const bound = checks.filter((c) => c?.bound && c?.command)
  const unbound = checks.filter((c) => !(c?.bound && c?.command))
  const boundSummary = bound.map((c) => `${c.id}="${c.command}"`).join(', ')
  if (unbound.length === 0) {
    return `All checks already bound (${boundSummary || 'none'}) — do NOT call bind or review; apply edits, run checks verbatim, and conclude directly.`
  }
  const unboundIds = unbound.map((c) => c.id).join(', ')
  return `Unbound check(s) (${unboundIds}): call ${CONTRACT_TOOL}({ action: "bind", taskId: "${contract.taskId}", contractRev: ${contract.contractRev}, bindings: [{ id: "${unbound[0].id}", command: "<cmd>" }] }) before running them${boundSummary ? `; already bound (skip bind): ${boundSummary}` : ''}. Do NOT call review.`
}

/**
 * Executor binds missing check details (`command`, `cwd`, `artifact`, `assertions`) BEFORE execution.
 * Rejects unauthorized callers, stale revisions, downgrades, or attempts to set check status.
 * Idempotently accepts re-binding an already-bound check to the exact same command/scope.
 */
export function applyContractBind(contract, args, { callerRole, taskId, contractRev } = {}) {
  if (!contract) return { ok: false, error: 'No active contract to bind.' }
  if (callerRole !== 'executor' && callerRole !== 'planner_self') {
    return { ok: false, error: `Only the active Executor owner may call bind (callerRole=${callerRole || 'unknown'}).` }
  }
  if (taskId && taskId !== contract.taskId) {
    return { ok: false, error: `Task ID mismatch (expected ${contract.taskId}, got ${taskId}).` }
  }
  if (typeof contractRev === 'number' && contractRev !== contract.contractRev) {
    return { ok: false, error: `Stale contractRev ${contractRev} (current ${contract.contractRev}).` }
  }
  if (args?.status || args?.passed || args?.removeItems || args?.downgrade) {
    return { ok: false, error: 'bind cannot set check status, pass state, or remove/downgrade requirements.' }
  }
  const singleId = args?.checkId ?? args?.id
  const bindings = Array.isArray(args?.bindings)
    ? args.bindings
    : (singleId ? [{ id: singleId, command: args.command, cwd: args.cwd, artifact: args.artifact, assertions: args.assertions }] : [])
  const unboundIds = (contract.checks || []).filter((c) => !(c?.bound && c?.command)).map((c) => c.id)
  if (bindings.length === 0) {
    if (unboundIds.length === 0) {
      return { ok: false, error: 'All checks are already bound (no bind call needed — run the bound check command(s) and conclude directly).' }
    }
    return {
      ok: false,
      error: `bind requires bindings[] or checkId + command. Unbound check(s): ${unboundIds.join(', ')}. Example: { action: "bind", taskId: "${contract.taskId}", contractRev: ${contract.contractRev}, bindings: [{ id: "${unboundIds[0]}", command: "<cmd>" }] }.`,
    }
  }

  const checkMap = new Map(contract.checks.map((c) => [c.id, { ...c }]))
  const boundIds = []
  const alreadyBoundIds = []
  for (const b of bindings) {
    const cid = typeof (b?.id ?? b?.checkId) === 'string' ? (b?.id ?? b?.checkId).trim() : ''
    const target = checkMap.get(cid)
    if (!target) return { ok: false, error: `Unknown check "${cid}" in contract.` }
    const cmd = typeof b?.command === 'string' ? b.command.trim() : ''
    if (target.bound && target.command) {
      const sameCommand = cmd === target.command.trim()
      const sameCwd = !(typeof b?.cwd === 'string' && b.cwd.trim()) || b.cwd.trim() === (target.cwd || '')
      const sameArtifact = !(typeof b?.artifact === 'string' && b.artifact.trim()) || b.artifact.trim() === (target.artifact || '')
      const sameAssertions = !Array.isArray(b?.assertions)
        || JSON.stringify(b.assertions.map((a) => String(a || '').trim()).filter(Boolean)) === JSON.stringify(target.assertions || [])
      if (sameCommand && sameCwd && sameArtifact && sameAssertions) {
        alreadyBoundIds.push(cid)
        continue
      }
      return { ok: false, error: `Check "${cid}" is already bound to "${target.command}"; cannot rebind mid-task.` }
    }
    if (!cmd) return { ok: false, error: `Check "${cid}" binding requires a non-empty command.` }
    target.command = cmd
    if (typeof b?.cwd === 'string' && b.cwd.trim()) target.cwd = b.cwd.trim()
    if (typeof b?.artifact === 'string' && b.artifact.trim()) target.artifact = b.artifact.trim()
    if (Array.isArray(b?.assertions)) target.assertions = b.assertions.map((a) => String(a || '').trim()).filter(Boolean)
    target.bound = true
    checkMap.set(cid, target)
    boundIds.push(cid)
  }

  return {
    ok: true,
    boundIds,
    alreadyBoundIds,
    alreadyBound: boundIds.length === 0 && alreadyBoundIds.length > 0,
    contract: {
      ...contract,
      checks: contract.checks.map((c) => checkMap.get(c.id)),
    },
  }
}

/**
 * Authorized Reviewer records a read-only verdict for the current `(contractRev, workRev)`.
 */
export function applyContractReview(contract, args, { callerRole, taskId, contractRev, workRev } = {}) {
  if (!contract) return { ok: false, error: 'No active contract to review.' }
  if (callerRole !== 'reviewer' && callerRole !== 'planner') {
    return { ok: false, error: `Only authorized Reviewer or Planner may submit review verdict (callerRole=${callerRole || 'unknown'}). As Executor, do NOT call review — run the bound check(s) and conclude directly.` }
  }
  if (typeof taskId !== 'string' || !taskId.trim() || taskId !== contract.taskId) {
    return { ok: false, error: `Task ID mismatch or missing (expected ${contract.taskId}, got ${taskId || 'none'}).` }
  }
  if (typeof contractRev !== 'number' || contractRev !== contract.contractRev) {
    return { ok: false, error: `Stale or missing contractRev ${contractRev} (current ${contract.contractRev}).` }
  }
  if (typeof workRev !== 'number' || workRev !== contract.workRev) {
    return { ok: false, error: `Stale or missing workRev ${workRev} (current ${contract.workRev}); cannot approve without exact workRev.` }
  }
  const verdict = typeof args?.verdict === 'string' ? args.verdict.trim().toLowerCase() : ''
  if (verdict !== 'approved' && verdict !== 'changes_requested') {
    return { ok: false, error: 'review requires verdict: "approved" or "changes_requested".' }
  }
  const issueIds = Array.isArray(args?.issueIds) ? args.issueIds.map((x) => String(x || '').trim()).filter(Boolean) : []
  if (verdict === 'changes_requested' && issueIds.length === 0) {
    return { ok: false, error: 'changes_requested requires non-empty issueIds.' }
  }
  return {
    ok: true,
    reviewRecord: {
      verdict,
      issueIds,
      summary: typeof args?.summary === 'string' ? args.summary.trim() : '',
      contractRev: contract.contractRev,
      workRev: contract.workRev,
      ts: Date.now(),
    },
  }
}
