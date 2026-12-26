import { fetchModelCatalog, formatRoute, parseRouteInput, validateRouteAvailable } from './catalog.js'
import { applySessionModePhase } from './session-transitions.js'
import { exportTelemetryReport } from './export.js'
import { calculateStepsCost, extractRuntimeCostsByKey } from './pricing.js'
import { aggregateSessionTelemetry, summarizeSteps } from './telemetry.js'

/** Tokenize command arguments supporting single/double quoted strings. */
function splitArgs(raw) {
  const tokens = []
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g
  let m
  while ((m = re.exec(String(raw || ''))) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3])
  }
  return tokens
}

const progressStages = new Map([
  ['progress_unknown', 'Progress unknown. Next: Check the available evidence.'],
  ['evidence_inconsistent', 'Conflicting evidence. Next: Verify the results before relying on them.'],
  ['guard_stopped', 'Guard stopped the task. Next: Check side effects and reconcile pending actions manually. Do not retry automatically.'],
  ['interrupted_reconcile', 'Interrupted. Next: Check what ran before taking any action. Verify the previous result. Do not resend blindly.'],
  ['environment_blocked', 'Environment blocked. Next: Check the prerequisites.'],
  ['check_failed', 'Check failed. Next: Review the failed check.'],
  ['checking', 'Checking. Next: Wait for the results.'],
  ['awaiting_review_and_human', 'Awaiting review and human confirmation. Next: Obtain both decisions.'],
  ['awaiting_review', 'Awaiting review. Next: Wait for the review decision.'],
  ['awaiting_human', 'Awaiting human confirmation. Next: Ask for confirmation.'],
  ['awaiting_final_review', 'Awaiting final review. Next: Wait for the final decision.'],
  ['paused', 'Paused. Next: Check why work paused.'],
  ['abandoned', 'Abandoned. Next: Confirm whether a new task is needed.'],
  ['completed', 'Completed. Next: Review the deliverables.'],
  ['in_progress', 'In progress. Next: Check the remaining items.'],
])

function progressLine(progress, hasContract) {
  if (progress == null && !hasContract) return null
  const unconfirmed = '- Task progress: Unconfirmed.'
  if (!progress || typeof progress !== 'object' || Array.isArray(progress) || Object.keys(progress).length !== 5
    || !['v', 'stage', 'verified', 'total', 'complete'].every(key => Object.hasOwn(progress, key))) return unconfirmed
  const { v, stage, verified, total, complete } = progress
  if (v !== 1 || !progressStages.has(stage)) return unconfirmed
  const message = progressStages.get(stage)
  if (stage === 'guard_stopped' && complete === false && verified === null && total === null) return `- Task progress: Unconfirmed. ${message}`
  if (stage === 'progress_unknown' || stage === 'evidence_inconsistent') return `- Task progress: ${message}`
  if (!Number.isSafeInteger(verified) || !Number.isSafeInteger(total)
    || verified < 0 || verified > total
    || (stage === 'completed' ? complete !== true || total === 0 || verified !== total : complete !== false)) {
    return unconfirmed
  }
  return `- Task progress: ${verified}/${total} verified. ${message}`
}

function readStatus(controller, sessionId, canAccessSession, ownerHostQuota = null) {
  try {
    if (typeof canAccessSession !== 'function' || canAccessSession(sessionId) !== true) return null
    const snap = controller.getSnapshot(sessionId)
    if (canAccessSession(sessionId) !== true) return null
    const progress = controller.getTaskProgress?.(sessionId, canAccessSession)
    const text = renderStatus(controller, snap, progress, ownerHostQuota)
    return canAccessSession(sessionId) === true ? text : null
  } catch {
    return null
  }
}

function renderStatus(controller, snap, progress, ownerHostQuota = null) {
  const eff = snap.effective
  const s = snap.session
  const caps = snap.hostCapabilities || (typeof controller.getHostCapabilities === 'function' ? controller.getHostCapabilities() : null)
  const workers = Array.isArray(s?.workers) ? s.workers : []
  const runningWorkers = workers.filter((w) => w.status === 'running').length
  const pendingStopWorkers = workers.filter((w) => w.status === 'stopRequested' || w.status === 'unconfirmed').length
  const lines = [
    `DSH Orchestrator: ${eff.enabled ? 'ON' : 'OFF'}`,
    `- Phase: ${s?.phase === 'direct' ? (s.directOnce ? 'direct (once)' : 'direct') : (s?.phase || 'planning')}`,
    `- Execution mode: ${eff.executionMode || 'auto'} (max parallel workers: ${eff.maxParallelWorkers || 3})`,
    `- Planner: ${formatRoute(eff.planner)}`,
    `- Executor: ${formatRoute(eff.executor)}`,
    `- Fallback Executor: ${eff.fallbackExecutor ? formatRoute(eff.fallbackExecutor) : 'none'}`,
    `- Reviewer: ${eff.reviewer ? formatRoute(eff.reviewer) : 'same as Planner'}${eff.reviewer && eff.finalReview === 'off' ? ' (inactive while final-review is off)' : ''}`,
    `- Periodic review: ${eff.reviewEverySteps > 0 ? `every ${eff.reviewEverySteps} executor step(s)` : 'off'}`,
    `- Final review: ${eff.finalReview}`,
    `- Pre-return compact: ${eff.compactBeforePlannerTokens > 0 ? `>= ${Math.round(eff.compactBeforePlannerTokens / 1000)}K on Executor` : 'off'}`,
    `- Error failover: ${eff.failoverConsecutiveErrors > 0 ? `after ${eff.failoverConsecutiveErrors} consecutive errors` : 'off'}`,
    `- Require user approval: ${eff.requireUserApproval ? 'on' : 'off'}`,
    `- Read-only in Plan phase: ${eff.enforceReadOnlyInPlan ? 'on' : 'off'}`,
    `- Block shell in Plan phase: ${eff.blockShellInPlan ? 'on' : 'off'}`,
    `- Stop turn on guard violation: ${eff.stopTurnOnGuardViolation ? 'on' : 'off'}`,
    `- Hide disallowed tools in Plan/Review: ${eff.hideDisallowedToolsInPlan ? 'on' : 'off'}`,
    `- Contract mode: ${eff.contractMode || 'off'}`,
    ownerHostQuota?.enabled
      ? `- Host stream quota (owner): ${ownerHostQuota.used}/${ownerHostQuota.limit} used (${ownerHostQuota.remaining} remaining, ${ownerHostQuota.blocked} blocked${ownerHostQuota.remaining === 0 && ownerHostQuota.used < ownerHostQuota.limit ? ', locked' : ''})`
      : '- The host owner can view llm/stream usage in the sidebar. It is shared across sessions for the plugin lifetime and does not measure HTTP requests or costs.',
  ]
  const progressText = progressLine(progress, Boolean(s?.contract))
  if (progressText) lines.push(progressText)
  if (s?.contract?.scopeNote) lines.push(`- Verification scope: ${s.contract.scopeNote}`)
  if (caps) lines.push(`- Host capabilities: compaction=${caps.compaction ? 'ready' : 'unavailable'}, isolatedWorkers=${caps.subagents && caps.spawnProvider ? 'ready' : 'unavailable'}`)
  if (s?.lastBilledInput > 0) {
    const ch = s.contextHealth
    const cliffNote = ch?.approachingCliff ? ` (approaching ${Math.round(ch.tierCliffTokens / 1000)}K price cliff; run /orchestrator slim)` : ''
    const coolNote = ch?.suggestSlimOnCooling ? ` (cache cooled ${Math.round((ch.coolingIdleSec || 0) / 60)}m; run /orchestrator slim)` : ''
    lines.push(`- Context: ~${Math.round(s.lastBilledInput / 1000)}K${cliffNote}${coolNote}`)
  }
  if (eff.sessionBudgetUsd > 0 || eff.sessionBudgetPlannerSteps > 0) {
    lines.push(`- Soft budget: ${eff.sessionBudgetUsd > 0 ? `$${eff.sessionBudgetUsd}` : 'unlimited USD'} / ${eff.sessionBudgetPlannerSteps > 0 ? `${eff.sessionBudgetPlannerSteps} planner steps` : 'unlimited steps'}`)
  }
  if (s?.suggestedVerifyCommand?.command) lines.push(`- Suggested verify: \`${s.suggestedVerifyCommand.command}\` (${s.suggestedVerifyCommand.source})`)
  if (workers.length > 0) {
    const pendingNote = pendingStopWorkers > 0 ? `, ${pendingStopWorkers} awaiting confirmation` : ''
    lines.push(`- Workers: ${runningWorkers} running${pendingNote} / ${workers.length} total`)
  }
  if (s?.activePlanSummary) lines.push(`- Active plan: ${s.activePlanSummary}`)
  else if (s?.lastInterruptedPlanSummary) lines.push(`- Last interrupted plan: ${s.lastInterruptedPlanSummary}`)
  if (s?.totalHandoffs) lines.push(`- Total handoffs in session: ${s.totalHandoffs}`)
  if (eff.enabled && (!eff.planner || !eff.executor)) {
    lines.push('Warning: Configure both Planner and Executor routes to activate orchestration (e.g. /orchestrator pair openai/gpt-5 deepseek/deepseek-chat).')
  }
  return lines.join('\n')
}

function renderHelp() {
  return [
    'Usage: /orchestrator <subcommand>',
    '  status                             Show current configuration & phase',
    '  on | off                           Enable or disable for this session',
    '  mode <auto|inline|isolated>        Choose inline vs isolated Worker execution',
    '  stop-worker <workerId>             Stop a running Isolated Worker',
    '  exec [once]                        Run simple follow-ups directly on Executor (zero prompt/cache overhead)',
    '  plan                               Return from Direct Executor to Orchestrated Planner mode',
    '  planner <provider/model|model> [effort] [--custom]  Set high-tier Planner model',
    '  executor <provider/model|model> [effort] [--custom] Set low-tier Executor model',
    '  fallback <provider/model|off> [effort] [--custom]   Optional backup Executor on 429/upstream error',
    '  reviewer <provider/model|planner|off> [effort] [--custom] Optional dedicated Final Review model',
    '  pair <planner> <executor> [--custom] Set both for this session; --custom allows unknown IDs',
    '  usage                              Show per-role & per-model token/cost breakdown for this session',
    '  models                             List all available models across DSH providers',
    '  review <N|off>                     Review after every N executor steps',
    '  final-review <smart|always|off>   Control final review when Executor finishes',
    '  compact <120k|off>                 Compact on Executor before Planner when context >= threshold',
    '  slim                               Immediately slim long chat history via cheap Executor',
    '  brief                              Generate a de-noised clean-slate handoff brief',
    '  export [json|csv]                  Export session telemetry & cost audit report',
    '  budget <usd|off> [plannerSteps]    Set soft per-session USD / Planner-step budget caps',
    '  failover <N|off>                   Auto-handback to Planner after N consecutive tool errors',
    '  approve <on|off>                   Toggle user approval prompt before handoff',
    '  guard-stop <on|off>                Abort active turn immediately when a guard blocks a tool',
    '  hide-plan-tools <on|off>           Hide disallowed mutating/CUA tools during Plan/Review',
    '  contract <off|record|on|reconcile> Set contractMode (off/record/on) or reconcile a stalled pending action',
    '  quota [status|recover --confirm [--used N] <reason>] Inspect or recover locked host quota (owner only)',
    '  handback                           Return control to Planner now',
    '  reset                              Clear session overrides back to global defaults',
  ].join('\n')
}

function fmtTokensShort(n) {
  if (!n || n < 1000) return String(n || 0)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`
  return `${(n / 1_000_000).toFixed(2)}M`
}

function renderUsage(sessionTel, overrides, runtimeCostsByKey = {}) {
  if (!sessionTel || !Array.isArray(sessionTel.steps) || sessionTel.steps.length === 0) {
    return 'No step telemetry recorded yet for this session.'
  }
  const sum = sessionTel.summary
  const cost = calculateStepsCost(sessionTel.steps, overrides, runtimeCostsByKey)
  const workerNote = Array.isArray(sessionTel.childSessions) && sessionTel.childSessions.length > 0
    ? ` (includes ${sessionTel.childSessions.length} child worker(s))`
    : ''
  const retryNote = (sum.retryAttemptCount || 0) > 0
    ? `, +${sum.retryAttemptCount} failed/retry attempt(s)`
    : ''
  const lines = [
    `Session usage: ${sum.stepCount} step(s)${workerNote}${retryNote}, ${fmtTokensShort(sum.total)} tokens, $${cost.totalUsd.toFixed(4)}`,
  ]
  const roleLabels = { planner: 'Planner', executor: 'Executor', reviewer: 'Reviewer', single: 'Single' }
  for (const roleKey of ['planner', 'executor', 'reviewer', 'single']) {
    const rb = sum.byRole?.[roleKey]
    if (!rb || (rb.stepCount === 0 && (rb.attemptCount || 0) === 0 && (rb.total || 0) === 0)) continue
    const roleUsd = cost.byRole?.[roleKey] || 0
    const hit = rb.cacheHitRate != null ? `${(rb.cacheHitRate * 100).toFixed(1)}% hit` : '—'
    const roleRetry = (rb.retryAttemptCount || 0) > 0 ? ` (+${rb.retryAttemptCount} attempt(s))` : ''
    lines.push(`\n[${roleLabels[roleKey]}] ${rb.stepCount} step(s)${roleRetry} · ${fmtTokensShort(rb.total)} tok · ${hit} · $${roleUsd.toFixed(4)}`)
    const models = Object.values(sum.byRoleModel?.[roleKey] || {}).sort((a, b) => (b.total - a.total) || a.key.localeCompare(b.key))
    for (const m of models) {
      const mUsd = cost.byRoleModel?.[roleKey]?.[m.key]?.usd ?? 0
      const mHit = m.cacheHitRate != null ? `${(m.cacheHitRate * 100).toFixed(1)}%` : '—'
      const effStr = m.efforts?.length ? ` [${m.efforts.join(', ')}]` : ''
      const mRetry = (m.retryAttemptCount || 0) > 0 ? `+${m.retryAttemptCount}a` : ''
      lines.push(`  - ${m.key}${effStr}: ${m.stepCount}s${mRetry} · total ${fmtTokensShort(m.total)} (unc ${fmtTokensShort(m.uncachedInput)} / cr ${fmtTokensShort(m.cacheRead)} / cw ${fmtTokensShort(m.cacheWrite)} / out ${fmtTokensShort(m.output)}) · hit ${mHit} · $${mUsd.toFixed(4)}`)
    }
  }
  if (Array.isArray(cost.unpricedModels) && cost.unpricedModels.length > 0) {
    let pricedSteps = 0
    let totalSteps = 0
    for (const st of sessionTel.steps) {
      const cnt = st?.isBucket ? Math.max(1, Math.trunc(Number(st.attemptCount || st.stepCount) || 1)) : 1
      totalSteps += cnt
      const mKey = st?.provider && st?.model ? `${st.provider}/${st.model}` : (st?.model || st?.provider || 'unknown')
      if (!cost.unpricedModels.includes(mKey)) pricedSteps += cnt
    }
    lines.push(`\nKnown spend >= $${cost.totalUsd.toFixed(4)} (${pricedSteps}/${totalSteps} steps priced; net savings unavailable). Unpriced models: ${cost.unpricedModels.join(', ')}`)
  }
  if (sessionTel.incomplete) {
    lines.push('\nWarning: cumulative usage history is incomplete (legacy truncated ledger or evicted archive).')
  }
  return lines.join('\n')
}

/** Execute `/orchestrator ...` slash command and return `{ kind, text }`. */
export async function handleOrchestratorCommand({ agent, rawInput, controller, store, llm, telemetry, canAccessSession: statusAccess, runtimeCostsByKey = null, ownerHostQuota = null, recoverHostQuota = null }) {
  const canAccessSession = statusAccess === undefined ? () => true : statusAccess
  const sessionId = agent?.id
  if (!sessionId) {
    return { kind: 'error', text: 'No active session.' }
  }

  const flushPersist = async () => {
    try {
      await store.flush()
      return null
    } catch (err) {
      return `Failed to persist settings: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  const tokens = splitArgs(rawInput)
  const sub = (tokens[0] || 'status').toLowerCase()

  if (sub === 'help' || sub === '-h' || sub === '--help') {
    return { kind: 'success', text: renderHelp() }
  }

  if (sub === 'status') {
    const text = readStatus(controller, sessionId, statusAccess, ownerHostQuota)
    return text === null
      ? { kind: 'error', text: 'Session status unavailable.' }
      : { kind: 'success', text }
  }

  if (sub === 'quota') {
    if (!ownerHostQuota) {
      return { kind: 'error', text: 'Forbidden: only the host owner can inspect or recover the host quota ledger.' }
    }
    const action = (tokens[1] || 'status').toLowerCase()
    if (action === 'status') {
      if (!ownerHostQuota.enabled) {
        return { kind: 'success', text: 'Host stream attempt limit is disabled.' }
      }
      const locked = ownerHostQuota.remaining === 0 && ownerHostQuota.used < ownerHostQuota.limit
      return {
        kind: 'success',
        text: `Host stream quota (owner): ${ownerHostQuota.used}/${ownerHostQuota.limit} used (${ownerHostQuota.remaining} remaining, ${ownerHostQuota.blocked} blocked${locked ? ', locked' : ''}).`,
      }
    }
    if (action === 'recover') {
      const rest = tokens.slice(2)
      const confirmed = rest.includes('--confirm')
      if (!confirmed) {
        return { kind: 'error', text: 'Usage: /orchestrator quota recover --confirm [--used N] <reason>' }
      }
      let floorUsed = 0
      const reasonParts = []
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--confirm') continue
        if (rest[i] === '--used' && rest[i + 1] !== undefined) {
          const parsed = Number(rest[i + 1])
          if (!Number.isSafeInteger(parsed) || parsed < 0) {
            return { kind: 'error', text: '--used must be a non-negative integer.' }
          }
          floorUsed = parsed
          i += 1
          continue
        }
        reasonParts.push(rest[i])
      }
      const reason = reasonParts.join(' ').trim()
      if (reason.length < 3) {
        return { kind: 'error', text: 'Recovery reason is required (at least 3 characters).' }
      }
      if (typeof recoverHostQuota !== 'function') {
        return { kind: 'error', text: 'Host quota recovery is unavailable in this session.' }
      }
      const res = await recoverHostQuota({ reason, floorUsed })
      if (!res?.ok) return { kind: 'error', text: res?.error || 'Quota recovery failed.' }
      return { kind: 'success', text: `Host quota lock recovered (preserved used=${res.used}, blocked=${res.blocked}).` }
    }
    return { kind: 'error', text: 'Usage: /orchestrator quota [status | recover --confirm [--used N] <reason>]' }
  }

  if (sub === 'on') {
    applySessionModePhase(store, sessionId, { enabled: true, entered: true })
    store.updateSession(sessionId, { enabled: true })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncSessionPhaseTools?.(sessionId, agent)
    const eff = store.getEffective(sessionId)
    if (!eff.planner || !eff.executor) {
      return {
        kind: 'success',
        text: `Orchestrator enabled for this session, but models are not both set yet.\nPlanner: ${formatRoute(eff.planner)}\nExecutor: ${formatRoute(eff.executor)}\nRun: /orchestrator pair <planner> <executor>`,
      }
    }
    controller.syncAgentModelForPhase(agent)
    return {
      kind: 'success',
      text: `Orchestrator ON (${formatRoute(eff.planner)} → ${formatRoute(eff.executor)}).`,
    }
  }

  if (sub === 'off') {
    applySessionModePhase(store, sessionId, { enabled: false })
    store.updateSession(sessionId, { enabled: false })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    await controller.stopAllWorkers?.(sessionId)
    controller.clearRuntime(sessionId)
    controller.syncSessionPhaseTools?.(sessionId, agent)
    return { kind: 'success', text: 'Orchestrator OFF for this session.' }
  }

  if (sub === 'exec' || sub === 'direct') {
    const once = (tokens[1] || '').toLowerCase() === 'once'
    const res = controller.setDirectMode(sessionId, once ? 'once' : true, agent)
    if (!res.ok) return { kind: 'error', text: res.error }
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    const eff = store.getEffective(sessionId)
    return {
      kind: 'success',
      text: once
        ? `Direct Executor (1 turn): ${formatRoute(eff.executor)}. Zero context injection; auto-restores Orchestrated mode after this turn (or escalates to Planner if stuck).`
        : `Direct Executor mode ON: ${formatRoute(eff.executor)}. Simple turns stay on Executor with zero prompt/cache overhead (tracked as Single). Use /orchestrator plan to return; auto-escalates to Planner if stuck.`,
    }
  }

  if (sub === 'plan' || sub === 'auto') {
    const preSnap = controller.getSnapshot(sessionId)
    const wasDirect = preSnap?.session?.phase === 'direct'
    const ctxTokens = preSnap?.session?.lastBilledInput || 0
    const res = controller.setDirectMode(sessionId, false, agent)
    if (!res.ok) return { kind: 'error', text: res.error }
    let slimNote = ''
    if (wasDirect && ctxTokens >= 100000 && typeof controller.compactSessionNow === 'function' && controller.getHostCapabilities?.()?.compaction) {
      const cmp = await controller.compactSessionNow(sessionId, agent, { reason: 'direct_exit', targetRoute: store.getEffective(sessionId).planner })
      if (cmp?.compacted) slimNote = ' (auto-slimmed high context before returning to Planner)'
      else if (cmp?.queued) slimNote = ' (queued auto-slim before Planner)'
    }
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    const eff = store.getEffective(sessionId)
    return {
      kind: 'success',
      text: `Returned to Orchestrated mode (Planning on ${formatRoute(eff.planner)})${slimNote}.`,
    }
  }

  if (sub === 'contract') {
    const modeArg = (tokens[1] || '').trim().toLowerCase()
    if (modeArg === 'reconcile') {
      const rest = tokens.slice(2)
      let wantsSettle = false
      let wantsAbandon = false
      let taskId = ''
      let genRaw = ''
      let actionId = ''
      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i]
        if (tok === '--settle') wantsSettle = true
        else if (tok === '--abandon') wantsAbandon = true
        else if (tok === '--task' && rest[i + 1]) taskId = rest[++i]
        else if (tok === '--gen' && rest[i + 1]) genRaw = rest[++i]
        else if (tok === '--action' && rest[i + 1]) actionId = rest[++i]
        else {
          return {
            kind: 'error',
            text: 'Usage: /orchestrator contract reconcile [--settle|--abandon --task <taskId> --gen <generation> --action <pendingActionId>]',
          }
        }
      }
      if (wantsSettle && wantsAbandon) {
        return { kind: 'error', text: 'Pass either --settle or --abandon, never both.' }
      }
      if (!wantsSettle && !wantsAbandon) {
        const info = await controller.inspectContractReconcile(sessionId, { agent })
        if (info.readOnlyProtected) {
          return { kind: 'error', text: 'Contract ledger is read-only protected (newer schema or corrupt backup); cannot reconcile.' }
        }
        const led = info.ledger
        if (!led) {
          return { kind: 'success', text: 'No contract ledger exists for this session.' }
        }
        const q = led.remainingActions || {}
        const quotaStr = `localFix=${q.localFix ?? 0}, adjudicate=${q.adjudicate ?? 0}, postAdjudicateFix=${q.postAdjudicateFix ?? 0}, supplement=${q.supplementBatch ?? 0}, infraRecover=${q.infraRecover ?? 0}`
        const checkLines = (info.sideEffects?.checks || []).map((c) => `  - ${c.id} (${c.when || 'after'}): ${c.status}`).join('\n') || '  (none)'
        const lines = [
          `Contract Reconcile Inspection (session: ${sessionId})`,
          `- Task: ${led.taskId} (gen=${led.generation || 1}, contractRev=${led.contractRev || 1}, workRev=${led.workRev || 0}, owner=${led.owner || 'inline'})`,
          `- Status: work=${led.workStatus}, verify=${led.verificationStatus}, outcome=${led.outcome || 'none'}`,
          `- Pending action: ${led.pendingActionId || 'none'}`,
          `- Risks: ${(led.riskIds || []).join(', ') || 'none'}`,
          `- Remaining quotas: ${quotaStr}`,
          `- Deduped failures: ${(led.dedupedFailures || []).join(', ') || 'none'}`,
          `- Checks:\n${checkLines}`,
          `- Modified files in runtime: ${info.sideEffects?.modifiedFiles?.length ? info.sideEffects.modifiedFiles.join(', ') : 'none'}`,
          `- Safety checks: inFlightCalls=${info.inFlightCalls}, runningWorkers=${info.runningWorkers}, writerStopped=${info.writerStopped}, matchingTerminalEvidence=${info.hasMatchingTerminalEvidence}`,
        ]
        if (!led.pendingActionId) {
          lines.push('No pending action requires reconciliation.')
        } else if (info.inFlightCalls > 0 || !info.writerStopped) {
          lines.push('Action blocked until active execution/workers stop and in-flight tool calls reach 0.')
        } else if (info.hasMatchingTerminalEvidence) {
          lines.push(`Confirm settle: /orchestrator contract reconcile --settle --task "${led.taskId}" --gen ${led.generation || 1} --action "${led.pendingActionId}"`)
        } else {
          lines.push(`No matching terminal evidence found. After verifying workspace side effects, confirm unverified abandon:\n/orchestrator contract reconcile --abandon --task "${led.taskId}" --gen ${led.generation || 1} --action "${led.pendingActionId}"`)
        }
        return { kind: 'success', text: lines.join('\n') }
      }
      if (!taskId || !genRaw || !actionId || !/^\d+$/.test(genRaw)) {
        return {
          kind: 'error',
          text: 'Explicit confirmation requires --task <taskId> --gen <generation> --action <pendingActionId>. Run `/orchestrator contract reconcile` first to inspect exact values.',
        }
      }
      const res = await controller.reconcileContractPendingAction(sessionId, {
        mode: wantsSettle ? 'settle' : 'abandon',
        taskId,
        generation: Number(genRaw),
        actionId,
        agent,
      })
      if (!res.ok) return { kind: 'error', text: res.error }
      const flushErr = await flushPersist()
      if (flushErr) return { kind: 'error', text: flushErr }
      if (res.idempotent) {
        return { kind: 'success', text: `Already reconciled (${actionId}); current session state unchanged.` }
      }
      return {
        kind: 'success',
        text: wantsSettle
          ? `Settled pending action ${actionId} with matched terminal evidence.`
          : `Abandoned pending action ${actionId} (archived as unverified; original taskId/quotas/audit preserved). New contract tasks can now be submitted.`,
      }
    }
    if (!['off', 'record', 'on'].includes(modeArg)) {
      return { kind: 'error', text: 'Usage: /orchestrator contract <off|record|on|reconcile>' }
    }
    store.updateSession(sessionId, { contractMode: modeArg })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncSessionPhaseTools?.(sessionId, agent)
    return {
      kind: 'success',
      text: modeArg === 'off'
        ? 'Contract mode set to OFF (new contract dispatches disabled immediately).'
        : `Contract mode set to ${modeArg.toUpperCase()} (applies from the next new task).`,
    }
  }

  if (sub === 'models') {
    const catalog = await fetchModelCatalog(llm)
    if (catalog.providers.length === 0) {
      return { kind: 'error', text: 'No LLM providers are currently registered in DSH.' }
    }
    const lines = ['Available models across DSH providers:']
    for (const p of catalog.providers) {
      lines.push(`\n[${p.id}] ${p.name}`)
      if (p.models.length === 0) {
        lines.push('  (no models advertised)')
      } else {
        for (const m of p.models) {
          const efforts = m.reasoningEfforts?.length
            ? ` [efforts: ${m.reasoningEfforts.map((e) => e.id).join(', ')}]`
            : ''
          lines.push(`  - ${p.id}/${m.id} (${m.name})${efforts}`)
        }
      }
    }
    if (catalog.failures.length > 0) {
      lines.push('\nUnavailable providers:')
      for (const f of catalog.failures) lines.push(`  - ${f.id}: ${f.message}`)
    }
    return { kind: 'success', text: lines.join('\n') }
  }

  if (sub === 'usage') {
    if (!telemetry) return { kind: 'success', text: 'No step telemetry recorded yet for this session.' }
    let rtCosts = runtimeCostsByKey
    if (!rtCosts && llm && typeof llm.listProviders === 'function') {
      try {
        const cat = await fetchModelCatalog(llm)
        rtCosts = extractRuntimeCostsByKey(cat)
      } catch {
        rtCosts = {}
      }
    }
    const overrides = store.getPricingOverrides()
    const agg = aggregateSessionTelemetry(telemetry, sessionId, {
      canAccessSession,
      overrides,
      runtimeCostsByKey: rtCosts || {},
    })
    const cum = typeof telemetry.getCumulativeUsageEntries === 'function'
      ? telemetry.getCumulativeUsageEntries(sessionId, { canAccessSession })
      : null
    const useCum = Boolean(cum && (cum.prunedStepCount > 0 || (Array.isArray(cum.entries) && cum.entries.length > agg.steps.length)))
    const usageModel = useCum
      ? {
          ...agg,
          steps: cum.entries,
          summary: summarizeSteps(cum.entries),
          incomplete: Boolean(cum.incomplete),
        }
      : { ...agg, incomplete: Boolean(cum?.incomplete) }
    return { kind: 'success', text: renderUsage(usageModel, overrides, rtCosts || {}) }
  }

  if (sub === 'planner' || sub === 'executor' || sub === 'reviewer' || sub === 'fallback' || sub === 'fallback-executor' || (sub === 'set' && ['planner', 'executor', 'reviewer', 'fallback', 'fallback-executor'].includes(tokens[1]))) {
    const rawRole = sub === 'set' ? tokens[1].toLowerCase() : sub
    const role = (rawRole === 'fallback' || rawRole === 'fallback-executor') ? 'fallbackExecutor' : rawRole
    const argStart = sub === 'set' ? 2 : 1
    const filtered = tokens.filter((t) => t !== '--custom')
    const rawModel = filtered[argStart]
    const rawEffort = filtered[argStart + 1]
    const customOk = tokens.includes('--custom')
    if (!rawModel) {
      return { kind: 'error', text: `Usage: /orchestrator ${rawRole} <provider/model|model${role === 'reviewer' ? '|planner|off' : (role === 'fallbackExecutor' ? '|off' : '')}> [reasoningEffort]` }
    }
    if (role === 'reviewer' && ['planner', 'clear', 'off', 'none', 'same'].includes(rawModel.toLowerCase())) {
      store.updateSession(sessionId, { reviewer: null })
      controller.bumpConfigGen?.(sessionId)
      controller.syncAgentModelForPhase(agent)
      return { kind: 'success', text: 'Reviewer cleared (final review will use Planner).' }
    }
    if (role === 'fallbackExecutor' && ['clear', 'off', 'none'].includes(rawModel.toLowerCase())) {
      store.updateSession(sessionId, { fallbackExecutor: null })
      controller.bumpConfigGen?.(sessionId)
      return { kind: 'success', text: 'Fallback Executor cleared.' }
    }
    const catalog = await fetchModelCatalog(llm)
    const parsed = parseRouteInput(rawModel, catalog, rawEffort, { requireCustom: !customOk, allowLiveProvider: true })
    if (!parsed.ok) return { kind: 'error', text: parsed.error }
    let avail = validateRouteAvailable(llm, parsed.route, catalog)
    if (!avail.ok) return { kind: 'error', text: avail.error }
    // Only a live-confirmed catalog model is used without explicit consent.
    const roleTitle = role === 'planner' ? 'Planner' : (role === 'executor' ? 'Executor' : (role === 'fallbackExecutor' ? 'Fallback Executor' : 'Reviewer'))
    if (!customOk && (avail.status === 'custom' || avail.status === 'unverified')) {
      const want = parsed.route.provider && parsed.route.model
        ? `${parsed.route.provider}/${parsed.route.model}`
        : (parsed.route.model || '')
      return {
        kind: 'error',
        text: `${roleTitle} ${want} is ${avail.status}. Re-run with --custom to use it explicitly.`,
      }
    }
    const routeNote = avail.status === 'custom' || avail.status === 'unverified'
      ? ` (${avail.status} model — explicit --custom acknowledged)`
      : ''

    store.updateSession(sessionId, { [role]: parsed.route })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    if (role === 'executor' && typeof controller.onExecutorRouteUpdated === 'function') {
      controller.onExecutorRouteUpdated(sessionId)
    }
    controller.syncAgentModelForPhase(agent)
    const inactiveHint = role === 'reviewer' && store.getEffective(sessionId).finalReview === 'off'
      ? ' (Note: final-review is currently off; enable smart or always for Reviewer to run.)'
      : ''
    return {
      kind: 'success',
      text: `${roleTitle} set to ${formatRoute(parsed.route)}${routeNote}.${inactiveHint}`,
    }
  }

  if (sub === 'pair') {
    const filtered = tokens.filter((t) => t !== '--custom')
    const rawPlanner = filtered[1]
    const rawExecutor = filtered[2]
    if (!rawPlanner || !rawExecutor) {
      return { kind: 'error', text: 'Usage: /orchestrator pair <plannerRoute> <executorRoute> [--custom]' }
    }
    const catalog = await fetchModelCatalog(llm)
    const customOk = tokens.includes('--custom')
    const pRes = parseRouteInput(rawPlanner, catalog, undefined, { requireCustom: !customOk, allowLiveProvider: true })
    if (!pRes.ok) return { kind: 'error', text: `Planner: ${pRes.error}` }
    const eRes = parseRouteInput(rawExecutor, catalog, undefined, { requireCustom: !customOk, allowLiveProvider: true })
    if (!eRes.ok) return { kind: 'error', text: `Executor: ${eRes.error}` }

    const pAvail = validateRouteAvailable(llm, pRes.route, catalog)
    if (!pAvail.ok) return { kind: 'error', text: `Planner: ${pAvail.error}` }
    const eAvail = validateRouteAvailable(llm, eRes.route, catalog)
    if (!eAvail.ok) return { kind: 'error', text: `Executor: ${eAvail.error}` }
    if (!customOk) {
      const wantConsent = []
      if (pAvail.status === 'custom' || pAvail.status === 'unverified') wantConsent.push(`Planner (${pAvail.status})`)
      if (eAvail.status === 'custom' || eAvail.status === 'unverified') wantConsent.push(`Executor (${eAvail.status})`)
      if (wantConsent.length > 0) {
        return { kind: 'error', text: `${wantConsent.join(' and ')} could not be confirmed against the current catalog. Re-run with --custom to use them explicitly.` }
      }
    }

    applySessionModePhase(store, sessionId, { enabled: true, entered: true })
    store.updateSession(sessionId, {
      enabled: true,
      planner: pRes.route,
      executor: eRes.route,
    })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncAgentModelForPhase(agent)
    return {
      kind: 'success',
      text: `Orchestrator ON: ${formatRoute(pRes.route)} → ${formatRoute(eRes.route)}`,
    }
  }

  if (sub === 'review') {
    const val = (tokens[1] || '').toLowerCase()
    if (!val) return { kind: 'error', text: 'Usage: /orchestrator review <N|off>' }
    const n = val === 'off' || val === '0' ? 0 : Number.parseInt(val, 10)
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      return { kind: 'error', text: 'Review interval must be 0..100 or "off".' }
    }
    store.updateSession(sessionId, { reviewEverySteps: n })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    return {
      kind: 'success',
      text: n === 0 ? 'Periodic checkpoint review turned off.' : `Periodic review set to every ${n} executor step(s).`,
    }
  }

  if (sub === 'final-review' || sub === 'final') {
    const val = (tokens[1] || '').toLowerCase()
    const mapped = val === 'on' || val === 'always' ? 'always'
      : val === 'off' ? 'off'
      : (val === 'smart' || val === 'auto') ? 'smart'
      : null
    if (!mapped) return { kind: 'error', text: 'Usage: /orchestrator final-review <smart|always|off>' }
    store.updateSession(sessionId, { finalReview: mapped })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    return { kind: 'success', text: `Final review set to ${mapped}.` }
  }

  if (sub === 'compact') {
    const raw = (tokens[1] || '').toLowerCase()
    if (!raw) return { kind: 'error', text: 'Usage: /orchestrator compact <120k|off>' }
    let threshold
    if (raw === 'off' || raw === '0') {
      threshold = 0
    } else if (/^\d+k$/.test(raw)) {
      threshold = Number.parseInt(raw.slice(0, -1), 10) * 1000
    } else if (/^\d+$/.test(raw)) {
      threshold = Number.parseInt(raw, 10)
    } else {
      return { kind: 'error', text: 'Usage: /orchestrator compact <120k|off> (e.g. 120k, 80k, off)' }
    }
    store.updateSession(sessionId, { compactBeforePlannerTokens: threshold })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    const eff = store.getEffective(sessionId)
    return {
      kind: 'success',
      text: eff.compactBeforePlannerTokens > 0
        ? `Pre-return compact set to >= ${Math.round(eff.compactBeforePlannerTokens / 1000)}K tokens on Executor.`
        : 'Pre-return compact turned off.',
    }
  }

  if (sub === 'failover') {
    const raw = (tokens[1] || '').toLowerCase()
    if (!raw) return { kind: 'error', text: 'Usage: /orchestrator failover <N|off> (0..10)' }
    const n = raw === 'off' || raw === '0' ? 0 : Number.parseInt(raw, 10)
    if (!Number.isFinite(n) || n < 0 || n > 10) {
      return { kind: 'error', text: 'Failover threshold must be 0..10 or "off".' }
    }
    store.updateSession(sessionId, { failoverConsecutiveErrors: n })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    return {
      kind: 'success',
      text: n === 0 ? 'Consecutive error auto-failover turned off.' : `Auto-failover set to ${n} consecutive tool errors.`,
    }
  }

  if (sub === 'approve') {
    const val = (tokens[1] || '').toLowerCase()
    if (val !== 'on' && val !== 'off') return { kind: 'error', text: 'Usage: /orchestrator approve <on|off>' }
    store.updateSession(sessionId, { requireUserApproval: val === 'on' })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncSessionPhaseTools?.(sessionId, agent)
    return { kind: 'success', text: `User approval gate before handoff ${val}.` }
  }

  if (sub === 'guard-stop') {
    const val = (tokens[1] || '').toLowerCase()
    if (val !== 'on' && val !== 'off') return { kind: 'error', text: 'Usage: /orchestrator guard-stop <on|off>' }
    store.updateSession(sessionId, { stopTurnOnGuardViolation: val === 'on' })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncSessionPhaseTools?.(sessionId, agent)
    if (flushErr) return { kind: 'error', text: flushErr }
    return { kind: 'success', text: `Stop turn on guard violation ${val}.` }
  }

  if (sub === 'hide-plan-tools') {
    const val = (tokens[1] || '').toLowerCase()
    if (val !== 'on' && val !== 'off') return { kind: 'error', text: 'Usage: /orchestrator hide-plan-tools <on|off>' }
    store.updateSession(sessionId, { hideDisallowedToolsInPlan: val === 'on' })
    controller.bumpConfigGen?.(sessionId)
    controller.syncPhaseToolVisibility?.(agent)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    return { kind: 'success', text: `Hide disallowed tools in Plan/Review ${val}.` }
  }

  if (sub === 'mode') {
    const val = (tokens[1] || '').toLowerCase()
    if (val !== 'auto' && val !== 'inline' && val !== 'isolated') {
      return { kind: 'error', text: 'Usage: /orchestrator mode <auto|inline|isolated>' }
    }
    store.updateSession(sessionId, { executionMode: val })
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncSessionPhaseTools?.(sessionId, agent)
    return { kind: 'success', text: `Execution mode set to ${val}.` }
  }

  if (sub === 'slim' || (sub === 'compact' && (tokens[1] || '').toLowerCase() === 'now')) {
    if (typeof controller.compactSessionNow !== 'function') {
      return { kind: 'error', text: 'Host compaction is unavailable.' }
    }
    const res = await controller.compactSessionNow(sessionId, agent, { reason: 'manual' })
    if (!res?.ok) return { kind: 'error', text: res?.error || 'Failed to slim session history.' }
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    if (res.queued) {
      return { kind: 'success', text: 'Queued history slimming on cheap Executor right after this turn.' }
    }
    if (res.alreadyCompacting) {
      return { kind: 'info', text: 'History slimming is already in progress.' }
    }
    const savedK = Math.round((res.savedTokens || 0) / 1000)
    return {
      kind: 'success',
      text: savedK > 0 ? `Slimmed ~${savedK}K tokens via cheap Executor.` : 'Slimmed session history via cheap Executor.',
    }
  }

  if (sub === 'brief') {
    if (typeof controller.generateCleanSlateBrief !== 'function') {
      return { kind: 'error', text: 'Clean-slate brief is unavailable.' }
    }
    const agg = telemetry ? aggregateSessionTelemetry(telemetry, sessionId, { canAccessSession }) : null
    const res = controller.generateCleanSlateBrief(sessionId, agg?.summary || null)
    if (!res?.ok) return { kind: 'error', text: res?.error || 'Failed to generate brief.' }
    return { kind: 'success', text: res.brief }
  }

  if (sub === 'export') {
    const fmt = (tokens[1] || 'json').toLowerCase() === 'csv' ? 'csv' : 'json'
    const agg = telemetry ? aggregateSessionTelemetry(telemetry, sessionId, { canAccessSession }) : { steps: [], summary: null }
    const rep = exportTelemetryReport({
      format: fmt,
      scope: 'session',
      sessionId,
      sessionDetail: {
        sessionId,
        billingMode: store.getEffective(sessionId)?.billingMode || 'auto',
        steps: agg.steps || [],
        summary: agg.summary || null,
      },
    })
    return { kind: 'success', text: `${rep.filename}\n\n${rep.content.slice(0, 4000)}${rep.content.length > 4000 ? '\n...(truncated)' : ''}` }
  }

  if (sub === 'budget') {
    const rawUsd = (tokens[1] || '').toLowerCase()
    if (!rawUsd) return { kind: 'error', text: 'Usage: /orchestrator budget <usd|off> [plannerSteps]' }
    if (rawUsd === 'off' || rawUsd === '0') {
      store.updateSession(sessionId, { sessionBudgetUsd: 0, sessionBudgetPlannerSteps: 0 })
      controller.bumpConfigGen?.(sessionId)
      const flushErr = await flushPersist()
      if (flushErr) return { kind: 'error', text: flushErr }
      return { kind: 'success', text: 'Session budget caps turned off.' }
    }
    const usdVal = Number(rawUsd)
    if (!Number.isFinite(usdVal) || usdVal < 0) return { kind: 'error', text: 'Budget USD must be a non-negative number or "off".' }
    const patch = { sessionBudgetUsd: usdVal }
    if (tokens[2] !== undefined) {
      const stepsVal = Number(tokens[2])
      if (!Number.isFinite(stepsVal) || stepsVal < 0) return { kind: 'error', text: 'Planner step budget must be a non-negative integer.' }
      patch.sessionBudgetPlannerSteps = Math.trunc(stepsVal)
    }
    store.updateSession(sessionId, patch)
    controller.bumpConfigGen?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    const eff = store.getEffective(sessionId)
    return {
      kind: 'success',
      text: `Session budget updated: $${eff.sessionBudgetUsd} USD${eff.sessionBudgetPlannerSteps > 0 ? `, ${eff.sessionBudgetPlannerSteps} Planner steps` : ''}.`,
    }
  }

  if (sub === 'stop-worker') {
    const workerId = tokens[1] || ''
    if (!workerId) return { kind: 'error', text: 'Usage: /orchestrator stop-worker <workerId>' }
    const res = await controller.stopWorker(sessionId, workerId)
    if (!res?.ok) return { kind: 'error', text: res?.error || 'Failed to stop worker.' }
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    if (res.stopRequested) {
      return { kind: 'success', text: `Stop requested for Worker ${workerId}. Target files remain locked until terminal confirmation.` }
    }
    return { kind: 'success', text: `Stopped Worker ${workerId}.` }
  }

  if (sub === 'handback') {
    const res = controller.forceHandback(sessionId, agent)
    if (res && res.ok === false) {
      return { kind: 'error', text: res.error || 'Failed to hand back to Planner.' }
    }
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    const eff = store.getEffective(sessionId)
    return {
      kind: 'success',
      text: `Returned to Planning phase (${formatRoute(eff.planner)}).`,
    }
  }

  if (sub === 'reset') {
    store.resetSessionOverrides(sessionId)
    controller.bumpConfigGen?.(sessionId)
    controller.clearTurnGuardStop?.(sessionId)
    const flushErr = await flushPersist()
    if (flushErr) return { kind: 'error', text: flushErr }
    controller.syncAgentModelForPhase(agent)
    controller.syncSessionPhaseTools?.(sessionId, agent)
    const text = readStatus(controller, sessionId, statusAccess, ownerHostQuota)
    return { kind: 'success', text: text === null ? 'Session overrides cleared.' : `Session overrides cleared.\n${text}` }
  }

  return { kind: 'error', text: `Unknown subcommand "${sub}".\n${renderHelp()}` }
}
