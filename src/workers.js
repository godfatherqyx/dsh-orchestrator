import { posix } from 'node:path'
import {
  createVerifyState,
  invalidateVerifyOnWrite,
  matchVerifyCallWithCwd,
  resolveVerifyPendingResult,
} from './verify-tracker.js'
import { detectMutatingShellCommand, extractShellCommand, MUTATING_TOOLS, SHELL_TOOLS, trimShellSpaces } from './protocol.js'

const MAX_FINISHED_WORKERS = 20

/** Worker statuses that still own their target files and count as active. */
export function isWorkerActiveStatus(status) {
  return status === 'running' || status === 'stopRequested' || status === 'unconfirmed'
}

/** Normalize a workspace/file path using POSIX normalization (collapsing `..` segments cleanly). */
export function normalizeFilePath(p, workspaceRoot = '') {
  if (typeof p !== 'string') return ''
  let s = p.trim().replace(/\\/g, '/')
  if (!s) return ''
  if (workspaceRoot) {
    const root = workspaceRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    if (root && (s === root || s.startsWith(root + '/'))) {
      s = s.slice(root.length + 1)
    }
  }
  s = s.replace(/^\.\//, '')
  const norm = posix.normalize(s).replace(/\/+$/, '')
  return norm === '.' ? '' : norm
}

/** Extract modified file path(s) from a mutating tool call's arguments. */
export function extractModifiedFilePaths(toolName, rawArgs) {
  if (!MUTATING_TOOLS.has(toolName)) return []
  let parsed = rawArgs
  if (typeof rawArgs === 'string') {
    try { parsed = JSON.parse(rawArgs) } catch { parsed = null }
  }
  if (!parsed || typeof parsed !== 'object') return []

  const found = []
  const direct = parsed.file_path ?? parsed.path ?? parsed.filePath ?? parsed.target_file ?? parsed.targetFile
  if (typeof direct === 'string' && direct.trim()) {
    found.push(normalizeFilePath(direct))
  }
  if (toolName === 'apply_patch') {
    const patchText = parsed.patch ?? parsed.input ?? parsed.content ?? ''
    if (typeof patchText === 'string' && patchText) {
      for (const line of patchText.split('\n')) {
        const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/.exec(line)
        if (m && m[1]) found.push(normalizeFilePath(m[1]))
      }
    }
  }
  return [...new Set(found.filter(Boolean))]
}

/** Exact equality or true directory containment only (never bare filename suffix matching). */
export function pathsMatchOrNest(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  if (a.startsWith(b + '/') || b.startsWith(a + '/')) return true
  return false
}

/** Return modified files that fall outside the planned `targetFiles` list (empty if `targetFiles` is unset). */
export function computeOutOfBoundsFiles(modifiedFiles, targetFiles, workspaceRoot = '') {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return []
  if (!Array.isArray(modifiedFiles) || modifiedFiles.length === 0) return []
  const normTargets = targetFiles.map((t) => normalizeFilePath(t, workspaceRoot)).filter(Boolean)
  if (normTargets.length === 0) return []
  const out = []
  for (const m of modifiedFiles) {
    const nm = normalizeFilePath(m, workspaceRoot)
    if (!nm) continue
    if (!normTargets.some((t) => pathsMatchOrNest(nm, t))) {
      out.push(nm)
    }
  }
  return [...new Set(out)]
}

/**
 * Detect `targetFiles` overlaps (including live `modifiedFiles` and unscoped parallel workers)
 * between a new isolated request and currently running workers.
 */
export function findOverlappingTargets(requestedFiles, runningWorkers, workspaceRoot = '') {
  const active = (Array.isArray(runningWorkers) ? runningWorkers : []).filter((w) => w && isWorkerActiveStatus(w.status))
  if (active.length === 0) return []

  const normReq = (Array.isArray(requestedFiles) ? requestedFiles : [])
    .map((f) => normalizeFilePath(f, workspaceRoot))
    .filter(Boolean)

  if (normReq.length === 0) {
    return [{
      unscoped: true,
      file: '(all workspace files — targetFiles required while another Worker is running)',
      workerId: active[0].workerId,
      summary: active[0].summary,
    }]
  }

  const conflicts = []
  for (const w of active) {
    const wTargets = (w.targetFiles || []).map((t) => normalizeFilePath(t, workspaceRoot)).filter(Boolean)
    const wModified = [...(w.modifiedFiles || [])].map((m) => normalizeFilePath(m, workspaceRoot)).filter(Boolean)
    const wAll = [...new Set([...wTargets, ...wModified])]
    if (wAll.length === 0) {
      conflicts.push({
        unscoped: true,
        file: '(running Worker has no declared targetFiles)',
        workerId: w.workerId,
        summary: w.summary,
      })
      continue
    }
    for (const rf of normReq) {
      if (wAll.some((wt) => pathsMatchOrNest(rf, wt))) {
        conflicts.push({ file: rf, workerId: w.workerId, summary: w.summary })
      }
    }
  }
  return conflicts
}

/** Map a DSH subagent `stopReason` + optional error into a canonical Worker status & history type. */
export function mapStopReasonToWorkerStatus(stopReason, error = null) {
  const r = typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : ''
  if (r === 'aborted' || r === 'cancelled' || r === 'interrupted') {
    return { status: 'stopped', historyType: 'isolated_stopped' }
  }
  if (error || r === 'error' || r === 'failed' || r === 'max-tokens' || r === 'refusal') {
    return { status: 'failed', historyType: 'isolated_failed' }
  }
  return { status: 'completed', historyType: 'isolated_complete' }
}

/** Parse foreground shell failure from structured outcome, event data, or rendered exit markers. */
export function parseShellFailureFromToolResult(event, structuredOutcome = null) {
  if (structuredOutcome) {
    if (structuredOutcome.isError || structuredOutcome.timedOut || structuredOutcome.aborted) return true
    if (structuredOutcome.signal != null) return true
    if (typeof structuredOutcome.exitCode === 'number' && structuredOutcome.exitCode !== 0) return true
  }
  const data = event?.data
  if (data) {
    if (data.isError || data.error || data.message?.isError || data.result?.isError) return true
    if (typeof data.meta?.exitCode === 'number' && data.meta.exitCode !== 0) return true
    if (data.meta?.timedOut || data.meta?.aborted || data.meta?.signal != null) return true
    const content = data.message?.content
    if (Array.isArray(content)) {
      for (const blk of content) {
        if (blk?.type === 'text' && typeof blk.text === 'string') {
          if (/\[(?:exit code:\s*[1-9]\d*|killed by signal:|timed out after )/i.test(blk.text)) {
            return true
          }
        }
      }
    }
  }
  return false
}

/** Build a clean, self-contained task brief for a spawned Isolated Worker. */
export function buildIsolatedWorkerPrompt({ summary, plan, targetFiles = [], verifyCommand = '', criteriaText = '', replanIf = [] } = {}) {
  const parts = [
    `# Isolated Worker Task: ${summary || 'Execute plan'}`,
    '',
    'You are an Isolated Execution Worker spawned by the session Planner.',
    'Complete ONLY the scoped task below cleanly and concisely.',
    '',
    '## Plan',
    plan || '(No plan text provided)',
  ]
  if (Array.isArray(targetFiles) && targetFiles.length > 0) {
    parts.push(
      '',
      '## Target Files (stay within scope)',
      ...targetFiles.map((f) => `- ${f}`),
      '- Do not create stray helper scripts outside Target Files (use inline commands or /tmp if temporary scratch is needed).',
    )
  }
  if (verifyCommand) {
    parts.push('', '## Verification Command (run verbatim without `| tail` or `| head`, report exact outcome)', `\`${verifyCommand}\``)
  } else if (criteriaText) {
    parts.push('', '## Acceptance Criteria (report concrete evidence for each)', criteriaText)
  }
  if (Array.isArray(replanIf) && replanIf.length > 0) {
    parts.push('', '## Escalate / Stop Early If', ...replanIf.map((r) => `- ${r}`))
  }
  parts.push(
    '',
    '## Completion Report',
    '- Batch parallel reads/edits and chain shell checks with `&&`; use a whole-block edit or single script instead of repeated 1-line edits to the same file. Keep execution tight (target <= 30 steps).',
    '- When finished, return a concise factual report listing: (1) files modified, (2) verification command run & result, and (3) any blockers or deviations.',
  )
  return parts.join('\n')
}

/** Build a concise follow-up rework brief when resuming a warm Isolated Worker via `sendMessage`. */
export function buildIsolatedReworkPrompt({ summary, plan, verifyCommand = '' } = {}) {
  const parts = [
    `# Follow-up Fix: ${summary || 'Address review findings'}`,
    '',
    plan || '',
  ]
  if (verifyCommand) {
    parts.push('', `Re-run verification verbatim (no \`| tail\` or \`| head\`): \`${verifyCommand}\``)
  }
  parts.push('', 'Report the updated files and verification result concisely when done.')
  return parts.join('\n')
}

/** Track per-session Isolated Workers, their live telemetry/file edits, and parent lookup. */
export class IsolatedWorkerRegistry {
  constructor() {
    this.byParent = new Map()
    this.childToParent = new Map()
    this._pendingRunStarts = new Map()
    this._nextInstanceGen = 0
  }

  _runPairKey(parentSessionId, childId) {
    return `${parentSessionId}::${childId}`
  }

  /**
   * Bind a host `subagent/start` residency runId to `parentSessionId + id`.
   * Handles `start` arriving before `register()` by caching in `_pendingRunStarts`.
   */
  recordRunStart({ parentSessionId, id, runId, provider = null, local = true } = {}) {
    if (!parentSessionId || !id || typeof runId !== 'string' || !runId.trim()) return null
    const cleanRunId = runId.trim()
    const w = this.getWorker(id)
    if (w && this.getParentSessionId(id) === parentSessionId) {
      if (w.previousRunIds instanceof Set && w.previousRunIds.has(cleanRunId)) return null
      if (w.boundRunId && w.residencyActive === true && w.boundRunId !== cleanRunId) return null
      w.boundRunId = cleanRunId
      w.hostProvider = provider || w.hostProvider || null
      w.hostLocal = Boolean(local)
      w.residencyActive = true
      return w
    }
    if (this._pendingRunStarts.size >= 200) {
      const oldest = this._pendingRunStarts.keys().next().value
      if (oldest) this._pendingRunStarts.delete(oldest)
    }
    const info = { runId: cleanRunId, provider, local: Boolean(local), ts: Date.now() }
    this._pendingRunStarts.set(this._runPairKey(parentSessionId, id), info)
    return null
  }

  consumePendingRunStart(parentSessionId, childId) {
    if (!parentSessionId || !childId) return null
    const key = this._runPairKey(parentSessionId, childId)
    const info = this._pendingRunStarts.get(key) || null
    if (info) this._pendingRunStarts.delete(key)
    return info
  }

  getParentSessionId(childId) {
    return childId ? (this.childToParent.get(childId) || null) : null
  }

  isManagedWorker(childId) {
    return Boolean(childId && this.childToParent.has(childId))
  }

  getWorker(childId) {
    const parentId = this.getParentSessionId(childId)
    if (!parentId) return null
    return this.byParent.get(parentId)?.get(childId) || null
  }

  register(parentSessionId, record) {
    if (!parentSessionId || !record?.workerId) return null
    let map = this.byParent.get(parentSessionId)
    if (!map) {
      map = new Map()
      this.byParent.set(parentSessionId, map)
    }
    const workspaceRoot = typeof record.workspaceRoot === 'string' ? record.workspaceRoot.trim() : ''
    const targetFiles = Array.isArray(record.targetFiles) ? record.targetFiles.map((f) => normalizeFilePath(f, workspaceRoot)).filter(Boolean) : []
    const verifyCmd = typeof record.verifyCommand === 'string' ? trimShellSpaces(record.verifyCommand) : ''
    const verifyCriteria = typeof record.verifyCriteria === 'string' ? record.verifyCriteria.trim() : ''
    const verifyState = createVerifyState(verifyCmd, verifyCriteria)
    const pendingStart = this.consumePendingRunStart(parentSessionId, record.workerId)
    const resolvedRunId = pendingStart?.runId
      || (typeof record.runId === 'string' && record.runId ? record.runId : null)
    const entry = {
      workerId: record.workerId,
      name: record.name || record.workerId,
      summary: record.summary || 'Isolated task',
      executor: record.executor || '',
      workspaceRoot,
      status: record.status || 'running',
      settled: false,
      startedAt: record.startedAt || Date.now(),
      endedAt: null,
      steps: 0,
      waveSteps: 0,
      toolCalls: 0,
      waveToolCalls: 0,
      toolErrors: 0,
      waveToolErrors: 0,
      reworkCount: 0,
      targetFiles,
      modifiedFiles: new Set(),
      turnModifiedFiles: new Set(),
      waveModifiedFiles: new Set(),
      fileEditCounts: new Map(),
      shellWriteCalls: 0,
      waveShellWriteCalls: 0,
      pacingNudgesSent: 0,
      hardCapped: false,
      hardCapReason: null,
      toolOutcomes: new Map(),
      parentTurnSeq: Number.isSafeInteger(record.parentTurnSeq) ? record.parentTurnSeq : 0,
      taskId: typeof record.taskId === 'string' && record.taskId ? record.taskId : null,
      wave: 1,
      instanceGen: ++this._nextInstanceGen,
      stopRequestedAt: null,
      boundRunId: resolvedRunId,
      previousRunIds: new Set(),
      hostProvider: pendingStart?.provider || null,
      hostLocal: pendingStart ? Boolean(pendingStart.local) : null,
      residencyActive: pendingStart ? true : null,
      verifyCommand: verifyState.verifyCommand,
      verifyCriteria: verifyState.verifyCriteria,
      requiredSubcommands: verifyState.requiredSubcommands,
      requiredSpecs: verifyState.requiredSpecs,
      matchedSubcommands: verifyState.matchedSubcommands,
      verifyWorkRev: verifyState.workRev,
      verifyPendingCalls: new Map(),
      verifyStatus: verifyState.status,
      waveVerifyStatus: verifyState.status,
      verifyNotStarted: false,
      lastError: null,
      stopReason: null,
    }
    map.set(entry.workerId, entry)
    this.childToParent.set(entry.workerId, parentSessionId)
    this._pruneParent(parentSessionId)
    return entry
  }

  _pruneParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return
    const finished = [...map.values()].filter((w) => !isWorkerActiveStatus(w.status))
    if (finished.length <= MAX_FINISHED_WORKERS) return
    finished.sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt))
    const drop = finished.length - MAX_FINISHED_WORKERS
    for (let i = 0; i < drop; i += 1) {
      map.delete(finished[i].workerId)
      this.childToParent.delete(finished[i].workerId)
    }
  }

  markResumed(workerId, patchOrSummary) {
    const w = this.getWorker(workerId)
    if (!w) return null
    const patch = typeof patchOrSummary === 'string'
      ? { summary: patchOrSummary }
      : (patchOrSummary && typeof patchOrSummary === 'object' ? patchOrSummary : {})
    w.status = 'running'
    w.settled = false
    w.endedAt = null
    w.stopRequestedAt = null
    if (w.boundRunId) {
      if (!(w.previousRunIds instanceof Set)) w.previousRunIds = new Set()
      w.previousRunIds.add(w.boundRunId)
    }
    const nextRunId = typeof patch.runId === 'string' && patch.runId ? patch.runId : null
    const pendingStart = this.consumePendingRunStart(this.getParentSessionId(workerId), workerId)
    if (nextRunId) {
      w.boundRunId = nextRunId
      w.residencyActive = true
    } else if (pendingStart?.runId) {
      w.boundRunId = pendingStart.runId
      w.residencyActive = true
    } else if (!w.residencyActive) {
      w.boundRunId = null
    }
    w.reworkCount += 1
    w.lastError = null
    w.stopReason = null
    w.wave = (w.wave || 1) + 1
    if (Number.isSafeInteger(patch.parentTurnSeq)) w.parentTurnSeq = patch.parentTurnSeq
    if (patch.taskId !== undefined) w.taskId = typeof patch.taskId === 'string' && patch.taskId ? patch.taskId : null
    w.waveSteps = 0
    w.waveToolCalls = 0
    w.waveToolErrors = 0
    w.waveShellWriteCalls = 0
    w.turnModifiedFiles.clear()
    w.waveModifiedFiles.clear()
    w.fileEditCounts.clear()
    w.pacingNudgesSent = 0
    w.hardCapped = false
    w.hardCapReason = null
    if (typeof patch.workspaceRoot === 'string' && patch.workspaceRoot.trim()) {
      w.workspaceRoot = patch.workspaceRoot.trim()
    }
    if (patch.summary) w.summary = patch.summary
    if (Array.isArray(patch.targetFiles) && patch.targetFiles.length > 0) {
      w.targetFiles = patch.targetFiles.map((f) => normalizeFilePath(f, w.workspaceRoot)).filter(Boolean)
    }
    if (typeof patch.verifyCommand === 'string') {
      const nextVerify = trimShellSpaces(patch.verifyCommand)
      if (nextVerify) {
        const vs = createVerifyState(nextVerify, '')
        w.verifyCommand = vs.verifyCommand
        w.verifyCriteria = ''
        w.requiredSubcommands = vs.requiredSubcommands
        w.requiredSpecs = vs.requiredSpecs
      }
    }
    if (typeof patch.verifyCriteria === 'string' && patch.verifyCriteria.trim()) {
      w.verifyCriteria = patch.verifyCriteria.trim()
      if (!w.verifyCommand) w.verifyStatus = 'criteria-only'
    }
    if (w.verifyCommand) {
      w.verifyStatus = 'not-observed'
      w.waveVerifyStatus = 'not-observed'
      w.verifyNotStarted = false
      w.matchedSubcommands = []
      w.verifyWorkRev = 0
      w.verifyPendingCalls.clear()
    } else {
      w.waveVerifyStatus = w.verifyCriteria ? 'criteria-only' : 'not-requested'
    }
    return w
  }

  recordToolOutcome(childId, callId, outcome) {
    const w = this.getWorker(childId)
    if (!w || !callId || !outcome) return
    w.toolOutcomes.set(callId, outcome)
    if (w.toolOutcomes.size > 100) {
      const first = w.toolOutcomes.keys().next().value
      if (first) w.toolOutcomes.delete(first)
    }
  }

  recordChildEvent(childId, event) {
    const w = this.getWorker(childId)
    if (!w || !event) return null
    if (event.type === 'assistant/message') {
      w.steps += 1
      w.waveSteps = (w.waveSteps || 0) + 1
      return w
    }
    if (event.type === 'tool/call') {
      w.toolCalls += 1
      w.waveToolCalls = (w.waveToolCalls || 0) + 1
      const name = String(event.data?.name || '')
      const rawArgs = event.data?.arguments ?? event.data?.args
      const callId = event.data?.callId ?? event.data?.toolCallId
      let mutatedInCall = false
      for (const fp of extractModifiedFilePaths(name, rawArgs)) {
        const norm = normalizeFilePath(fp, w.workspaceRoot)
        if (!norm) continue
        mutatedInCall = true
        w.modifiedFiles.add(norm)
        w.turnModifiedFiles.add(norm)
        w.waveModifiedFiles.add(norm)
        w.fileEditCounts.set(norm, (w.fileEditCounts.get(norm) || 0) + 1)
      }
      if (SHELL_TOOLS.has(name)) {
        const cmd = trimShellSpaces(extractShellCommand(rawArgs))
        if (cmd && detectMutatingShellCommand(cmd, { shell: name }).mutating) {
          mutatedInCall = true
          w.shellWriteCalls = (w.shellWriteCalls || 0) + 1
          w.waveShellWriteCalls = (w.waveShellWriteCalls || 0) + 1
        }
        if (callId && w.verifyCommand && cmd && !mutatedInCall) {
          const vm = matchVerifyCallWithCwd({
            executedCmd: cmd,
            rawArgs,
            verifyCommand: w.verifyCommand,
            requiredSubcommands: w.requiredSubcommands,
            requiredSpecs: w.requiredSpecs,
            workspaceRoot: w.workspaceRoot,
          })
          if (vm.matched) {
            w.verifyPendingCalls.set(callId, {
              subs: vm.matchedSubs,
              pipedDisplay: vm.pipedDisplay,
              startedAtRev: w.verifyWorkRev || 0,
              expectedCallDir: vm.expectedCallDir,
              explicitCallWorkdir: vm.explicitCallWorkdir,
            })
            if (w.verifyStatus !== 'unconfirmed' && w.verifyStatus !== 'passed') {
              w.verifyStatus = 'observed-pending'
              w.waveVerifyStatus = 'observed-pending'
            }
          }
        }
      }
      if (mutatedInCall) {
        const vs = {
          verifyCommand: w.verifyCommand,
          matchedSubcommands: w.matchedSubcommands,
          workRev: w.verifyWorkRev || 0,
          status: w.verifyStatus,
        }
        invalidateVerifyOnWrite(vs, w.verifyPendingCalls)
        w.verifyWorkRev = vs.workRev
        w.matchedSubcommands = vs.matchedSubcommands
        w.verifyStatus = vs.status
        w.waveVerifyStatus = vs.status
      }
      return w
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.callId ?? event.data?.toolCallId ?? event.data?.message?.toolCallId
      const repairCode = event.data?.error?.code
      const notStarted = repairCode === 'TOOL_NOT_STARTED'
      const outcomeUnknown = repairCode === 'TOOL_OUTCOME_UNKNOWN'
      const structured = callId ? w.toolOutcomes.get(callId) : null
      if (callId) w.toolOutcomes.delete(callId)
      const isErr = !notStarted && !outcomeUnknown && parseShellFailureFromToolResult(event, structured)
      if (isErr) {
        w.toolErrors += 1
        w.waveToolErrors = (w.waveToolErrors || 0) + 1
      }
      if (callId && w.verifyPendingCalls.has(callId)) {
        const pending = w.verifyPendingCalls.get(callId)
        w.verifyPendingCalls.delete(callId)
        const resolved = resolveVerifyPendingResult({
          pending,
          currentWorkRev: w.verifyWorkRev || 0,
          notStarted,
          outcomeUnknown,
          isErr,
          structured,
          workspaceRoot: w.workspaceRoot,
          matchedSubcommands: w.matchedSubcommands,
          requiredSubcommands: w.requiredSubcommands,
          pendingCountAfterDelete: w.verifyPendingCalls.size,
        })
        if (resolved.notStarted) w.verifyNotStarted = true
        w.matchedSubcommands = resolved.matchedSubcommands
        if (resolved.status) w.verifyStatus = resolved.status
        w.waveVerifyStatus = w.verifyStatus
      }
      return w
    }
    return w
  }

  /**
   * Mark an active worker as having received an interrupt acknowledgement.
   * Does NOT settle the worker or release its target files until terminal confirmation arrives.
   */
  markStopRequested(workerId) {
    const w = this.getWorker(workerId)
    if (!w || w.settled) return null
    if (w.status === 'stopRequested') return null
    if (w.status === 'unconfirmed') {
      if (w.stopRequestedAt) return null
      w.stopRequestedAt = Date.now()
      return w
    }
    if (w.status !== 'running') return null
    w.status = 'stopRequested'
    w.stopRequestedAt = Date.now()
    return w
  }

  /**
   * Mark a worker whose external dispatch was accepted but whose outcome/ownership
   * needs reconciliation. Keeps `isWorkerActiveStatus` true so target files stay locked.
   * Preserves union of existing and newly requested targetFiles.
   */
  markUnconfirmed(workerId, patch = {}) {
    const w = this.getWorker(workerId)
    if (!w) return null
    if (typeof patch.workspaceRoot === 'string' && patch.workspaceRoot.trim()) {
      w.workspaceRoot = patch.workspaceRoot.trim()
    }
    if (Array.isArray(patch.targetFiles) && patch.targetFiles.length > 0) {
      const next = patch.targetFiles.map((f) => normalizeFilePath(f, w.workspaceRoot)).filter(Boolean)
      w.targetFiles = [...new Set([...(w.targetFiles || []), ...next])]
    }
    if (typeof patch.summary === 'string' && patch.summary.trim()) {
      w.summary = patch.summary.trim()
    }
    if (patch.advanceWave) {
      w.wave = (w.wave || 1) + 1
      w.boundRunId = null
      w.stopRequestedAt = null
    }
    if (Number.isSafeInteger(patch.parentTurnSeq)) w.parentTurnSeq = patch.parentTurnSeq
    if (patch.taskId !== undefined) w.taskId = typeof patch.taskId === 'string' && patch.taskId ? patch.taskId : null
    w.status = 'unconfirmed'
    w.settled = false
    w.endedAt = null
    return w
  }

  /** Idempotent terminal settlement: returns the worker on the first valid settlement, or `null` if stale/already settled. */
  markSettled(workerId, {
    status = 'completed',
    error = null,
    stopReason = null,
    expectedInstanceGen = null,
    expectedWave = null,
    expectedRunId = null,
    requireRunId = false,
  } = {}) {
    const w = this.getWorker(workerId)
    if (!w || w.settled) return null
    if (expectedInstanceGen != null && w.instanceGen !== expectedInstanceGen) return null
    if (expectedWave != null && (w.wave || 1) !== expectedWave) return null
    const hasRunTracking = w.residencyActive === true
      || w.boundRunId != null
      || (w.previousRunIds instanceof Set && w.previousRunIds.size > 0)
    if (requireRunId && !expectedRunId && hasRunTracking) return null
    if (expectedRunId != null && w.previousRunIds instanceof Set && w.previousRunIds.has(expectedRunId) && w.boundRunId !== expectedRunId) return null
    if (expectedRunId != null && w.boundRunId != null && w.boundRunId !== expectedRunId) return null
    if ((w.status === 'unconfirmed' || (w.reworkCount || 0) > 0) && w.boundRunId == null && expectedRunId != null) return null
    if (expectedRunId == null && expectedInstanceGen == null && expectedWave == null && (w.residencyActive === true || w.status === 'unconfirmed') && w.boundRunId != null) return null
    if (w.boundRunId) {
      if (!(w.previousRunIds instanceof Set)) w.previousRunIds = new Set()
      w.previousRunIds.add(w.boundRunId)
    }
    w.residencyActive = false
    w.settled = true
    w.status = status
    w.endedAt = Date.now()
    w.stopRequestedAt = null
    if (stopReason) w.stopReason = String(stopReason)
    if (error) w.lastError = String(error).slice(0, 220)
    return w
  }

  countRunning(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return 0
    let count = 0
    for (const w of map.values()) {
      if (isWorkerActiveStatus(w.status)) count += 1
    }
    return count
  }

  countRunningForTurn(parentSessionId, turnSeq, batchIds = null) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return 0
    let count = 0
    for (const w of map.values()) {
      if (!isWorkerActiveStatus(w.status)) continue
      if (batchIds && batchIds.size > 0) {
        if (batchIds.has(w.workerId)) count += 1
      } else if ((w.parentTurnSeq || 0) === (turnSeq || 0)) {
        count += 1
      }
    }
    return count
  }

  findOverlaps(parentSessionId, targetFiles, workspaceRoot = '') {
    const map = this.byParent.get(parentSessionId)
    if (!map) return []
    return findOverlappingTargets(targetFiles, [...map.values()], workspaceRoot)
  }

  listForParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return []
    return [...map.values()]
      .map((w) => {
        const modifiedFiles = [...w.modifiedFiles]
        const turnModifiedFiles = [...w.turnModifiedFiles]
        return {
          workerId: w.workerId,
          name: w.name,
          summary: w.summary,
          executor: w.executor,
          status: w.status,
          reattached: Boolean(w.reattached),
          stopReason: w.stopReason,
          startedAt: w.startedAt,
          endedAt: w.endedAt,
          steps: w.steps,
          waveSteps: w.waveSteps || 0,
          toolCalls: w.toolCalls,
          toolErrors: w.toolErrors,
          shellWriteCalls: w.shellWriteCalls || 0,
          waveShellWriteCalls: w.waveShellWriteCalls || 0,
          reworkCount: w.reworkCount,
          targetFiles: w.targetFiles.slice(),
          modifiedFiles,
          outOfBoundsFiles: computeOutOfBoundsFiles(turnModifiedFiles, w.targetFiles, w.workspaceRoot),
          fileEditCounts: Object.fromEntries(w.fileEditCounts),
          hardCapped: Boolean(w.hardCapped),
          hardCapReason: w.hardCapReason || null,
          verifyCommand: w.verifyCommand,
          verifyStatus: w.verifyStatus,
          waveVerifyStatus: w.waveVerifyStatus || w.verifyStatus,
          wave: w.wave || 1,
          instanceGen: w.instanceGen,
          stopRequestedAt: w.stopRequestedAt || null,
          parentTurnSeq: w.parentTurnSeq || 0,
          taskId: w.taskId || null,
          waveModifiedFiles: [...(w.waveModifiedFiles || w.turnModifiedFiles)],
          lastError: w.lastError,
        }
      })
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  }

  restorePersisted(parentSessionId, entry, status = 'running') {
    const wid = entry?.workerId
    if (!parentSessionId || !wid) return null
    const w = this.register(parentSessionId, {
      workerId: wid,
      name: entry.name || wid,
      summary: entry.summary || '',
      executor: entry.executor || '',
      workspaceRoot: entry.workspaceRoot || '',
      targetFiles: Array.isArray(entry.targetFiles) ? entry.targetFiles : [],
      verifyCommand: entry.verifyCommand || '',
    })
    if (!w) return null
    if (typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt)) w.startedAt = entry.startedAt
    if (Number.isSafeInteger(entry.wave) && entry.wave > 0) w.wave = entry.wave
    if (typeof entry.boundRunId === 'string' && entry.boundRunId.trim()) {
      w.boundRunId = entry.boundRunId.trim()
      w.residencyActive = Boolean(entry.residencyActive)
    }
    if (Array.isArray(entry.previousRunIds)) {
      w.previousRunIds = new Set(entry.previousRunIds.filter((r) => typeof r === 'string' && r.trim()).slice(-20))
    }
    if (status === 'unconfirmed' || status === 'stopRequested') {
      w.status = status
      w.settled = false
      w.endedAt = null
      w.reattached = true
    } else if (status !== 'running') {
      w.status = status
      w.settled = true
      w.endedAt = Date.now()
    } else {
      w.reattached = true
    }
    return w
  }

  exportRunningForParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return []
    const out = []
    for (const w of map.values()) {
      if (!isWorkerActiveStatus(w.status)) continue
      out.push({
        workerId: w.workerId,
        name: w.name,
        summary: w.summary,
        executor: w.executor,
        status: w.status,
        wave: w.wave || 1,
        ...(w.boundRunId ? { boundRunId: w.boundRunId } : {}),
        ...(w.residencyActive ? { residencyActive: true } : {}),
        ...(w.previousRunIds instanceof Set && w.previousRunIds.size > 0 ? { previousRunIds: [...w.previousRunIds].slice(-20) } : {}),
        targetFiles: w.targetFiles.slice(),
        verifyCommand: w.verifyCommand,
        startedAt: w.startedAt,
        workspaceRoot: w.workspaceRoot,
      })
    }
    return out
  }

  clearParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return
    for (const wid of map.keys()) this.childToParent.delete(wid)
    this.byParent.delete(parentSessionId)
  }
}
