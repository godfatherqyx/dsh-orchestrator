import { dirname, posix } from 'node:path'
import { trimShellSpaces, validateContractVerifyCommand } from './protocol.js'

export const CONTRACT_TOOL = 'orchestrator_contract'
export const VERIFY_BY_MODES = Object.freeze(['machine', 'reviewer', 'human'])
export const MAX_CONTRACT_ITEMS = 8
export const MAX_CONTRACT_FINDINGS = 12
export const MAX_ESCALATE_TARGETS = 12
export const MAX_ESCALATE_OPTIONS = 6

function sanitizeEscalationLine(s, maxLen = 180) {
  return String(s || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\[orchestrator:/gi, '[orchestrator ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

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

/** Normalize an effective check working directory; omitted/empty defaults to repo root `.`. */
export function normalizeEffectiveCheckCwd(rawCwd) {
  if (typeof rawCwd !== 'string') return '.'
  const trimmed = rawCwd.trim()
  return trimmed || '.'
}

/** Return true when `executionMode` supports `contractMode: "on"`. */
export function isContractExecutionModeSupported(executionMode) {
  return ['auto', 'inline'].includes(executionMode || 'auto')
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
  if (!isContractExecutionModeSupported(effective?.executionMode)) reasons.push('fixed_execution_mode')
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
  executionMode = 'auto',
} = {}) {
  if (executionMode === 'inline') {
    return { owner: 'inline', reasonCodes: ['explicit_inline_execution_mode'] }
  }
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
export function validateContractSubmit(args, { userText = '', existingContract = null, hasPriorWrites = false } = {}) {
  const errors = []
  const plan = typeof args?.plan === 'string' ? args.plan.trim() : ''
  if (!plan) errors.push({ field: 'plan', code: 'MISSING', message: 'plan is required and must be non-empty.' })

  const rawFindings = Array.isArray(args?.findings) ? args.findings : []
  if (rawFindings.length > MAX_CONTRACT_FINDINGS) {
    errors.push({
      field: 'findings',
      code: 'OVER_LIMIT',
      message: `findings has ${rawFindings.length} entries (max ${MAX_CONTRACT_FINDINGS}); include only delta facts affecting the next step.`,
    })
  }

  const rawChecksInput = Array.isArray(args?.checks) ? args.checks : []
  const rawVerifyInput = Array.isArray(args?.verify) ? args.verify : []
  if (args?.verify !== undefined && !Array.isArray(args.verify)) {
    errors.push({ field: 'verify', code: 'INVALID_TYPE', message: 'verify must be an array of command strings or check objects.' })
  }
  const explicitIds = new Set(
    rawChecksInput
      .map((c) => (c && typeof c === 'object' && typeof c.id === 'string' ? c.id.trim() : ''))
      .filter(Boolean),
  )
  let autoVerifySeq = 1
  const nextAutoCheckId = () => {
    let candidate = `v${autoVerifySeq++}`
    while (explicitIds.has(candidate)) candidate = `v${autoVerifySeq++}`
    explicitIds.add(candidate)
    return candidate
  }
  const expandedVerify = []
  for (let i = 0; i < rawVerifyInput.length; i += 1) {
    const v = rawVerifyInput[i]
    if (typeof v === 'string') {
      const cmd = trimShellSpaces(v)
      if (!cmd) {
        errors.push({ field: `verify[${i}]`, code: 'MISSING', message: 'verify command string must be non-empty.' })
        continue
      }
      expandedVerify.push({ id: nextAutoCheckId(), when: 'after', command: cmd })
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const vid = (typeof v.id === 'string' && v.id.trim()) || nextAutoCheckId()
      explicitIds.add(vid)
      const cmd = typeof v.command === 'string' ? v.command : (typeof v.cmd === 'string' ? v.cmd : '')
      expandedVerify.push({ ...v, id: vid, command: cmd })
    } else {
      errors.push({ field: `verify[${i}]`, code: 'INVALID', message: 'verify entry must be a command string or check object.' })
    }
  }
  const rawChecks = [...rawChecksInput, ...expandedVerify]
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
    const command = typeof c.command === 'string' ? trimShellSpaces(c.command) : ''
    if (command) {
      const cmdCheck = validateContractVerifyCommand(command)
      if (!cmdCheck.ok) {
        errors.push({
          field: `checks.${id}`,
          code: 'UNSUPPORTED_COMMAND',
          message: `Check "${id}": ${cmdCheck.reason}. ${cmdCheck.hint}`,
        })
      }
    }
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

  let rawItems
  if (args?.items !== undefined) {
    rawItems = Array.isArray(args.items) ? args.items : []
    if (rawItems.length === 0) {
      errors.push({ field: 'items', code: 'MISSING', message: 'items must be a non-empty array of user requirements.' })
    } else if (rawItems.length > MAX_CONTRACT_ITEMS) {
      errors.push({
        field: 'items',
        code: 'OVER_LIMIT',
        message: `items has ${rawItems.length} entries (max ${MAX_CONTRACT_ITEMS}); do not truncate—confirm phased delivery or use legacy compatibility path.`,
      })
    }
  } else {
    const hasAfterCheck = checks.some((c) => c.when !== 'before')
    const compactQuote = String(userText || '').trim().replace(/\s+/g, ' ').slice(0, 120) || plan.slice(0, 120)
    const allCheckIds = checks.map((c) => c.id)
    if (args?.criteria !== undefined) {
      const rawCriteria = Array.isArray(args.criteria) ? args.criteria : []
      if (rawCriteria.length === 0) {
        errors.push({ field: 'criteria', code: 'MISSING', message: 'criteria must be a non-empty array when provided.' })
        rawItems = []
      } else if (rawCriteria.length > MAX_CONTRACT_ITEMS) {
        errors.push({
          field: 'criteria',
          code: 'OVER_LIMIT',
          message: `criteria has ${rawCriteria.length} entries (max ${MAX_CONTRACT_ITEMS}).`,
        })
        rawItems = []
      } else {
        rawItems = rawCriteria.map((cr, idx) => {
          if (typeof cr === 'string') {
            return {
              id: `req-${idx + 1}`,
              quote: compactQuote,
              expect: cr.trim(),
              verifyBy: 'machine',
              checks: [...allCheckIds],
              judgment: false,
            }
          }
          if (cr && typeof cr === 'object') {
            const crHasVerifyBy = cr.verifyBy !== undefined
            const crNormVerifyBy = typeof cr.verifyBy === 'string' ? cr.verifyBy.trim().toLowerCase() : null
            const isMachine = !crHasVerifyBy || crNormVerifyBy === 'machine'
            const linked = Array.isArray(cr.checks) && cr.checks.length > 0 ? cr.checks : (isMachine ? [...allCheckIds] : [])
            return {
              id: (typeof cr.id === 'string' && cr.id.trim()) || `req-${idx + 1}`,
              quote: (typeof cr.quote === 'string' && cr.quote.trim()) || compactQuote,
              expect: typeof cr.expect === 'string' ? cr.expect.trim() : '',
              checks: linked,
              ...(crHasVerifyBy ? { verifyBy: cr.verifyBy } : {}),
              ...(cr.judgment !== undefined ? { judgment: cr.judgment } : (!crHasVerifyBy ? { judgment: false } : {})),
              ...(cr.deliverAt ? { deliverAt: cr.deliverAt } : {}),
            }
          }
          return null
        })
        const needsAfterCheck = rawItems.some((it) => it && (it.verifyBy === undefined || (typeof it.verifyBy === 'string' && it.verifyBy.trim().toLowerCase() === 'machine'))) || checks.length > 0
        if (needsAfterCheck && (checks.length === 0 || !hasAfterCheck)) {
          errors.push({
            field: 'verify',
            code: 'MISSING',
            message: 'Compact submit requires at least one post-edit ("after") check in verify[] (or explicit items[] with checks/judgment: true); cannot auto-pass missing criteria.',
          })
        }
      }
    } else if (allCheckIds.length > 0 && hasAfterCheck) {
      const compactExpect = (typeof args?.summary === 'string' && args.summary.trim()) || plan.slice(0, 120)
      rawItems = [{
        id: 'req-1',
        quote: compactQuote,
        expect: compactExpect,
        checks: allCheckIds,
        verifyBy: 'machine',
        judgment: false,
      }]
    } else {
      errors.push({
        field: 'verify',
        code: 'MISSING',
        message: 'Compact submit requires at least one post-edit ("after") check in verify[] (or explicit items[] with checks/judgment: true); cannot auto-pass missing criteria.',
      })
      rawItems = []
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
    const judgmentValid = !hasJudgment || typeof it.judgment === 'boolean'
    if (hasJudgment && !judgmentValid) {
      errors.push({
        field: `items[${i}].judgment`,
        code: 'INVALID_TYPE',
        message: `item "${id || i}" judgment must be a boolean (true or false), got ${typeof it.judgment}. Example: { id: "${id || 'it-1'}", quote: "...", expect: "...", checks: ["chk-1"] } or { id: "${id || 'it-1'}", quote: "...", expect: "...", judgment: true }.`,
      })
    }
    const hasVerifyBy = it.verifyBy !== undefined
    const rawVerifyBy = typeof it.verifyBy === 'string' ? it.verifyBy.trim().toLowerCase() : ''
    const verifyByValid = !hasVerifyBy || VERIFY_BY_MODES.includes(rawVerifyBy)
    if (hasVerifyBy && !verifyByValid) {
      errors.push({
        field: `items[${i}].verifyBy`,
        code: 'INVALID_VALUE',
        message: `item "${id || i}" verifyBy must be "machine", "reviewer", or "human".`,
      })
    }
    if (hasVerifyBy && verifyByValid && hasJudgment && judgmentValid) {
      if (rawVerifyBy === 'machine' && it.judgment === true) {
        errors.push({
          field: `items[${i}].verifyBy`,
          code: 'CONFLICT',
          message: `item "${id || i}" cannot combine verifyBy: "machine" with judgment: true.`,
        })
      } else if (rawVerifyBy === 'reviewer' && it.judgment === true) {
        errors.push({
          field: `items[${i}].verifyBy`,
          code: 'CONFLICT',
          message: `item "${id || i}" cannot combine verifyBy: "reviewer" with judgment: true.`,
        })
      } else if (rawVerifyBy === 'human' && it.judgment === false) {
        errors.push({
          field: `items[${i}].verifyBy`,
          code: 'CONFLICT',
          message: `item "${id || i}" cannot combine verifyBy: "human" with judgment: false.`,
        })
      }
    }
    const verifyBy = hasVerifyBy && verifyByValid ? rawVerifyBy : (it.judgment === true ? 'human' : 'machine')
    const judgment = verifyBy === 'human'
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
    if (verifyBy === 'machine' && itemChecks.length === 0 && judgmentValid && verifyByValid) {
      errors.push({ field: `items[${i}].checks`, code: 'MISSING', message: `item "${id || i}" needs at least one check id or judgment: true (or verifyBy: "reviewer" / "human").` })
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
      verifyBy,
      judgment,
      ...(deliverAt ? { deliverAt } : {}),
    })
  }

  const referencedChecks = new Set(items.flatMap((it) => it.checks || []))
  for (const c of checks) {
    if (c.when !== 'before' && !referencedChecks.has(c.id)) {
      errors.push({
        field: `checks.${c.id}`,
        code: 'UNREFERENCED_CHECK',
        message: `after check "${c.id}" must be referenced by at least one item in items[].`,
      })
    }
  }

  const rawTargetsInput = [
    ...(Array.isArray(args?.writeTargets) ? args.writeTargets : []),
    ...(Array.isArray(args?.targets) ? args.targets : []),
  ]
  const writeTargets = [...new Set(rawTargetsInput.map(normRelPath).filter(Boolean))]
  const isMutatingTask = writeTargets.length > 0 || Boolean(hasPriorWrites) || (Number(existingContract?.workRev) > 0)
  if (isMutatingTask) {
    for (const it of items) {
      if (it.verifyBy !== 'machine') continue
      const hasPostEditCheck = (it.checks || []).some((cid) => checkMap.get(cid)?.when !== 'before')
      if (!hasPostEditCheck) {
        errors.push({
          field: `items.${it.id}.checks`,
          code: 'BEFORE_ONLY_ON_WRITE_TASK',
          message: `Machine-verified item "${it.id}" on a mutating task only references pre-edit ("before") check(s); add at least one post-edit ("after") check verifying the final delivered state (use compareTo to retain baseline comparison), or use verifyBy: "reviewer" / "human" where appropriate.`,
        })
      }
    }
  }
  const findings = rawFindings.slice(0, MAX_CONTRACT_FINDINGS).map((f) => ({
    path: normRelPath(f?.path || ''),
    note: typeof f?.note === 'string' ? f.note.trim() : '',
  })).filter((f) => f.path || f.note)

  const replanIf = Array.isArray(args?.replanIf)
    ? args.replanIf.map((r) => String(r || '').trim()).filter(Boolean)
    : []
  const verifyCommand = typeof args?.verifyCommand === 'string' ? trimShellSpaces(args.verifyCommand) : ''
  if (verifyCommand) {
    const vcCheck = validateContractVerifyCommand(verifyCommand)
    if (!vcCheck.ok) {
      errors.push({
        field: 'verifyCommand',
        code: 'UNSUPPORTED_COMMAND',
        message: `verifyCommand: ${vcCheck.reason}. ${vcCheck.hint}`,
      })
    }
  }
  const rawReview = typeof args?.review === 'string' ? args.review.trim().toLowerCase() : 'auto'
  const prevStickyRequired = existingContract?.reviewHint === 'required'
  const reviewHint = prevStickyRequired ? 'required' : (rawReview === 'required' || rawReview === 'skip' ? rawReview : 'auto')

  if (existingContract) {
    if (args?.taskId !== undefined) {
      const tid = typeof args.taskId === 'string' ? args.taskId.trim() : ''
      if (!tid || tid !== existingContract.taskId) {
        errors.push({
          field: 'taskId',
          code: 'TASK_ID_MISMATCH',
          message: `taskId mismatch (expected ${existingContract.taskId}, got ${tid || 'empty'}).`,
        })
      }
    }
    if (args?.contractRev !== undefined) {
      if (typeof args.contractRev !== 'number' || args.contractRev !== existingContract.contractRev) {
        errors.push({
          field: 'contractRev',
          code: 'STALE_REVISION',
          message: `Stale contractRev ${args.contractRev} (current ${existingContract.contractRev}).`,
        })
      }
    }
  }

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
  if (checks.length === 0) {
    // Even a reviewer-only contract can require read-only investigation.
    const textCandidate = Array.isArray(contract?.checks) && !contract.verifyCommand
      && Array.isArray(contract.writeTargets) && contract.writeTargets.length === 0
      && !contract.requestedArtifacts?.any && Array.isArray(contract.items) && contract.items.length > 0
      && contract.items.every((it) => it?.verifyBy === 'reviewer' && !it.judgment && !it.deliverAt && !it.checks?.length)
    if (textCandidate) {
      return 'Executor: For a text-only task requiring no investigation, reply with only the requested text and stop. No tool calls to finish. Never self-review. The host handles any handback.'
    }
    return 'No item checks to bind. Complete the assigned work, including any required edits and regression check. Reply and stop; never self-review. The host handles any handback.'
  }
  const bound = checks.filter((c) => c?.bound && c?.command)
  const unbound = checks.filter((c) => !(c?.bound && c?.command))
  const boundSummary = bound.map((c) => `${c.id}="${c.command}"`).join(', ')
  if (unbound.length === 0) {
    return `All checks already bound (${boundSummary || 'none'}) — do NOT call bind or review; apply any required edits, run checks verbatim, and conclude directly.`
  }
  const unboundIds = unbound.map((c) => c.id).join(', ')
  return `Unbound check(s) (${unboundIds}): call ${CONTRACT_TOOL}({ action: "bind", bindings: [{ id: "${unbound[0].id}", command: "<cmd>" }] }) before running them${boundSummary ? `; already bound (skip bind): ${boundSummary}` : ''}. Do NOT call review.`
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
      return { ok: false, error: 'All checks are already bound (no bind call needed — complete the work and any required checks, then conclude directly).' }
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
    const cmd = typeof b?.command === 'string' ? trimShellSpaces(b.command) : ''
    if (target.bound && target.command) {
      const sameCommand = cmd === trimShellSpaces(target.command)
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
    const cmdCheck = validateContractVerifyCommand(cmd)
    if (!cmdCheck.ok) {
      return { ok: false, error: `Check "${cid}": ${cmdCheck.reason}. ${cmdCheck.hint}` }
    }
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
    return { ok: false, error: `Only authorized Reviewer or Planner may submit review verdict (callerRole=${callerRole || 'unknown'}). As Executor, do NOT call review — complete the work and any required checks, then reply and stop.` }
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

/**
 * Validate an active Execution owner's controlled escalation back to read-only Planner.
 */
export function validateContractEscalate(contract, args, { callerRole, taskId, contractRev, workRev } = {}) {
  if (!contract) return { ok: false, error: 'No active contract to escalate.' }
  if (callerRole !== 'executor' && callerRole !== 'planner_self') {
    return { ok: false, error: `Only the active Executor owner may call escalate (callerRole=${callerRole || 'unknown'}).` }
  }
  if (taskId !== undefined) {
    const tid = typeof taskId === 'string' ? taskId.trim() : ''
    if (!tid || tid !== contract.taskId) {
      return { ok: false, error: `Task ID mismatch (expected ${contract.taskId}, got ${tid || 'empty'}).` }
    }
  }
  if (contractRev !== undefined && (typeof contractRev !== 'number' || contractRev !== contract.contractRev)) {
    return { ok: false, error: `Stale contractRev ${contractRev} (current ${contract.contractRev}).` }
  }
  if (workRev !== undefined && (typeof workRev !== 'number' || workRev !== contract.workRev)) {
    return { ok: false, error: `Stale workRev ${workRev} (current ${contract.workRev}).` }
  }
  const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
  const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
  if (!reason) return { ok: false, error: 'escalate requires a non-empty reason.' }
  if (!summary) return { ok: false, error: 'escalate requires a non-empty summary.' }
  const reasonCode = reason
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40) || 'executor_escalated'
  const proposedTargets = Array.isArray(args?.proposedTargets)
    ? [...new Set(args.proposedTargets.map(normRelPath).filter(Boolean))].slice(0, MAX_ESCALATE_TARGETS)
    : []
  const options = Array.isArray(args?.options)
    ? args.options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, MAX_ESCALATE_OPTIONS)
    : []
  return {
    ok: true,
    escalation: {
      reason,
      reasonCode,
      summary,
      proposedTargets,
      options,
    },
  }
}

/**
 * Format a factual read-only escalation packet for the Planner.
 */
export function formatContractEscalationPacket({
  contract,
  escalation,
  modifiedFiles = [],
  checks = [],
  regressionStatus = 'none',
  remainingEscalate = 0,
  pendingActionId = null,
} = {}) {
  const safeReason = sanitizeEscalationLine(escalation?.reason || escalation?.reasonCode || 'executor_escalated', 100)
  const safeSummary = sanitizeEscalationLine(escalation?.summary || '', 220)
  const modList = Array.isArray(modifiedFiles) && modifiedFiles.length > 0 ? modifiedFiles.join(', ') : '(none)'
  const declaredList = Array.isArray(contract?.writeTargets) && contract.writeTargets.length > 0
    ? contract.writeTargets.join(', ')
    : '(none)'
  const checkParts = (Array.isArray(checks) ? checks : []).map((c) => {
    const detail = c.reason || c.execCategory || ''
    return `${c.id}=${c.status}${detail ? `(${detail})` : ''}`
  })
  const lines = [
    `taskId=${contract?.taskId || ''} contractRev=${contract?.contractRev ?? 0} workRev=${contract?.workRev ?? 0} owner=${contract?.owner || 'inline'} reason=${safeReason} remainingEscalate=${remainingEscalate}${pendingActionId ? ` pendingActionId=${pendingActionId}` : ''}`,
    `Summary: ${safeSummary}`,
    `Declared writeTargets: ${declaredList}`,
  ]
  if (Array.isArray(escalation?.proposedTargets) && escalation.proposedTargets.length > 0) {
    lines.push(`Proposed targets: ${escalation.proposedTargets.join(', ')}`)
  }
  if (Array.isArray(escalation?.options) && escalation.options.length > 0) {
    lines.push(`Options: ${escalation.options.map((o, i) => `${i + 1}) ${sanitizeEscalationLine(o, 120)}`).join('; ')}`)
  }
  lines.push(`Modified files so far: ${modList}`)
  lines.push(`Check statuses: ${checkParts.join(', ') || '(none)'}; regression=${regressionStatus || 'none'}`)
  lines.push(
    `Next (read-only Planner): call ${CONTRACT_TOOL}({ action: "submit", plan, targets, verify, ... }) to issue a revised contract (taskId/contractRev are controller-bound), or conclude directly to pause/ask the user.`,
  )
  return lines.join('\n')
}
