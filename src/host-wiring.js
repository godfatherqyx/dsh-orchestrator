/**
 * Host lifecycle & tool wiring for OrchestratorService, extracted so both index.js
 * and FakeCordisHost contract tests execute the exact same hook/event/tool logic.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import { handleOrchestratorCommand } from './commands.js'
import { isArtifactPathRequested, IsolationRootError, scanFilesystemArtifactDigests } from './artifact-isolation.js'
import { CONTRACT_TOOL } from './contract.js'
import { bindCreateOnly } from './create-only.js'
import { calculateStepsCostExact } from './pricing.js'
import { HANDBACK_TOOL, HANDOFF_TOOL, SHELL_TOOLS } from './protocol.js'
import { createStrictSurface } from './strict-surface.js'
import { bindStrictTurn } from './strict-turn.js'
import { isValidSessionId } from './storage.js'
import { deriveSessionStopConfirmed } from './quota-store.js'
import { aggregateSessionTelemetry } from './telemetry.js'

export function createSessionUsdReader({ telemetry, store, getRuntimeCosts = null, canAccessSession = () => true }) {
  const readExact = (sessionId) => {
    try {
      let entries = null
      if (typeof telemetry?.getCumulativeUsageEntries === 'function') {
        const cum = telemetry.getCumulativeUsageEntries(sessionId, { canAccessSession, enforceFullTree: true })
        if (cum?.incomplete) {
          return { ok: false, usdPico: null, usd: null, usdDecimal: null, error: 'cumulative_history_incomplete' }
        }
        entries = Array.isArray(cum?.entries) ? cum.entries : []
      } else {
        const agg = aggregateSessionTelemetry(telemetry, sessionId, { canAccessSession })
        entries = Array.isArray(agg?.steps) ? agg.steps : []
      }
      if (entries.length === 0) {
        return { ok: true, usdPico: 0n, usd: 0, usdDecimal: '0' }
      }
      const runtimeCosts = typeof getRuntimeCosts === 'function' ? (getRuntimeCosts() || {}) : {}
      const exactCost = calculateStepsCostExact(entries, store.getPricingOverrides(), runtimeCosts)
      if (!exactCost.exact || typeof exactCost.totalUsdPico !== 'bigint' || (Array.isArray(exactCost.dto.unpricedModels) && exactCost.dto.unpricedModels.length > 0)) {
        return { ok: false, usdPico: null, usd: null, usdDecimal: null, error: exactCost.exactErrors?.[0] || 'unpriced_or_inexact' }
      }
      return { ok: true, usdPico: exactCost.totalUsdPico, usd: exactCost.dto.totalUsd, usdDecimal: exactCost.totalUsdDecimal }
    } catch {
      return { ok: false, usdPico: null, usd: null, usdDecimal: null, error: 'telemetry_read_failed' }
    }
  }
  const reader = (sessionId) => {
    const res = readExact(sessionId)
    return res.ok && Number.isFinite(res.usd) ? res.usd : null
  }
  reader.readExact = readExact
  return reader
}

export function createSessionAccessCheck(ctx, invocation = undefined) {
  return (sessionId) => {
    try {
      if (invocation !== undefined) {
        // RemoteAccess treats a missing invocation as trusted local code. Never
        // downgrade a Remote call to that branch, even after an async wait.
        if (ctx.invocation !== invocation || !invocation.peer?.principal?.kind) return false
        return ctx.remoteAccess?.allows({ kind: 'session', id: sessionId }) === true
      }
      const ra = typeof ctx.get === 'function' ? ctx.get('remoteAccess') : undefined
      // Local-only hosts may not provide the service. A present but broken
      // policy, including a non-boolean decision, must never become a grant.
      if (ra == null) return true
      return typeof ra.allows === 'function' && ra.allows({ kind: 'session', id: sessionId }) === true
    } catch {
      ctx.logger?.warn?.('[dsh-orchestrator] session authorization unavailable; denying access')
      return false
    }
  }
}

export function buildToolDefinitions({ controller }) {
  const handoffToolDef = {
    name: HANDOFF_TOOL,
    description:
      'Planning or Final Review phase only. Submit a concise plan or targeted fix instructions (short bullets for small tasks, or structured milestone spec with target files/contracts/verify cmds; never paste full source files) and hand execution to the Executor.',
    parameters: {
      summary: {
        type: 'string',
        description: 'Short 3-8 word summary of the execution plan.',
      },
      plan: {
        type: 'string',
        required: true,
        description: 'Concise bullets for small tasks or structured milestone spec (never paste full function bodies—leave coding and builds to the Executor). For mode: "self", pass ONLY a 1–3 line scope note.',
      },
      targetFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional list of target file paths the Executor should read/modify.',
      },
      verifyCommand: {
        type: 'string',
        description: 'Optional real executable shell command to verify completion (e.g. "npm test && npm run build"). Put qualitative/visual acceptance criteria in plan, not verifyCommand.',
      },
      replanIf: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit triggers requiring Executor to hand control back to Planner.',
      },
      review: {
        type: 'string',
        enum: ['auto', 'required', 'skip'],
        description: 'Optional final-review hint when finalReview is smart: "required", "skip", or "auto" (default).',
      },
      mode: {
        type: 'string',
        enum: ['auto', 'inline', 'isolated', 'self'],
        description: 'Execution mode: "auto" (default: inline for <=4 files/compact scope, isolated for >=5 files/large plan/high context), "inline" (same session, <=4 files/<=15 steps), "isolated" (clean spawn Worker, <=6 files/<=30 steps per wave), or "self" (Planner handles this turn directly for subjective aesthetic/UI taste, creative copy, exploratory design, or tiny <=5-file tweaks).',
      },
      resumeWorkerId: {
        type: 'string',
        description: 'Optional workerId from an earlier Isolated Worker in this session to send follow-up fixes reusing its warm cache.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          handedOff: { type: 'boolean', required: true },
          executor: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          targetFiles: { type: 'array', items: { type: 'string' } },
          verifyCommand: { type: 'string' },
          replanIf: { type: 'array', items: { type: 'string' } },
          review: { type: 'string' },
          mode: { type: 'string' },
          workerId: { type: 'string' },
          workerName: { type: 'string' },
          resumed: { type: 'boolean' },
          superseded: { type: 'boolean' },
          fallbackReason: { type: 'string' },
          advisory: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (args, res) => {
        const notice = text => [{ type: 'text', text: `${text} Do not resend automatically.` }]
        const uncertain = () => notice('Handoff outcome needs reconciliation.')
        if (!res || typeof res !== 'object' || Array.isArray(res)) return uncertain()
        const has = key => Object.hasOwn(res, key)
        if (['handedOff', 'executor', 'summary'].some(key => !has(key))) return uncertain()
        if (typeof res.handedOff !== 'boolean' || typeof res.executor !== 'string' || typeof res.summary !== 'string') return uncertain()
        if (['resumed', 'mode', 'workerId', 'advisory'].some(key => key in res && !has(key))) return uncertain()
        if (has('resumed') && typeof res.resumed !== 'boolean') return uncertain()
        const requested = typeof args?.resumeWorkerId === 'string' ? args.resumeWorkerId.trim() : ''
        if (!res.handedOff) {
          if (res.resumed === true) return uncertain()
          if (res.superseded === true) return notice('Worker activation was superseded by a newer turn. The child worker is tracked for conflict protection and needs reconciliation.')
          if (requested) return notice('Resume outcome needs reconciliation. Check the current session for worker activity and completion notices. A missing entry does not rule out delivery.')
          const ordinary = args && typeof args === 'object' && !Array.isArray(args)
            && Object.hasOwn(args, 'plan') && typeof args.plan === 'string' && args.plan.trim().length > 0
            && !('resumeWorkerId' in args) && !has('workerId') && !has('resumed')
            && (!('mode' in args) || ['auto', 'inline', 'isolated', 'self'].includes(args.mode))
          if (!ordinary) return uncertain()
          return [{ type: 'text', text: 'Handoff paused. Review the request and execution constraints before proceeding.' }]
        }
        if (res.mode === 'isolated' && (!has('workerId') || typeof res.workerId !== 'string'
          || !res.workerId.trim() || res.workerId.trim() !== res.workerId || has('error'))) return uncertain()
        if (res.resumed === true) {
          if (res.mode !== 'isolated' || has('fallbackReason') || (requested && requested !== res.workerId)) return uncertain()
          if (args?.resumeWorkerId !== undefined && typeof args.resumeWorkerId !== 'string') return uncertain()
          if (has('workerName') && typeof res.workerName !== 'string') return uncertain()
          // The old output shape conveys the presence of a note, not its category.
          if (has('advisory') && typeof res.advisory !== 'string') return uncertain()
          const warning = res.advisory?.trim() ? ' An additional advisory needs review.' : ''
          return notice(`Worker resume registered.${warning} Durability and completion are not confirmed. Use the completion notice to verify the result. End your turn without polling.`)
        }
        if (requested && !['self', 'isolated', 'inline'].includes(res.mode)) return uncertain()
        const extras = []
        if (Array.isArray(res.targetFiles) && res.targetFiles.length > 0) extras.push(`Target files: ${res.targetFiles.join(', ')}`)
        if (res.verifyCommand) extras.push(`Verify (run verbatim, no | tail/| head): ${res.verifyCommand}`)
        if (Array.isArray(res.replanIf) && res.replanIf.length > 0) extras.push(`Re-plan if: ${res.replanIf.join('; ')}`)
        if (res.review && res.review !== 'auto') extras.push(`Review: ${res.review}`)
        if (res.fallbackReason) extras.push(`Note: ${res.fallbackReason}`)
        if (res.advisory) extras.push(`Advisory: ${res.advisory}`)
        const extraText = extras.length > 0 ? `\n${extras.join('\n')}` : ''
        let text
        if (res.mode === 'self') {
          text = `[orchestrator: planner self-execute] Keeping this turn on Planner (${res.executor}): ${res.summary}.${extraText}\nFile tools (edit/write) and shell commands are UNLOCKED on Planner for THIS turn only (Read-Only Guard restores automatically on the next turn). Complete the task cleanly and verify real output.`
        } else if (res.mode === 'isolated') {
          text = `[orchestrator: isolated worker started] Delegated to isolated Worker ${res.workerId} (${res.executor}): ${res.summary}.${extraText}\nMain Planner stays in Planning phase (zero switch tax). Unless spawning another independent parallel Worker right now, END YOUR TURN immediately with a brief status line — do NOT call wait_agent, send_message, or bash to poll or micromanage the running Worker; DSH delivers the completion notice automatically.`
        } else {
          text = `[orchestrator: phase -> executing] YOU are now the Executor (${res.executor}) in this session (inline mode — no background Worker was spawned): ${res.summary}.${extraText}\nStart carrying out the plan directly in batches from the next step (do NOT call wait_agent). File tools (edit/write) are FULLY UNLOCKED — prefer edit/write over bash heredocs or inline python file-writing scripts. On passing all verification checks, conclude directly to the user without calling ${HANDBACK_TOOL}.`
        }
        return [{ type: 'text', text }]
      },
    },
    execute: (args, exec) => controller.executeHandoff(args, exec),
    presentCall: (args) => {
      const parts = [args.plan]
      if (Array.isArray(args.targetFiles) && args.targetFiles.length > 0) parts.push(`\nTarget files:\n${args.targetFiles.map((f) => `- ${f}`).join('\n')}`)
      if (args.verifyCommand) parts.push(`\nVerify: \`${args.verifyCommand}\``)
      if (Array.isArray(args.replanIf) && args.replanIf.length > 0) parts.push(`\nRe-plan if:\n${args.replanIf.map((r) => `- ${r}`).join('\n')}`)
      if (args.review && args.review !== 'auto') parts.push(`\nReview: \`${args.review}\``)
      return {
        card: 'generic',
        title: args.summary || 'Orchestrator Plan Handoff',
        kind: 'other',
        content: [{ type: 'text', text: parts.join('\n') }],
      }
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'Handoff to Executor',
      content: result.content,
    }),
  }

  const handbackToolDef = {
    name: HANDBACK_TOOL,
    description:
      'Execution or Direct Executor phase only. Hand control back (or escalate out of Direct mode) to the Planner model when verification fails twice, blocked by persistent errors, root cause is unclear, scope expands into cross-module design, or a Re-plan trigger fires.',
    parameters: {
      reason: {
        type: 'string',
        required: true,
        description: 'Why control is being handed back to the Planner.',
      },
      report: {
        type: 'string',
        required: true,
        description: 'Concise factual report: what succeeded, what failed or is ambiguous, exact errors/outputs, and options seen.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          handedBack: { type: 'boolean', required: true },
          planner: { type: 'string', required: true },
          reason: { type: 'string', required: true },
          report: { type: 'string', required: true },
          fromDirect: { type: 'boolean' },
          error: { type: 'string' },
        },
      },
      render: (_args, res) => [{
        type: 'text',
        text: !res.handedBack
          ? `Handback paused (${res.error || res.reason}); remaining in current phase.`
          : (res.fromDirect
            ? `[orchestrator: phase -> planning] [plan review] Direct Executor escalated to Planner (${res.planner}).\nReason: ${res.reason}\nReport:\n${res.report}`
            : `[orchestrator: phase -> planning] [plan review] Executor handed control back to Planner (${res.planner}).\nReason: ${res.reason}\nReport:\n${res.report}`),
      }],
    },
    execute: (args, exec) => controller.executeHandback(args, exec),
    presentCall: (args) => ({
      card: 'generic',
      title: `Handback: ${args.reason}`,
      kind: 'other',
      content: [{ type: 'text', text: args.report }],
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'Handback to Planner',
      content: result.content,
    }),
  }

  const contractParams = {
    action: {
      type: 'string',
      enum: ['submit', 'bind', 'escalate', 'review'],
      required: true,
      description: 'Action: submit (Planner), bind (Executor, unbound checks only), escalate (Executor, before OOB edits/blocker), or review (Reviewer/Planner only, never Executor).',
    },
    plan: { type: 'string', description: 'Concise milestone plan (submit).' },
    targets: { type: 'array', items: { type: 'string' }, description: 'Target file paths alias (compact submit).' },
    verify: {
      type: 'array',
      items: {
        oneOf: [
          { type: 'string' },
          { type: 'object', additionalProperties: true },
        ],
      },
      description: 'Executable verification command strings or check objects (compact submit).',
    },
    criteria: {
      type: 'array',
      items: {
        oneOf: [
          { type: 'string' },
          { type: 'object', additionalProperties: true },
        ],
      },
      description: 'Optional grounded criteria strings or {id?, quote?, expect, verifyBy?, checks?} objects (compact submit). Keep runnable tests/examples as verifyBy: "machine".',
    },
    summary: { type: 'string', description: 'Short 3-8 word summary.' },
    writeTargets: { type: 'array', items: { type: 'string' }, description: 'Target file paths (submit).' },
    findings: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'Delta findings [{path, note}] (max 12, submit).',
    },
    items: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'Grounded requirement items [{id, quote, expect, verifyBy?, checks?, judgment?, deliverAt?}] (max 8, submit). verifyBy: "machine" (default, requires checks: [checkId] matching checks[].id), "reviewer" (Reviewer/Planner judges quality; checks optional, never judgment: true), or "human" / judgment: true (user decision only). Keep runnable tests/examples machine-verified.',
    },
    checks: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'Verification checks [{id, when, command?, cwd?, artifact?, compareTo?, assertions?}] (submit; IDs referenced by items[].checks).',
    },
    verifyCommand: { type: 'string', description: 'Repo regression command (submit).' },
    replanIf: { type: 'array', items: { type: 'string' }, description: 'Escalation triggers (submit).' },
    review: { type: 'string', enum: ['auto', 'required', 'skip'], description: 'Final review hint (submit).' },
    taskId: { type: 'string', description: 'Optional contract taskId (controller-bound automatically).' },
    contractRev: { type: 'number', description: 'Optional contract revision (controller-bound automatically).' },
    workRev: { type: 'number', description: 'Optional work revision (controller-bound automatically).' },
    bindings: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Check bindings [{id, command, cwd?, artifact?, assertions?}] for unbound checks only (bind).' },
    id: { type: 'string', description: 'Single check ID shorthand (bind).' },
    command: { type: 'string', description: 'Single check command shorthand (bind).' },
    verdict: { type: 'string', enum: ['approved', 'changes_requested'], description: 'Review verdict (review).' },
    issueIds: { type: 'array', items: { type: 'string' }, description: 'Issue IDs if changes_requested (review).' },
    reason: { type: 'string', description: 'Escalation reason code or phrase. To escalate, provide both reason and summary.' },
    proposedTargets: { type: 'array', items: { type: 'string' }, description: 'Proposed additional/revised writeTargets (escalate).' },
    options: { type: 'array', items: { type: 'string' }, description: 'Candidate resolution options seen (escalate).' },
  }

  const contractOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        action: { type: 'string', required: true },
        taskId: { type: 'string' },
        contractRev: { type: 'number' },
        workRev: { type: 'number' },
        owner: { type: 'string' },
        executor: { type: 'string' },
        planner: { type: 'string' },
        pendingActionId: { type: 'string' },
        summary: { type: 'string' },
        error: { type: 'string' },
      },
    },
    render: (_args, res) => [{
      type: 'text',
      text: !res.ok
        ? `Contract ${res.action} paused/rejected: ${res.error || res.summary}`
        : res.action === 'escalate'
          ? `[orchestrator: phase -> planning] [plan review] Contract escalated to Planner (${res.planner || ''}).\n${res.summary || ''}`
          : `[orchestrator: contract ${res.action}] owner=${res.owner || 'n/a'} (${res.executor || ''}) taskId=${res.taskId || ''} rev=${res.contractRev ?? 0}.${res.summary ? ` ${res.summary}` : ''}`,
    }],
  }

  const makeContractVariant = ({ description, actions, keys }) => {
    const parameters = {
      action: {
        ...contractParams.action,
        enum: actions,
        description: `Allowed action: ${actions.join(' or ')}.`,
      },
    }
    for (const k of keys) {
      if (k !== 'action' && Object.hasOwn(contractParams, k)) {
        parameters[k] = contractParams[k]
      }
    }
    return {
      name: CONTRACT_TOOL,
      description,
      parameters,
      output: contractOutput,
      execute: (args, exec) => controller.executeContract(args, exec),
      presentCall: (args) => ({
        card: 'generic',
        title: `Contract ${args.action || 'action'}: ${args.summary || args.reason || args.taskId || ''}`.trim(),
        kind: 'other',
        content: [{ type: 'text', text: args.plan || args.summary || args.reason || JSON.stringify(args) }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: 'Orchestrator Contract',
        content: result.content,
      }),
    }
  }

  const contractToolDef = {
    name: CONTRACT_TOOL,
    description:
      'Contract-mode lifecycle tool (submit by Planner, bind by Executor ONLY for unbound checks lacking a command, escalate by Executor BEFORE out-of-bounds edits or when blocked, review by Reviewer/Planner ONLY — never Executor).',
    parameters: contractParams,
    output: contractOutput,
    execute: (args, exec) => controller.executeContract(args, exec),
    presentCall: (args) => ({
      card: 'generic',
      title: `Contract ${args.action || 'action'}: ${args.summary || args.reason || args.taskId || ''}`.trim(),
      kind: 'other',
      content: [{ type: 'text', text: args.plan || args.summary || args.reason || JSON.stringify(args) }],
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'Orchestrator Contract',
      content: result.content,
    }),
  }

  const plannerSubmitKeys = ['plan', 'targets', 'verify', 'replanIf', 'summary', 'review', 'criteria', 'writeTargets', 'findings', 'items', 'checks', 'verifyCommand']
  const contractToolVariants = {
    planner_plan: makeContractVariant({
      description: 'Submit or revise the execution contract (controller assigns owner and binds task/revision IDs).',
      actions: ['submit'],
      keys: plannerSubmitKeys,
    }),
    planner_review: makeContractVariant({
      description: 'Submit final read-only review verdict (approved / changes_requested) or revise the contract.',
      actions: ['review', 'submit'],
      keys: ['verdict', 'issueIds', ...plannerSubmitKeys],
    }),
    reviewer: makeContractVariant({
      description: 'Record read-only Final Review verdict (task/revision IDs are controller-bound).',
      actions: ['review'],
      keys: ['verdict', 'issueIds', 'summary'],
    }),
    executor_unbound: makeContractVariant({
      description: 'Execution: bind missing check commands. Escalate only for a blocker, replan trigger or before out-of-bounds edits. No self-approval.',
      actions: ['bind', 'escalate'],
      keys: ['bindings', 'id', 'command', 'reason', 'summary', 'proposedTargets', 'options'],
    }),
    executor_bound: makeContractVariant({
      description: 'Execution: escalate only for a blocker, replan trigger or before out-of-bounds edits. Otherwise deliver the result and stop; no self-approval.',
      actions: ['escalate'],
      keys: ['reason', 'summary', 'proposedTargets', 'options'],
    }),
  }

  return { handoffToolDef, handbackToolDef, contractToolDef, contractToolVariants }
}

function extractRouteFromModel(modelLike) {
  if (!modelLike || typeof modelLike !== 'object') return null
  const cur = typeof modelLike.current === 'function' ? modelLike.current() : modelLike
  const provider = String(cur?.provider || '').trim()
  const model = String(cur?.model || '').trim()
  if (!provider || !model) return null
  const effort = String(cur?.reasoningEffort || '').trim()
  return effort ? { provider, model, reasoningEffort: effort } : { provider, model }
}

const MAX_PENDING_ADMISSIONS_PER_SESSION = 200

function resolveStrictAdmissionSession(options) {
  if (!options || typeof options !== 'object') {
    return { ok: false, reason: 'MISSING_SESSION_ID' }
  }
  if (!Object.hasOwn(options, 'sessionId')) {
    return { ok: false, reason: 'MISSING_SESSION_ID' }
  }
  let raw
  try {
    raw = options.sessionId
  } catch {
    return { ok: false, reason: 'INVALID_SESSION_ID' }
  }
  if (raw === undefined) {
    return { ok: false, reason: 'MISSING_SESSION_ID' }
  }
  if (!isValidSessionId(raw)) {
    return { ok: false, reason: 'INVALID_SESSION_ID' }
  }
  return { ok: true, sessionId: raw }
}

function isSyncConfirmedOk(res) {
  return Boolean(res && typeof res === 'object' && typeof res.then !== 'function' && res.ok === true)
}

// One dedicated host, one plugin lifetime. Cordis owns this listener, not any Agent.
function bindHostAttemptLimit(ctx, limit, quotaPersistence = null) {
  const strictAdmissionGate = quotaPersistence?.strictAdmissionGate === true
  const strictReceiptLoadFailed = Boolean(strictAdmissionGate && quotaPersistence?.receiptLoadFailed === true)
  const rawControlledSid = quotaPersistence?.controlledSessionId
  const controlledSessionId = typeof rawControlledSid === 'string' && isValidSessionId(rawControlledSid)
    ? rawControlledSid
    : null
  // Optional Schemastery fields preserve explicit null; only omission disables the cap.
  const enabled = limit !== undefined
  if (enabled && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new TypeError('maxHostModelAttempts must be a positive safe integer')
  }
  const initialUsed = enabled && quotaPersistence && Number.isSafeInteger(quotaPersistence.used) && quotaPersistence.used >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, quotaPersistence.used)
    : 0
  const initialBlocked = enabled && quotaPersistence && Number.isSafeInteger(quotaPersistence.blocked) && quotaPersistence.blocked > 0
    ? quotaPersistence.blocked
    : 0
  let used = initialUsed
  let blocked = initialBlocked
  let corruptLocked = Boolean(enabled && quotaPersistence?.corrupt)
  let readFaultLocked = Boolean(enabled && quotaPersistence?.readFault)
  let writeFault = Boolean(enabled && quotaPersistence?.writeFault)
  let writeFaultReason = enabled && typeof quotaPersistence?.writeFaultReason === 'string' ? quotaPersistence.writeFaultReason : null
  let uncommittedFault = false
  let protectDiskLedger = Boolean(enabled && quotaPersistence?.protectDiskLedger)
  let live = true
  const currentRemaining = () => (corruptLocked || readFaultLocked || writeFault) ? 0 : Math.max(0, (limit ?? 0) - used)
  let strictAdmissionFaultLocked = false
  let strictAdmissionFaultReason = null
  const startupFaults = new Set()
  const admissionToOwner = new Map()
  const receiptOwners = new Map()
  const ordinaryAdmissionIds = new Set(
    Array.isArray(quotaPersistence?.receiptAdmissionsBySession?.ordinaryIds)
      ? quotaPersistence.receiptAdmissionsBySession.ordinaryIds
      : [],
  )
  const controlledSessions = new Map()
  const ingestControlledSessions = (sourceMap, { applyColdStart = false } = {}) => {
    if (!sourceMap || typeof sourceMap !== 'object') return
    for (const [sid, val] of Object.entries(sourceMap)) {
      if (!isValidSessionId(sid) || !val || typeof val !== 'object') continue
      const admList = Array.isArray(val.admissionIds) ? [...val.admissionIds] : []
      const pendingListValid = Array.isArray(val.pendingAdmissionIds)
        && val.pendingAdmissionIds.every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id.trim()))
      const pendingList = pendingListValid ? [...val.pendingAdmissionIds] : []
      const entry = {
        sessionId: sid,
        locked: Boolean(val.locked),
        coldStartLocked: Boolean(val.coldStartLocked),
        lockReason: typeof val.lockReason === 'string' && val.lockReason ? val.lockReason : null,
        faulted: Boolean(val.faulted),
        externalTransportStopConfirmed: val.externalTransportStopConfirmed === true
          ? true
          : (val.externalTransportStopConfirmed === false ? false : null),
        admissionIds: admList,
        pendingAdmissionIds: pendingList,
        ...(Array.isArray(val.recoveredAdmissionIds) && val.recoveredAdmissionIds.length > 0 ? { recoveredAdmissionIds: [...val.recoveredAdmissionIds] } : {}),
        ...(val.stopByAdmission && typeof val.stopByAdmission === 'object' && !Array.isArray(val.stopByAdmission) ? { stopByAdmission: { ...val.stopByAdmission } } : {}),
        updatedAt: typeof val.updatedAt === 'number' ? val.updatedAt : Date.now(),
        ...(typeof val.recoveredAt === 'number' ? { recoveredAt: val.recoveredAt } : {}),
        ...(typeof val.recoveryReason === 'string' ? { recoveryReason: val.recoveryReason } : {}),
      }
      if (typeof quotaPersistence?.canOmitFromPending === 'function' && strictAdmissionGate) {
        const pendSet = new Set(entry.pendingAdmissionIds)
        const candidateIds = []
        const seen = new Set()
        const addCandidate = (id) => {
          if (typeof id !== 'string') return
          const clean = id.trim()
          if (!/^[0-9a-f]{64}$/.test(clean) || seen.has(clean) || ordinaryAdmissionIds.has(clean)) return
          seen.add(clean)
          candidateIds.push(clean)
        }
        const extStrict = quotaPersistence?.receiptAdmissionsBySession?.strictBySession?.[sid]
        const extLegacy = quotaPersistence?.receiptAdmissionsBySession?.legacyBySession?.[sid]
        if (Array.isArray(extStrict)) for (const aid of extStrict) addCandidate(aid)
        if (admList.length >= 200 && Array.isArray(extLegacy)) for (const aid of extLegacy) addCandidate(aid)
        for (const aid of admList) addCandidate(aid)
        if (entry.stopByAdmission && typeof entry.stopByAdmission === 'object') {
          for (const aid of Object.keys(entry.stopByAdmission)) addCandidate(aid)
        }
        if (Array.isArray(entry.recoveredAdmissionIds)) {
          for (const aid of entry.recoveredAdmissionIds) addCandidate(aid)
        }
        for (const aid of candidateIds) {
          if (!pendSet.has(aid) && quotaPersistence.canOmitFromPending(sid, aid, entry) !== true) {
            entry.pendingAdmissionIds.push(aid)
            pendSet.add(aid)
          }
        }
      }
      if (entry.stopByAdmission || entry.pendingAdmissionIds.length > 0) {
        entry.externalTransportStopConfirmed = deriveSessionStopConfirmed(entry)
      }
      if (!pendingListValid) {
        entry.faulted = true
        entry.locked = true
        entry.coldStartLocked = true
        entry.lockReason = 'CORRUPT_CONTROLLED_SESSION'
        if (strictAdmissionGate) startupFaults.add('STRICT_LOAD_FAULT')
      }
      if (applyColdStart && strictAdmissionGate) {
        const hasUnresolved = pendingList.length > 0 || entry.faulted || entry.locked || entry.coldStartLocked
        if (hasUnresolved || (controlledSessionId && sid === controlledSessionId)) {
          entry.coldStartLocked = true
          entry.locked = true
          entry.lockReason = entry.lockReason || 'COLD_START_LOCKED'
        }
      }
      const ownerIds = [
        ...admList,
        ...pendingList,
        ...(entry.stopByAdmission && typeof entry.stopByAdmission === 'object' ? Object.keys(entry.stopByAdmission) : []),
        ...(Array.isArray(entry.recoveredAdmissionIds) ? entry.recoveredAdmissionIds : []),
      ]
      for (const aid of ownerIds) {
        const existingOwner = admissionToOwner.get(aid)
        if (existingOwner && existingOwner !== sid) {
          startupFaults.add('STRICT_CONTROLLED_SESSION_CONFLICT')
        } else {
          admissionToOwner.set(aid, sid)
        }
      }
      controlledSessions.set(sid, entry)
    }
  }
  const crossCheckReceiptOwners = () => {
    if (!strictAdmissionGate) return
    let conflicted = false
    for (const [aid, rSid] of receiptOwners.entries()) {
      const existingOwner = admissionToOwner.get(aid)
      if (existingOwner && existingOwner !== rSid) {
        startupFaults.add('STRICT_CONTROLLED_SESSION_CONFLICT')
        conflicted = true
      }
    }
    if (conflicted) {
      strictAdmissionFaultLocked = true
      strictAdmissionFaultReason = [...startupFaults][0]
    }
  }
  const seedControlledSessions = quotaPersistence?.controlledSessions && typeof quotaPersistence.controlledSessions === 'object'
    ? { ...quotaPersistence.controlledSessions }
    : Object.create(null)
  if (strictAdmissionGate && quotaPersistence?.receiptAdmissionsBySession?.strictBySession) {
    for (const [sid, ids] of Object.entries(quotaPersistence.receiptAdmissionsBySession.strictBySession)) {
      if (!isValidSessionId(sid) || !Array.isArray(ids) || ids.length === 0) continue
      if (!Object.hasOwn(seedControlledSessions, sid)) {
        seedControlledSessions[sid] = {
          sessionId: sid,
          locked: false,
          coldStartLocked: false,
          lockReason: null,
          faulted: false,
          externalTransportStopConfirmed: null,
          admissionIds: [],
          pendingAdmissionIds: [],
          updatedAt: Date.now(),
        }
      }
    }
  }
  ingestControlledSessions(seedControlledSessions, { applyColdStart: true })
  if (Array.isArray(quotaPersistence?.receiptAdmissions)) {
    for (const r of quotaPersistence.receiptAdmissions) {
      const aid = typeof r?.admissionId === 'string' && /^[0-9a-f]{64}$/.test(r.admissionId) ? r.admissionId : null
      if (aid && r?.strict === false) ordinaryAdmissionIds.add(aid)
      const rSid = typeof r?.sessionId === 'string' && isValidSessionId(r.sessionId) ? r.sessionId : null
      if (!aid || !rSid) continue
      const prevReceiptOwner = receiptOwners.get(aid)
      if (prevReceiptOwner && prevReceiptOwner !== rSid) {
        if (strictAdmissionGate) startupFaults.add('STRICT_CONTROLLED_SESSION_CONFLICT')
      } else {
        receiptOwners.set(aid, rSid)
      }
    }
  }
  crossCheckReceiptOwners()
  const activeStreams = new Map() // admissionId -> { sessionId, status, cancelRequestedAt, closedAt, lateReceipts }
  const getOrCreateControlled = (sid) => {
    let entry = controlledSessions.get(sid)
    if (!entry) {
      entry = {
        sessionId: sid,
        locked: false,
        coldStartLocked: false,
        lockReason: null,
        faulted: false,
        externalTransportStopConfirmed: null,
        admissionIds: [],
        pendingAdmissionIds: [],
        updatedAt: Date.now(),
      }
      controlledSessions.set(sid, entry)
    }
    return entry
  }
  const serializeControlledSessions = () => {
    const out = Object.create(null)
    for (const [sid, entry] of controlledSessions.entries()) {
      out[sid] = {
        ...entry,
        admissionIds: [...entry.admissionIds],
        pendingAdmissionIds: [...entry.pendingAdmissionIds],
        ...(Array.isArray(entry.recoveredAdmissionIds) && entry.recoveredAdmissionIds.length > 0
          ? { recoveredAdmissionIds: [...entry.recoveredAdmissionIds] }
          : {}),
        ...(entry.stopByAdmission && typeof entry.stopByAdmission === 'object'
          ? { stopByAdmission: { ...entry.stopByAdmission } }
          : {}),
      }
    }
    return out
  }
  const lifecycleBuckets = (sid = controlledSessionId) => {
    const buckets = { inFlight: [], cancelRequested: [], terminal: [], lateReceipts: [] }
    for (const [aid, rec] of activeStreams.entries()) {
      if (sid && rec.sessionId && rec.sessionId !== sid) continue
      if (rec.status === 'terminal') {
        buckets.terminal.push(aid)
        if (rec.lateReceipts > 0) buckets.lateReceipts.push(aid)
      } else if (rec.status === 'cancelRequested') {
        buckets.cancelRequested.push(aid)
      } else {
        buckets.inFlight.push(aid)
      }
    }
    return buckets
  }
  const events = enabled && quotaPersistence && Array.isArray(quotaPersistence.events)
    ? quotaPersistence.events
        .filter((e) => e && (e.code === 'ADMITTED' || e.code === 'LIMIT_REJECTED') && Number.isSafeInteger(e.used) && e.used >= 0 && Number.isSafeInteger(e.blocked) && e.blocked >= 0)
        .slice(-20)
        .map((e) => {
          const evRem = Number.isSafeInteger(e.remaining) && e.remaining >= 0
            ? (e.code === 'LIMIT_REJECTED' ? 0 : e.remaining)
            : (e.code === 'LIMIT_REJECTED' ? 0 : Math.max(0, limit - e.used))
          return { code: e.code, used: e.used, remaining: evRem, blocked: e.blocked }
        })
    : []
  const ADMISSION_HEX_RE = /^[0-9a-f]{64}$/
  const admissions = (() => {
    if (!enabled || !quotaPersistence || !Array.isArray(quotaPersistence.admissions)) return []
    const seen = new Set()
    const out = []
    for (const a of quotaPersistence.admissions) {
      if (!a || typeof a !== 'object') continue
      if (!Number.isSafeInteger(a.used) || a.used < 0 || !Number.isSafeInteger(a.blocked) || a.blocked < 0) continue
      const aid = typeof a.admissionId === 'string' && ADMISSION_HEX_RE.test(a.admissionId.trim())
        ? a.admissionId.trim()
        : null
      if (!aid || seen.has(aid)) continue
      seen.add(aid)
      const cid = typeof a.callerRequestId === 'string' && a.callerRequestId.trim() && a.callerRequestId.trim().length <= 128
        ? a.callerRequestId.trim()
        : null
      out.push({
        admissionId: aid,
        ...(cid ? { callerRequestId: cid } : {}),
        used: a.used,
        remaining: Number.isSafeInteger(a.remaining) && a.remaining >= 0 ? a.remaining : Math.max(0, limit - a.used),
        blocked: a.blocked,
      })
    }
    return out.slice(-20)
  })()
  function record(code, evRemaining = currentRemaining()) {
    if (events.length === 20) events.shift()
    events.push({ code, used, remaining: code === 'LIMIT_REJECTED' ? 0 : evRemaining, blocked })
  }
  function recordAdmission(admissionId, callerRequestId = null, evRemaining = currentRemaining()) {
    // Bounded 20-entry tail window; NOT a full persistent billing ledger.
    if (admissions.length === 20) admissions.shift()
    admissions.push({
      admissionId,
      ...(callerRequestId ? { callerRequestId } : {}),
      used,
      remaining: evRemaining,
      blocked,
    })
  }
  function persistCurrent(strictThrow = false, overrideControlled = undefined) {
    if (!quotaPersistence?.onUpdate) return { ok: true }
    if (strictAdmissionGate && (writeFault || readFaultLocked || corruptLocked)) {
      const err = Object.assign(new Error('Main quota ledger has an unresolved fault.'), { code: 'QUOTA_WRITE_FAULT' })
      if (strictThrow) return { ok: false, err }
      return { ok: true }
    }
    try {
      const controlledObj = overrideControlled !== undefined
        ? overrideControlled
        : (controlledSessions.size > 0 ? serializeControlledSessions() : null)
      const res = quotaPersistence.onUpdate({
        used,
        blocked,
        writeFault,
        writeFaultReason,
        events: events.map((e) => ({ code: e.code, used: e.used, remaining: e.remaining, blocked: e.blocked })),
        ...(admissions.length > 0 ? { admissions: admissions.map((a) => ({ ...a })) } : {}),
        ...(controlledObj ? { controlledSessions: controlledObj } : {}),
      })
      if (strictThrow && res && typeof res === 'object' && (typeof res.then === 'function' || res.ok === false)) {
        return { ok: false, err: new Error('Main quota ledger did not confirm synchronous write.') }
      }
      return { ok: true }
    } catch (err) {
      if (strictThrow) return { ok: false, err }
      return { ok: true }
    }
  }
  function limitError() {
    const code = 'ORCHESTRATOR_REQUEST_LIMIT'
    return Object.assign(new Error(`${code}: host model attempt limit reached.`), { code })
  }
  let recoverDepth = 0
  let recoverQueue = Promise.resolve()
  if (strictAdmissionGate) {
    if (Array.isArray(quotaPersistence?.initFaults)) {
      for (const f of quotaPersistence.initFaults) {
        if (typeof f === 'string' && f) startupFaults.add(f)
      }
    } else if (typeof quotaPersistence?.initFaultReason === 'string' && quotaPersistence.initFaultReason) {
      startupFaults.add(quotaPersistence.initFaultReason)
    }
    if (!enabled) startupFaults.add('STRICT_MISSING_ATTEMPT_LIMIT')
    if (quotaPersistence?.hasPersistHostQuota !== true) startupFaults.add('STRICT_MISSING_QUOTA_PERSISTENCE')
    if (typeof quotaPersistence?.onUpdate !== 'function') startupFaults.add('STRICT_MISSING_UPDATE_CALLBACK')
    if (typeof quotaPersistence?.onAdmission !== 'function') startupFaults.add('STRICT_MISSING_ADMISSION_CALLBACK')
    if (typeof quotaPersistence?.onAdmissionHandoff !== 'function') startupFaults.add('STRICT_MISSING_HANDOFF_CALLBACK')
    if (strictReceiptLoadFailed) startupFaults.add('STRICT_RECEIPT_READ_FAULT')
    if (corruptLocked || readFaultLocked || writeFault) startupFaults.add('STRICT_LOAD_FAULT')
    if (startupFaults.size > 0) {
      strictAdmissionFaultLocked = true
      strictAdmissionFaultReason = [...startupFaults][0]
    }
  }
  const hasAnyHostFault = () => (
    startupFaults.size > 0 || corruptLocked || readFaultLocked || writeFault || strictAdmissionFaultLocked
  )
  const currentHostFaultReason = () => (
    startupFaults.size > 0
      ? [...startupFaults][0]
      : (strictAdmissionFaultReason || (corruptLocked ? 'QUOTA_CORRUPT' : (readFaultLocked ? 'QUOTA_READ_FAULT' : (writeFault ? (writeFaultReason || 'WRITE_FAILED') : null))))
  )
  const lockControlledSession = (sid, reason = 'FAULT_LOCKED', { faulted = true, coldStartLocked = false, persist = true } = {}) => {
    const targetSid = typeof sid === 'string' && isValidSessionId(sid) ? sid : controlledSessionId
    if (!targetSid) return null
    const entry = getOrCreateControlled(targetSid)
    entry.locked = true
    entry.lockReason = reason
    if (faulted) entry.faulted = true
    if (coldStartLocked) entry.coldStartLocked = true
    entry.updatedAt = Date.now()
    if (persist) persistCurrent(false)
    return entry
  }
  const checkControlledDispatchAllowed = (sid) => {
    if (!strictAdmissionGate) return { ok: true }
    if (hasAnyHostFault()) {
      return { ok: false, code: 'ORCHESTRATOR_REQUEST_LIMIT', reason: currentHostFaultReason() || 'STRICT_GATE_LOCKED' }
    }
    const targetSid = typeof sid === 'string' && isValidSessionId(sid) ? sid : null
    if (!targetSid) return { ok: true }
    const entry = controlledSessions.get(targetSid)
    if (entry && (entry.locked || entry.coldStartLocked || entry.faulted)) {
      return { ok: false, code: 'ORCHESTRATOR_REQUEST_LIMIT', reason: entry.lockReason || (entry.coldStartLocked ? 'COLD_START_LOCKED' : 'CONTROLLED_SESSION_LOCKED') }
    }
    return { ok: true }
  }
  const admissionAls = new AsyncLocalStorage()
  function wrapAsyncIterable(result, scopedReceipt) {
    if (!result || typeof result[Symbol.asyncIterator] !== 'function') return result
    return {
      [Symbol.asyncIterator]() {
        const inner = admissionAls.run(scopedReceipt, () => result[Symbol.asyncIterator]())
        return {
          next: (v) => admissionAls.run(scopedReceipt, () => inner.next(v)),
          ...(typeof inner.return === 'function' ? { return: (v) => admissionAls.run(scopedReceipt, () => inner.return(v)) } : {}),
          ...(typeof inner.throw === 'function' ? { throw: (e) => admissionAls.run(scopedReceipt, () => inner.throw(e)) } : {}),
        }
      },
    }
  }
  function admit(options, next) {
    if (recoverDepth > 0 || startupFaults.size > 0 || strictAdmissionFaultLocked) {
      blocked++
      record('LIMIT_REJECTED', 0)
      throw limitError()
    }
    let effectiveSid = null
    if (strictAdmissionGate) {
      const resolved = resolveStrictAdmissionSession(options)
      if (!resolved.ok) {
        blocked++
        record('LIMIT_REJECTED', 0)
        throw Object.assign(new Error('ORCHESTRATOR_REQUEST_LIMIT: host model attempt limit reached.'), {
          code: 'ORCHESTRATOR_REQUEST_LIMIT',
          reason: resolved.reason,
        })
      }
      effectiveSid = resolved.sessionId
      const gateCheck = checkControlledDispatchAllowed(effectiveSid)
      if (!gateCheck.ok) {
        blocked++
        record('LIMIT_REJECTED', 0)
        throw limitError()
      }
    }
    if (corruptLocked || readFaultLocked) {
      blocked++
      record('LIMIT_REJECTED', 0)
      if (protectDiskLedger) {
        quotaPersistence?.onSidecarFaultUpdate?.({ blocked, reason: writeFaultReason || 'READ_FAILED', usedFloor: used })
      } else {
        persistCurrent(false)
      }
      throw limitError()
    }
    if (writeFault) {
      const wasUncommitted = uncommittedFault
      const canRecover = wasUncommitted
        && typeof quotaPersistence?.verifyPersisted === 'function'
        && quotaPersistence.verifyPersisted(used) === true
      if (!canRecover) {
        if (wasUncommitted) protectDiskLedger = true
        uncommittedFault = false
        blocked++
        record('LIMIT_REJECTED', 0)
        if (!protectDiskLedger) persistCurrent(false)
        else quotaPersistence?.onSidecarFaultUpdate?.({ blocked, reason: writeFaultReason || 'PROTECTED', usedFloor: used })
        throw limitError()
      }
      writeFault = false
      writeFaultReason = null
      uncommittedFault = false
      protectDiskLedger = false
      if (typeof quotaPersistence?.onRecover === 'function') quotaPersistence.onRecover()
    }
    if (used >= limit) {
      blocked++
      record('LIMIT_REJECTED', 0)
      persistCurrent(false)
      throw limitError()
    }
    if (strictAdmissionGate && effectiveSid) {
      const existingEntry = controlledSessions.get(effectiveSid)
      if (existingEntry && existingEntry.pendingAdmissionIds.length >= MAX_PENDING_ADMISSIONS_PER_SESSION) {
        blocked++
        record('LIMIT_REJECTED', 0)
        throw Object.assign(new Error('ORCHESTRATOR_REQUEST_LIMIT: host model attempt limit reached.'), {
          code: 'ORCHESTRATOR_REQUEST_LIMIT',
          reason: 'PENDING_ADMISSIONS_FULL',
        })
      }
    }
    // Reserve synchronously before downstream dispatch. Failed attempts never refund a slot.
    // Always mint a fresh unique 64-hex admissionId; optional callerRequestId is correlation-only.
    const rawCallerRid = typeof options?.requestId === 'string' && options.requestId.trim()
      ? options.requestId.trim()
      : (typeof options?.admissionId === 'string' && options.admissionId.trim() ? options.admissionId.trim() : null)
    const callerRequestId = rawCallerRid && rawCallerRid.length <= 128 ? rawCallerRid : null
    const admissionId = randomBytes(32).toString('hex')
    const prevUsed = used
    const prevEventsLen = events.length
    const prevFirst = events.length === 20 ? events[0] : null
    const prevAdmLen = admissions.length
    const prevAdmFirst = admissions.length === 20 ? admissions[0] : null
    const trackedControlledSid = strictAdmissionGate ? effectiveSid : null
    const prevControlledExisted = trackedControlledSid ? controlledSessions.has(trackedControlledSid) : false
    const prevControlledSnapshot = (trackedControlledSid && prevControlledExisted)
      ? {
          ...controlledSessions.get(trackedControlledSid),
          admissionIds: [...controlledSessions.get(trackedControlledSid).admissionIds],
          pendingAdmissionIds: [...controlledSessions.get(trackedControlledSid).pendingAdmissionIds],
          ...(Array.isArray(controlledSessions.get(trackedControlledSid).recoveredAdmissionIds)
            ? { recoveredAdmissionIds: [...controlledSessions.get(trackedControlledSid).recoveredAdmissionIds] }
            : {}),
          ...(controlledSessions.get(trackedControlledSid).stopByAdmission && typeof controlledSessions.get(trackedControlledSid).stopByAdmission === 'object'
            ? { stopByAdmission: { ...controlledSessions.get(trackedControlledSid).stopByAdmission } }
            : {}),
        }
      : null
    used++
    const nextRemaining = Math.max(0, limit - used)
    record('ADMITTED', nextRemaining)
    recordAdmission(admissionId, callerRequestId, nextRemaining)
    if (trackedControlledSid) {
      const ce = getOrCreateControlled(trackedControlledSid)
      if (!ce.admissionIds.includes(admissionId)) {
        ce.admissionIds.push(admissionId)
        if (ce.admissionIds.length > 200) ce.admissionIds.shift()
      }
      if (!ce.pendingAdmissionIds.includes(admissionId)) {
        ce.pendingAdmissionIds.push(admissionId)
      }
      ce.externalTransportStopConfirmed = deriveSessionStopConfirmed(ce)
      admissionToOwner.set(admissionId, trackedControlledSid)
      ce.updatedAt = Date.now()
    } else if (!strictAdmissionGate) {
      ordinaryAdmissionIds.add(admissionId)
    }
    const saved = persistCurrent(true)
    if (!saved.ok) {
      // Fail closed without inflating `used` when persistence fails before upstream dispatch.
      if (prevFirst) {
        events.pop()
        events.unshift(prevFirst)
      } else {
        events.length = prevEventsLen
      }
      if (prevAdmFirst) {
        admissions.pop()
        admissions.unshift(prevAdmFirst)
      } else {
        admissions.length = prevAdmLen
      }
      if (trackedControlledSid) {
        admissionToOwner.delete(admissionId)
        if (prevControlledExisted && prevControlledSnapshot) {
          controlledSessions.set(trackedControlledSid, prevControlledSnapshot)
        } else {
          controlledSessions.delete(trackedControlledSid)
        }
      }
      used = prevUsed
      writeFault = true
      const rawCode = saved.err?.code
      writeFaultReason = typeof rawCode === 'string' && /^[A-Z_]+$/.test(rawCode) ? rawCode : 'WRITE_FAILED'
      uncommittedFault = Boolean(saved.err?.quotaUncommitted === true && typeof quotaPersistence?.verifyPersisted === 'function')
      if (strictAdmissionGate) {
        strictAdmissionFaultLocked = true
        strictAdmissionFaultReason = 'QUOTA_PERSIST_FAILED'
      }
      blocked++
      record('LIMIT_REJECTED', 0)
      throw limitError()
    }
    if (typeof quotaPersistence?.onAdmission === 'function') {
      const optStr = (v) => (typeof v === 'string' && v.trim() && v.trim().length <= 128 ? v.trim() : null)
      const sessionId = strictAdmissionGate ? effectiveSid : optStr(options?.sessionId)
      const provider = optStr(options?.provider)
      const model = optStr(options?.model)
      const reasoningEffort = optStr(options?.reasoningEffort)
      const purpose = optStr(options?.purpose)
      const receipt = Object.freeze({
        admissionId,
        callerRequestId,
        used,
        remaining: nextRemaining,
        blocked,
        ...(sessionId ? { sessionId } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(purpose ? { purpose } : {}),
        strict: Boolean(strictAdmissionGate),
      })
      let auditPersisted = false
      try {
        const auditRes = quotaPersistence.onAdmission(receipt)
        auditPersisted = isSyncConfirmedOk(auditRes)
      } catch {
        auditPersisted = false
      }
      const scopedReceipt = Object.freeze({ ...receipt, auditPersisted })
      let handoffOk = true
      if (typeof quotaPersistence?.onAdmissionHandoff === 'function') {
        try {
          const handoffRes = quotaPersistence.onAdmissionHandoff(scopedReceipt)
          handoffOk = isSyncConfirmedOk(handoffRes)
        } catch {
          handoffOk = false
        }
      }
      if (strictAdmissionGate && (!auditPersisted || !handoffOk)) {
        strictAdmissionFaultLocked = true
        strictAdmissionFaultReason = !auditPersisted ? 'AUDIT_PERSIST_FAILED' : 'RECEIPT_PERSIST_FAILED'
        if (trackedControlledSid) {
          lockControlledSession(trackedControlledSid, strictAdmissionFaultReason, { faulted: true, persist: true })
        }
        blocked++
        record('LIMIT_REJECTED', 0)
        throw Object.assign(new Error('ORCHESTRATOR_REQUEST_LIMIT: host model attempt limit reached.'), {
          code: 'ORCHESTRATOR_REQUEST_LIMIT',
          reason: strictAdmissionFaultReason,
        })
      }
      activeStreams.set(admissionId, {
        sessionId: sessionId || trackedControlledSid || null,
        status: 'inFlight',
        cancelRequestedAt: null,
        closedAt: null,
        lateReceipts: 0,
      })
      return admissionAls.run(scopedReceipt, () => {
        const out = next()
        return wrapAsyncIterable(out, scopedReceipt)
      })
    }
    return next()
  }
  const rejectMissingLimit = () => { throw limitError() }
  ctx.effect(() => {
    const guard = enabled ? admit : rejectMissingLimit
    const off = (enabled || strictAdmissionGate)
      ? ctx.on('llm/stream', guard, { global: true, prepend: true })
      : undefined
    return () => {
      live = false
      events.length = 0
      return off?.()
    }
  }, 'dsh-orchestrator: host stream attempts')
  return {
    readHostLlmStreamAttempts() {
      if (!live) return
      return enabled
        ? { enabled, limit, used, remaining: currentRemaining(), blocked }
        : { enabled, limit: null, used: null, remaining: null, blocked: null }
    },
    readHostLlmStreamEvents() {
      if (live) return events.map(event => ({ ...event }))
    },
    getCurrentAdmissionReceipt() {
      return admissionAls.getStore() || null
    },
    getAdmissionFaultState() {
      return {
        locked: hasAnyHostFault(),
        reason: currentHostFaultReason(),
        startupFaults: [...startupFaults],
        strictAdmissionGate,
        controlledSessionId,
      }
    },
    getAdmissionOwner(admissionId) {
      if (typeof admissionId !== 'string' || !admissionId) return null
      return admissionToOwner.get(admissionId) || receiptOwners.get(admissionId) || activeStreams.get(admissionId)?.sessionId || null
    },
    isRecoveryInProgress() {
      return recoverDepth > 0
    },
    getStrictLedgerBlockReason() {
      if (!strictAdmissionGate) return null
      if (recoverDepth > 0) return 'RECOVERY_IN_PROGRESS'
      if (startupFaults.has('STRICT_CONTROLLED_SESSION_CONFLICT')) return 'CONTROLLED_SESSION_CONFLICT'
      if (strictReceiptLoadFailed || startupFaults.has('STRICT_RECEIPT_READ_FAULT')) return 'RECEIPT_NOT_LOADED'
      if (startupFaults.has('STRICT_TELEMETRY_WAL_READ_FAULT')) return 'TELEMETRY_NOT_LOADED'
      if (readFaultLocked || corruptLocked || protectDiskLedger) return 'QUOTA_NOT_LOADED'
      if (writeFault) return 'QUOTA_WRITE_FAULT'
      return null
    },
    getControlledSessionState(sid = controlledSessionId) {
      const targetSid = typeof sid === 'string' && isValidSessionId(sid) ? sid : controlledSessionId
      const entry = targetSid ? controlledSessions.get(targetSid) : null
      return {
        sessionId: targetSid || null,
        strictAdmissionGate,
        locked: Boolean(hasAnyHostFault() || entry?.locked || entry?.coldStartLocked),
        coldStartLocked: Boolean(entry?.coldStartLocked),
        faulted: Boolean(hasAnyHostFault() || entry?.faulted),
        lockReason: hasAnyHostFault() ? currentHostFaultReason() : (entry?.lockReason || null),
        externalTransportStopConfirmed: entry?.externalTransportStopConfirmed ?? null,
        admissionIds: entry ? [...entry.admissionIds] : [],
        pendingAdmissionIds: entry ? [...entry.pendingAdmissionIds] : [],
        lifecycle: lifecycleBuckets(targetSid),
      }
    },
    checkControlledDispatchAllowed,
    lockControlledSession,
    notifyAdmissionAttempt({ admissionId, sessionId = null } = {}) {
      if (typeof admissionId !== 'string' || !admissionId) return
      const existing = activeStreams.get(admissionId)
      if (!existing) {
        activeStreams.set(admissionId, {
          sessionId: admissionToOwner.get(admissionId) || sessionId || null,
          status: 'inFlight',
          cancelRequestedAt: null,
          closedAt: null,
          lateReceipts: 0,
        })
      } else if (existing.status === 'terminal') {
        existing.lateReceipts += 1
      }
    },
    notifyAdmissionClosed({ admissionId, cancelRequested = false, settlePending = true, externalTransportStopConfirmed = null, alreadyClosed = false } = {}) {
      const blockReason = this.getStrictLedgerBlockReason()
      if (blockReason) return { ok: false, reason: blockReason }
      if (typeof admissionId !== 'string' || !admissionId) return { ok: false, reason: 'INVALID_ADMISSION_ID' }
      const quotaOwner = admissionToOwner.get(admissionId) || null
      const receiptOwner = receiptOwners.get(admissionId) || null
      if (strictAdmissionGate && quotaOwner && receiptOwner && quotaOwner !== receiptOwner) {
        return { ok: false, reason: 'CONTROLLED_SESSION_CONFLICT' }
      }
      const rec = activeStreams.get(admissionId)
      const alreadyTerminal = rec?.status === 'terminal'
      const sid = quotaOwner || receiptOwner || rec?.sessionId || null
      if (sid && controlledSessions.has(sid)) {
        const candidateObj = serializeControlledSessions()
        const ce = candidateObj[sid]
        const isPending = Array.isArray(ce.pendingAdmissionIds) && ce.pendingAdmissionIds.includes(admissionId)
        const wasKnown = Boolean(
          (Array.isArray(ce.admissionIds) && ce.admissionIds.includes(admissionId))
          || (ce.stopByAdmission && Object.hasOwn(ce.stopByAdmission, admissionId))
          || admissionToOwner.get(admissionId) === sid
          || receiptOwners.get(admissionId) === sid,
        )
        if (!isPending) {
          // Never let a replay or an ordinary/prior admission alter stop status of active pending admissions.
          if (
            strictAdmissionGate
            && !cancelRequested
            && !ordinaryAdmissionIds.has(admissionId)
            && wasKnown
            && ce.pendingAdmissionIds.length === 0
            && externalTransportStopConfirmed === true
            && ce.stopByAdmission?.[admissionId] !== true
          ) {
            ce.stopByAdmission = { ...(ce.stopByAdmission || {}), [admissionId]: true }
            ce.externalTransportStopConfirmed = deriveSessionStopConfirmed(ce)
            ce.updatedAt = Date.now()
            const saved = persistCurrent(true, candidateObj)
            if (!saved.ok) {
              const code = saved.err?.code === 'QUOTA_WRITE_FAULT' ? 'QUOTA_WRITE_FAULT' : 'CLOSE_PERSIST_FAILED'
              return { ok: false, reason: code }
            }
            controlledSessions.set(sid, ce)
          }
          return { ok: true }
        }
        ce.stopByAdmission = { ...(ce.stopByAdmission || {}) }
        if (externalTransportStopConfirmed === true) {
          ce.stopByAdmission[admissionId] = true
        } else if (externalTransportStopConfirmed === false && ce.stopByAdmission[admissionId] !== true) {
          ce.stopByAdmission[admissionId] = false
        }
        if (!cancelRequested && settlePending) {
          ce.pendingAdmissionIds = ce.pendingAdmissionIds.filter((id) => id !== admissionId)
        }
        ce.externalTransportStopConfirmed = deriveSessionStopConfirmed(ce)
        ce.updatedAt = Date.now()
        const saved = persistCurrent(true, candidateObj)
        if (!saved.ok) {
          const code = saved.err?.code === 'QUOTA_WRITE_FAULT' ? 'QUOTA_WRITE_FAULT' : 'CLOSE_PERSIST_FAILED'
          return { ok: false, reason: code }
        }
        controlledSessions.set(sid, ce)
      }
      if (rec) {
        if (cancelRequested) {
          if (rec.status === 'inFlight') {
            rec.status = 'cancelRequested'
            rec.cancelRequestedAt = Date.now()
          }
        } else if (settlePending) {
          rec.status = 'terminal'
          rec.closedAt = Date.now()
        }
      }
      return { ok: true }
    },
    recoverControlledSession({ sessionId = controlledSessionId, reason = '', confirmExternalStop = false } = {}) {
      if (recoverDepth > 0) {
        return { ok: false, error: 'Host quota recovery is currently in progress; retry after it completes.' }
      }
      if (startupFaults.size > 0 || strictReceiptLoadFailed || corruptLocked || readFaultLocked || writeFault) {
        return { ok: false, error: 'Host-level fault is active; resolve the host fault and reload before recovering a session.' }
      }
      const targetSid = typeof sessionId === 'string' && isValidSessionId(sessionId) ? sessionId : null
      const cleanReason = typeof reason === 'string' ? reason.trim() : ''
      if (!targetSid) return { ok: false, error: 'A valid controlled session ID is required.' }
      if (cleanReason.length < 3) return { ok: false, error: 'Recovery reason is required.' }
      const entry = controlledSessions.get(targetSid)
      if (!entry) return { ok: false, error: 'No persisted record found for the specified session.' }
      if (entry.pendingAdmissionIds.length > 0 && confirmExternalStop !== true) {
        return { ok: false, error: 'Pending admissions remain; confirm external stop before recovering.' }
      }
      // Save-before-unlock: build a candidate snapshot without mutating live state.
      const candidateObj = serializeControlledSessions()
      const candidateEntry = candidateObj[targetSid]
      const recoveredIds = Array.isArray(candidateEntry.pendingAdmissionIds) ? [...candidateEntry.pendingAdmissionIds] : []
      if (recoveredIds.length > 0) {
        const existingRec = Array.isArray(candidateEntry.recoveredAdmissionIds) ? candidateEntry.recoveredAdmissionIds : []
        candidateEntry.recoveredAdmissionIds = Array.from(new Set([...existingRec, ...recoveredIds]))
        if (confirmExternalStop === true) {
          candidateEntry.stopByAdmission = { ...(candidateEntry.stopByAdmission || {}) }
          for (const aid of recoveredIds) candidateEntry.stopByAdmission[aid] = true
        }
      }
      candidateEntry.locked = false
      candidateEntry.coldStartLocked = false
      candidateEntry.faulted = false
      candidateEntry.lockReason = null
      candidateEntry.pendingAdmissionIds = []
      candidateEntry.externalTransportStopConfirmed = confirmExternalStop === true
        ? true
        : deriveSessionStopConfirmed(candidateEntry)
      candidateEntry.recoveredAt = Date.now()
      candidateEntry.recoveryReason = cleanReason.slice(0, 240)
      candidateEntry.updatedAt = Date.now()
      const saved = persistCurrent(true, candidateObj)
      if (!saved.ok) {
        return { ok: false, error: 'Failed to persist session recovery.', writeFault: true }
      }
      controlledSessions.set(targetSid, candidateEntry)
      const anyOtherFaulted = [...controlledSessions.values()].some((e) => e.faulted)
      if (strictAdmissionFaultLocked && startupFaults.size === 0 && !anyOtherFaulted) {
        strictAdmissionFaultLocked = false
        strictAdmissionFaultReason = null
      }
      return { ok: true, state: this.getControlledSessionState(targetSid) }
    },
    readHostAdmissions() {
      if (live) return admissions.map(adm => ({ ...adm }))
    },
    recoverHostQuota({ reason, floorUsed = 0 } = {}) {
      if (!enabled) return Promise.resolve({ ok: false, error: 'Host attempt limit is not enabled.' })
      if (typeof quotaPersistence?.recoverLock !== 'function') {
        return Promise.resolve({ ok: false, error: 'Persistent quota recovery is not enabled.' })
      }
      const run = async () => {
        const startBlocked = blocked
        const startUsed = used
        recoverDepth += 1
        let res
        try {
          res = await quotaPersistence.recoverLock({
            reason,
            inMemoryUsed: startUsed,
            inMemoryBlocked: startBlocked,
            inMemoryAdmissions: admissions.map((a) => ({ ...a })),
            inMemoryControlledSessions: controlledSessions.size > 0 ? serializeControlledSessions() : null,
            floorUsed,
            limit,
            requireVerifiedControlled: strictAdmissionGate,
          })
        } finally {
          recoverDepth = Math.max(0, recoverDepth - 1)
        }
        if (!res?.ok) return res
        const deltaBlocked = Math.max(0, blocked - startBlocked)
        const nextUsed = Math.max(used, res.used)
        const baseBlocked = Math.max(startBlocked, res.blocked)
        const nextBlocked = Math.max(blocked, baseBlocked + deltaBlocked)
        used = nextUsed
        blocked = nextBlocked
        if (Array.isArray(res.events)) {
          events.length = 0
          for (const ev of res.events) events.push({ ...ev })
        }
        if (Array.isArray(res.admissions)) {
          admissions.length = 0
          for (const adm of res.admissions) admissions.push({ ...adm })
        }
        if (res.controlledSessions && typeof res.controlledSessions === 'object') {
          controlledSessions.clear()
          admissionToOwner.clear()
          ingestControlledSessions(res.controlledSessions, { applyColdStart: true })
          crossCheckReceiptOwners()
        }
        for (let i = 1; i <= deltaBlocked; i += 1) {
          if (events.length === 20) events.shift()
          events.push({ code: 'LIMIT_REJECTED', used: nextUsed, remaining: 0, blocked: baseBlocked + i })
        }
        corruptLocked = false
        readFaultLocked = false
        writeFault = false
        writeFaultReason = null
        uncommittedFault = false
        protectDiskLedger = false
        if (deltaBlocked > 0 || nextUsed > res.used || nextBlocked > res.blocked) {
          persistCurrent(false)
        }
        return {
          ...res,
          used: nextUsed,
          blocked: nextBlocked,
          events: events.map((e) => ({ ...e })),
        }
      }
      const next = recoverQueue.then(run, run)
      recoverQueue = next.then(() => {}, () => {})
      return next
    },
    flush() {
      return quotaPersistence?.flush?.() ?? Promise.resolve()
    },
  }
}

export function wireOrchestratorHost({ ctx, controller, store, telemetry, observations = null, contracts = null, quotaPersistence = null, defineTool, canAccessSession, maxHostModelAttempts, createOnlyTarget, isAgentLoopRequest }) {
  // Both stream gates prepend: install the quota first so a stop never spends a slot.
  const hostStreams = bindHostAttemptLimit(ctx, maxHostModelAttempts, quotaPersistence)
  if (controller && typeof controller === 'object' && !createOnlyTarget) {
    controller._getRootTools = () => ctx.tools
  }
  // Existing Agents may be attached immediately. Resolve the very same tool
  // objects for registration, snapshot validation and dispatch.
  const { handoffToolDef, handbackToolDef, contractToolDef, contractToolVariants } = buildToolDefinitions({ controller })
  const contractTool = defineTool(contractToolDef)
  const contractToolsByRole = new Map(
    Object.entries(contractToolVariants).map(([role, def]) => [role, defineTool(def)]),
  )
  const resolveContractTool = (agent) => {
    if (typeof controller.getContractToolRole !== 'function') return contractTool
    // A dedicated reviewer without a live dispatch has no contract actions.
    return contractToolsByRole.get(controller.getContractToolRole(agent))
  }
  const surface = createOnlyTarget === undefined ? null : createStrictSurface(ctx, controller, resolveContractTool,
    [contractTool, ...contractToolsByRole.values()])
  const strict = surface && bindStrictTurn(ctx, controller, surface, isAgentLoopRequest)
  const guard = strict
    ? bindCreateOnly(ctx, controller, createOnlyTarget, strict)
    : execution => controller.checkGuard(execution)
  const agentHooks = new Map()
  const childAgentRoutes = new Map()
  const rememberChildRoute = (agent) => {
    const sid = agent?.id || agent?.session?.id
    if (!sid) return
    const isSub = controller.isSubagentSession(agent) || Boolean(controller.resolveParentSessionId(agent?.session || agent))
    if (!isSub) return
    const route = extractRouteFromModel(agent?.model)
    if (!route) return
    if (childAgentRoutes.size >= 200 && !childAgentRoutes.has(sid)) {
      const oldest = childAgentRoutes.keys().next().value
      if (oldest) childAgentRoutes.delete(oldest)
    }
    childAgentRoutes.set(sid, route)
  }

  const attachAgent = (agent) => {
    if (!agent || agentHooks.has(agent)) return
    if (strict) {
      // Missing/retired scopes are denied by the global strict gates.
      try { if (ctx.agents.get(agent.id) !== agent || typeof agent.ctx?.on !== 'function') return } catch { return }
      for (const [previous, dispose] of agentHooks) if (previous.id === agent.id) dispose()
    }
    if (controller.isSubagentSession(agent) || controller.resolveParentSessionId(agent?.session || agent)) {
      rememberChildRoute(agent)
      return
    }
    const disposers = []
    controller.onAgentCreated(agent, { strict: Boolean(strict) })
    disposers.push(agent.ctx.on('agent/inbox/claimed', ({ agent: target, message, turn }) => {
      if (!strict?.stopped) controller.onInboxClaimed(target, message, turn)
    }))
    disposers.push(strict ? strict.attach(agent) : agent.ctx.on('agent/pre-step', (payload, next) => {
      return controller.onPreStep(payload, next)
    }))
    disposers.push(agent.ctx.on('agent/turn-stopping', (payload) => {
      if (strict?.stopped) return
      return controller.onTurnStopping(payload)
    }))
    disposers.push(agent.ctx.on('agent/status', ({ status }) => {
      void controller.onAgentStatus(agent, status)
    }))
    if (!strict) {
      disposers.push(agent.ctx.on('agent/request-finish', (payload, next) => {
        try {
          telemetry.recordAttemptFinish?.({
            sessionId: agent.id,
            attemptId: payload?.attemptId,
            config: payload?.config,
            reason: payload?.reason,
            usage: payload?.usage,
          })
        } catch { /* observe only */ }
        return next()
      }, { prepend: true }))
      disposers.push(agent.ctx.on('agent/assistant-stream', ({ frame }) => {
        if (frame?.type !== 'end') return
        try {
          telemetry.recordAttemptStreamEnd?.({
            sessionId: agent.id,
            attemptId: frame.attemptId,
            outcome: frame.outcome,
          })
        } catch { /* observe only */ }
      }))
    }
    const disposeAll = () => {
      for (const off of disposers) {
        try { off() } catch { /* ignore */ }
      }
      agentHooks.delete(agent)
    }
    agentHooks.set(agent, disposeAll)
  }

  if (typeof ctx.agents?.list === 'function') {
    for (const agent of ctx.agents.list()) {
      attachAgent(agent)
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    attachAgent(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = agentHooks.get(agent)
    if (dispose) dispose()
    controller.onAgentDisposed(agent)
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['subagents'], (subCtx) => {
      subCtx.on('subagent/start', (info) => {
        controller.onSubagentStart?.(info)
      })
      subCtx.on('subagent/end', (info) => {
        controller.onSubagentEnd?.(info)
      })
    })
  }

  ctx.on('session/event', (session, event) => {
    const isUsageEvent = event && (event.type === 'step/start' || event.type === 'assistant/message' || event.type === 'assistant/attempt')
    if (session && event) {
      const parentSessionId = controller.resolveParentSessionId(session)
      if (parentSessionId) {
        controller.onChildSessionEvent(session, event, parentSessionId)
        if (isUsageEvent) {
          const pEff = store.getEffective(parentSessionId)
          const managed = controller.isManagedWorker(session.id)
          const roleHint = (managed && pEff.enabled && pEff.planner && pEff.executor) ? 'executor' : 'single'
          let routeHint = managed ? (pEff.executor || null) : null
          if (!routeHint) {
            const liveChild = typeof ctx.agents?.get === 'function' ? ctx.agents.get(session.id) : null
            const liveRoute = extractRouteFromModel(liveChild?.model)
            if (liveRoute) {
              rememberChildRoute({ id: session.id, session, model: liveRoute })
              routeHint = liveRoute
            } else {
              routeHint = extractRouteFromModel(session.model)
                || extractRouteFromModel(session.header?.model)
                || childAgentRoutes.get(session.id)
                || null
            }
          }
          telemetry.recordSessionEvent(session, event, roleHint, routeHint, {
            parentSessionId,
            workerKind: managed ? 'isolated_worker' : 'subagent',
          })
        }
        return
      }
    }
    if (session && isUsageEvent) {
      const sid = session.id
      const eff = store.getEffective(sid)
      const s = store.getSession(sid)
      const roleHint = eff.enabled && eff.planner && eff.executor
        ? (s?.phase === 'direct'
          ? 'single'
          : (s?.phase === 'executing' ? 'executor' : (s?.phase === 'reviewing' ? 'reviewer' : 'planner')))
        : 'single'
      const rt = controller.runtime.get(sid)
      const routeHint = s?.phase === 'direct'
        ? eff.executor
        : (roleHint === 'executor'
          ? (rt?.activeExecutorRoute || eff.executor)
          : (roleHint === 'reviewer' ? (eff.reviewer || eff.planner) : (roleHint === 'planner' ? eff.planner : null)))
      telemetry.recordSessionEvent(session, event, roleHint, routeHint)
    }
    controller.onSessionEvent(session, event)
  })

  ctx.effect(() => () => {
    for (const dispose of agentHooks.values()) dispose()
    agentHooks.clear()
    const onFlushErr = (!strict && maxHostModelAttempts === undefined)
      ? (label) => (err) => ctx.logger?.warn?.(`[dsh-orchestrator] ${label} flush failed: ${err instanceof Error ? err.message : String(err)}`)
      : () => () => {}
    void store.flush().catch(onFlushErr('state'))
    void telemetry.flush().catch(onFlushErr('telemetry'))
    void observations?.flush?.().catch(onFlushErr('observations'))
    void contracts?.flush?.().catch(onFlushErr('contracts'))
    void hostStreams?.flush?.().catch(onFlushErr('quota'))
  }, 'dsh-orchestrator: cleanup')

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'orchestrator:protocol',
    // Place after static tool docs so toggling or switching never invalidates the earlier prefix.
    order: (ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') ?? 10200) - 5,
    ...(strict ? { interpolate: false, text: surface.prompt } : { text: (context) => controller.getPromptSection(context) }),
  }), 'dsh-orchestrator: system prompt section')

  ctx.effect(() => ctx.on('system-prompt/assemble', async (raw, context, next) => {
    const candidate = strict?.observeStep(context, raw)
    const result = await next()
    const assembly = controller.stabilizePromptAssembly(result, context?.agent)
    strict?.finishAssembly(candidate, context, result, assembly)
    return assembly
  }, strict ? { global: true, prepend: true } : undefined), 'dsh-orchestrator: stabilize model prompt variables')

  ctx.effect(() => ctx.tools.guard(guard), 'dsh-orchestrator: phase tool guard')

  ctx.effect(() => ctx.on('tools/execute', async (exec, next) => {
    if (!strict && controller.isTurnGuardStopped?.(exec?.agent)) {
      const code = 'ORCHESTRATOR_GUARD_VIOLATION'
      return { isError: true, error: { message: code, info: { name: 'OrchestratorGuard', code } },
        content: [{ type: 'text', text: code }] }
    }
    if (exec?.agent?.id && exec?.name) {
      const sid = controller.resolveParentSessionId?.(exec.agent) || exec.agent.id
      const rt = controller.runtime?.get?.(sid)
      if (rt?.currentStepToolCalls instanceof Map) {
        rt.currentStepToolCalls.set(exec.callId || `exec:${rt.currentStepToolCalls.size}`, String(exec.name))
      }
    }
    const turnSignal = !strict ? controller.getTurnDispatchSignal?.(exec?.agent) : null
    const runNext = () => {
      if (turnSignal instanceof AbortSignal && exec?.signal instanceof AbortSignal) {
        const original = exec.signal
        exec.signal = AbortSignal.any([original, turnSignal])
        return Promise.resolve().then(() => next()).finally(() => { exec.signal = original })
      }
      return next()
    }
    if (!exec || !SHELL_TOOLS.has(String(exec.name || '')) || !exec.arguments || typeof exec.arguments.command !== 'string') {
      return runNext()
    }
    // Already planned and guarded. Do not propose a second command or add
    // asynchronous advisory scans between authorization and the tool body.
    const stopped = (message, reason = message) => {
      if (!strict && controller.shouldStopTurnOnGuard?.(exec?.agent)) {
        controller.triggerOrdinaryTurnGuardStop?.(exec.agent, { toolName: exec?.name, reason })
      }
      return { isError: true, error: { message, info: { name: 'ContractGuard', code: 'CONTRACT_NOT_EXECUTED' } },
        content: [{ type: 'text', text: message }] }
    }
    const planned = controller.contractRuntime?.startPlannedCheck?.(exec)
    if (planned?.denied) return stopped(`Check paused: ${planned.denied}. Not executed. Re-plan.`)
    if (planned) return runNext()
    let iso = null
    let beforeDigests = null
    try {
      iso = controller.prepareBashExecutionIsolation?.(exec, ctx) || null
      if (iso?.workspaceRoot && iso.reason !== 'orchestrator_disabled' && iso.reason !== 'contract_mode_inactive' && iso.reason !== 'no_session') {
        const beforeScan = await scanFilesystemArtifactDigests(iso.workspaceRoot).catch(() => ({ ok: false }))
        beforeDigests = beforeScan.ok ? beforeScan.digests : null
      }
      if (iso?.isoRoot) {
        controller.artifactIsolation.confirmSessionRoot(controller.resolveParentSessionId(exec.agent) || exec.agent.id, iso.isoRoot)
      }
    } catch (err) {
      if (err instanceof IsolationRootError || iso?.isoRoot) {
        const failure = err instanceof IsolationRootError ? err : new IsolationRootError(err)
        const id = controller.resolveParentSessionId(exec.agent) || exec.agent.id
        const rt = controller.runtime.get(id)
        if (rt?.contract) controller.contractRuntime.pauseIsolation(rt, failure, 'execute', id === exec.agent.id ? exec.callId : null)
        return stopped(failure.message)
      }
      iso = null
      beforeDigests = null
    }
    const result = await runNext()
    try {
      if (beforeDigests && iso?.workspaceRoot && iso.reason !== 'orchestrator_disabled' && iso.reason !== 'contract_mode_inactive' && iso.reason !== 'no_session') {
        const afterScan = await scanFilesystemArtifactDigests(iso.workspaceRoot)
        if (afterScan.ok) {
          const created = [...afterScan.digests.entries()]
            .filter(([rel, sha]) => beforeDigests.get(rel) !== sha && !isArtifactPathRequested(rel, iso.requested, iso.targetNormSet))
            .map(([rel]) => rel)
          if (created.length > 0 && typeof exec.deferContext === 'function') {
            const preview = created.slice(0, 5).join(', ') + (created.length > 5 ? ', ...' : '')
            exec.deferContext({
              role: 'user',
              id: randomUUID(),
              source: { kind: 'dsh-orchestrator' },
              content: [{
                type: 'text',
                text: `[dsh-orchestrator] Notice: command generated ${created.length} un-isolated workspace artifact(s) (${preview}). Preserved untouched to avoid deleting user files; clean up or isolate before finishing if not part of deliverables.`,
              }],
            })
          }
        }
      }
    } catch {
      // non-fatal observation notice
    }
    return result
  }), 'dsh-orchestrator: pre-exec artifact isolation')

  ctx.effect(() => () => {
    controller.artifactIsolation?.disposeAll?.()
  }, 'dsh-orchestrator: dispose artifact isolation')

  ctx.effect(() => ctx.on('tools/post-execute', (exec, result, next) => {
    try {
      controller.onToolPostExecute?.(exec, result)
    } catch { /* ignore */ }
    return next()
  }), 'dsh-orchestrator: tool post-execute')

  ctx.effect(() => ctx.on('tools/result', (exec, result) => {
    try {
      controller.onToolResult?.(exec, result)
    } catch { /* ignore */ }
  }), 'dsh-orchestrator: tool frozen result')

  if (!strict && typeof ctx.tools?.include === 'function') {
    const scopedTools = [defineTool(handoffToolDef), contractTool, defineTool(handbackToolDef)]
    const scopedToolMap = new Map(scopedTools.map(def => [def.name, def]))
    const resolveScopedAgent = (scope) => {
      if (!scope || typeof scope !== 'object') return null
      if (typeof scope.id !== 'string' || !scope.id.trim()) return null
      if (!scope.session || typeof scope.session !== 'object' || scope.session.id !== scope.id) return null
      return scope
    }
    ctx.effect(() => ctx.tools.include({
      get(name, scope) {
        const agent = resolveScopedAgent(scope)
        if (!agent) return undefined
        const def = scopedToolMap.get(name)
        if (!def) return undefined
        if (!controller.isToolAdmitted(name, agent)) return undefined
        return name === CONTRACT_TOOL ? resolveContractTool(agent) : def
      },
      getAll(scope) {
        const agent = resolveScopedAgent(scope)
        if (!agent) return []
        return scopedTools
          .filter((t) => controller.isToolAdmitted(t.name, agent))
          .map((t) => (t.name === CONTRACT_TOOL ? resolveContractTool(agent) : t))
          .filter(Boolean)
      },
    }), 'dsh-orchestrator: scoped tools')
  } else if (!strict && typeof ctx.tools?.register === 'function') {
    ctx.logger?.warn?.('[dsh-orchestrator] ctx.tools.include unavailable; falling back to legacy single-arg register without contract tool')
    ctx.effect(() => ctx.tools.register(defineTool(handoffToolDef)), 'dsh-orchestrator: handoff tool')
    ctx.effect(() => ctx.tools.register(defineTool(handbackToolDef)), 'dsh-orchestrator: handback tool')
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (cmdCtx) => {
      cmdCtx.commands.register({
        definitionId: 'dsh-orchestrator',
        name: 'orchestrator',
        description: 'Configure and control two-tier Planner ↔ Executor model orchestration',
        input: { hint: '[status|on|off|mode <auto|inline|isolated>|stop-worker <id>|guard-stop <on|off>|hide-plan-tools <on|off>|exec [once]|plan|pair <p> <e>|usage|slim|brief|export [json|csv]|budget <usd|off>|handback|reset|models]' },
        handler: ({ agent, rawInput }) => {
          const inv = cmdCtx?.invocation ?? ctx?.invocation
          const isLiveOwner = inv?.peer?.principal?.kind === 'owner'
            && inv?.peer?.signal?.aborted === false
            && inv?.signal?.aborted === false
          const ownerHostQuota = isLiveOwner ? hostStreams?.readHostLlmStreamAttempts?.() || null : null
          return handleOrchestratorCommand({
            agent,
            rawInput,
            controller,
            store,
            llm: ctx.llm,
            telemetry,
            canAccessSession,
            ownerHostQuota,
            recoverHostQuota: isLiveOwner ? (opts) => hostStreams?.recoverHostQuota?.(opts) : null,
          })
        },
      })
    })
  }
  return hostStreams
}
