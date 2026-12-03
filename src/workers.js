import { extractShellCommand, extractVerifySubcommands, MUTATING_TOOLS, SHELL_TOOLS } from './protocol.js'

const MAX_FINISHED_WORKERS = 20

/** Normalize a workspace/file path for consistent matching & overlap checks. */
export function normalizeFilePath(p) {
  if (typeof p !== 'string') return ''
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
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

function pathsMatchOrNest(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  if (a.endsWith('/' + b) || b.endsWith('/' + a)) return true
  if (a.startsWith(b + '/') || b.startsWith(a + '/')) return true
  return false
}

/** Return modified files that fall outside the planned `targetFiles` list (empty if `targetFiles` is unset). */
export function computeOutOfBoundsFiles(modifiedFiles, targetFiles) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return []
  if (!Array.isArray(modifiedFiles) || modifiedFiles.length === 0) return []
  const normTargets = targetFiles.map(normalizeFilePath).filter(Boolean)
  if (normTargets.length === 0) return []
  const out = []
  for (const m of modifiedFiles) {
    const nm = normalizeFilePath(m)
    if (!nm) continue
    if (!normTargets.some((t) => pathsMatchOrNest(nm, t))) {
      out.push(nm)
    }
  }
  return [...new Set(out)]
}

/** Detect `targetFiles` overlaps between a new isolated request and currently running workers. */
export function findOverlappingTargets(requestedFiles, runningWorkers) {
  if (!Array.isArray(requestedFiles) || requestedFiles.length === 0) return []
  if (!Array.isArray(runningWorkers) || runningWorkers.length === 0) return []
  const normReq = requestedFiles.map(normalizeFilePath).filter(Boolean)
  if (normReq.length === 0) return []
  const conflicts = []
  for (const w of runningWorkers) {
    if (!w || w.status !== 'running') continue
    const wTargets = (w.targetFiles || []).map(normalizeFilePath).filter(Boolean)
    for (const rf of normReq) {
      if (wTargets.some((wt) => pathsMatchOrNest(rf, wt))) {
        conflicts.push({ file: rf, workerId: w.workerId, summary: w.summary })
      }
    }
  }
  return conflicts
}

/** Build a clean, self-contained task brief for a spawned Isolated Worker. */
export function buildIsolatedWorkerPrompt({ summary, plan, targetFiles = [], verifyCommand = '', replanIf = [] } = {}) {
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
    parts.push('', '## Target Files (stay within scope)', ...targetFiles.map((f) => `- ${f}`))
  }
  if (verifyCommand) {
    parts.push('', '## Verification Command (must run and report exact outcome)', `\`${verifyCommand}\``)
  }
  if (Array.isArray(replanIf) && replanIf.length > 0) {
    parts.push('', '## Escalate / Stop Early If', ...replanIf.map((r) => `- ${r}`))
  }
  parts.push(
    '',
    '## Completion Report',
    'Batch parallel reads/edits. When finished, return a concise factual report listing: (1) files modified, (2) verification command run & result, and (3) any blockers or deviations.',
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
    parts.push('', `Re-run verification: \`${verifyCommand}\``)
  }
  parts.push('', 'Report the updated files and verification result concisely when done.')
  return parts.join('\n')
}

/** Track per-session Isolated Workers, their live telemetry/file edits, and parent lookup. */
export class IsolatedWorkerRegistry {
  constructor() {
    this.byParent = new Map()
    this.childToParent = new Map()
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
    const targetFiles = Array.isArray(record.targetFiles) ? record.targetFiles.map(normalizeFilePath).filter(Boolean) : []
    const verifyCmd = typeof record.verifyCommand === 'string' ? record.verifyCommand.trim() : ''
    const entry = {
      workerId: record.workerId,
      name: record.name || record.workerId,
      summary: record.summary || 'Isolated task',
      executor: record.executor || '',
      status: record.status || 'running',
      startedAt: record.startedAt || Date.now(),
      endedAt: null,
      steps: 0,
      toolCalls: 0,
      toolErrors: 0,
      reworkCount: 0,
      targetFiles,
      modifiedFiles: new Set(),
      verifyCommand: verifyCmd,
      requiredSubcommands: verifyCmd ? extractVerifySubcommands(verifyCmd) : [],
      matchedSubcommands: [],
      verifyPendingCalls: new Map(),
      verifyStatus: verifyCmd ? 'not-observed' : 'not-requested',
      lastError: null,
    }
    map.set(entry.workerId, entry)
    this.childToParent.set(entry.workerId, parentSessionId)
    this._pruneParent(parentSessionId)
    return entry
  }

  _pruneParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return
    const finished = [...map.values()].filter((w) => w.status !== 'running')
    if (finished.length <= MAX_FINISHED_WORKERS) return
    finished.sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt))
    const drop = finished.length - MAX_FINISHED_WORKERS
    for (let i = 0; i < drop; i += 1) {
      map.delete(finished[i].workerId)
      this.childToParent.delete(finished[i].workerId)
    }
  }

  markResumed(workerId, summary) {
    const w = this.getWorker(workerId)
    if (!w) return null
    w.status = 'running'
    w.endedAt = null
    w.reworkCount += 1
    w.lastError = null
    if (summary) w.summary = summary
    if (w.verifyCommand) {
      w.verifyStatus = 'not-observed'
      w.matchedSubcommands = []
      w.verifyPendingCalls.clear()
    }
    return w
  }

  recordChildEvent(childId, event) {
    const w = this.getWorker(childId)
    if (!w || !event) return null
    if (event.type === 'assistant/message') {
      w.steps += 1
      return w
    }
    if (event.type === 'tool/call') {
      w.toolCalls += 1
      const name = String(event.data?.name || '')
      const rawArgs = event.data?.arguments ?? event.data?.args
      const callId = event.data?.callId ?? event.data?.toolCallId
      for (const fp of extractModifiedFilePaths(name, rawArgs)) {
        w.modifiedFiles.add(fp)
      }
      if (callId && SHELL_TOOLS.has(name) && w.verifyCommand) {
        const cmd = extractShellCommand(rawArgs).trim()
        if (cmd === w.verifyCommand) {
          w.verifyPendingCalls.set(callId, w.requiredSubcommands.length > 0 ? w.requiredSubcommands.slice() : [w.verifyCommand])
          w.verifyStatus = 'observed-pending'
        } else if (w.requiredSubcommands.length > 0 && cmd) {
          const execSubs = extractVerifySubcommands(cmd)
          const reqSet = new Set(w.requiredSubcommands)
          if (execSubs.length > 0 && execSubs.every((s) => reqSet.has(s))) {
            w.verifyPendingCalls.set(callId, execSubs)
            if (w.verifyStatus !== 'unconfirmed') w.verifyStatus = 'observed-pending'
          }
        }
      }
      return w
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.callId ?? event.data?.toolCallId ?? event.data?.message?.toolCallId
      const repairCode = event.data?.error?.code
      const unknown = repairCode === 'TOOL_OUTCOME_UNKNOWN' || repairCode === 'TOOL_NOT_STARTED'
      const isErr = Boolean(event.data?.isError || event.data?.error || event.data?.message?.isError || event.data?.result?.isError)
      if (isErr && !unknown) w.toolErrors += 1
      if (callId && w.verifyPendingCalls.has(callId)) {
        const subs = w.verifyPendingCalls.get(callId)
        w.verifyPendingCalls.delete(callId)
        if (unknown) w.verifyStatus = 'unconfirmed'
        else if (isErr) {
          w.verifyStatus = 'failed'
          const failedSet = new Set(subs)
          w.matchedSubcommands = w.matchedSubcommands.filter((s) => !failedSet.has(s))
        } else {
          for (const s of subs) {
            if (!w.matchedSubcommands.includes(s)) w.matchedSubcommands.push(s)
          }
          const allCovered = w.requiredSubcommands.length === 0 || w.requiredSubcommands.every((r) => w.matchedSubcommands.includes(r))
          if (allCovered) w.verifyStatus = 'unconfirmed'
          else if (w.verifyPendingCalls.size === 0) w.verifyStatus = 'not-observed'
        }
      }
      return w
    }
    return w
  }

  markSettled(workerId, { status = 'completed', error = null } = {}) {
    const w = this.getWorker(workerId)
    if (!w) return null
    if (w.status === 'stopped') return w
    w.status = status
    w.endedAt = Date.now()
    if (error) w.lastError = String(error).slice(0, 220)
    return w
  }

  countRunning(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return 0
    let count = 0
    for (const w of map.values()) {
      if (w.status === 'running') count += 1
    }
    return count
  }

  findOverlaps(parentSessionId, targetFiles) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return []
    return findOverlappingTargets(targetFiles, [...map.values()])
  }

  listForParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return []
    return [...map.values()]
      .map((w) => {
        const modifiedFiles = [...w.modifiedFiles]
        return {
          workerId: w.workerId,
          name: w.name,
          summary: w.summary,
          executor: w.executor,
          status: w.status,
          startedAt: w.startedAt,
          endedAt: w.endedAt,
          steps: w.steps,
          toolCalls: w.toolCalls,
          toolErrors: w.toolErrors,
          reworkCount: w.reworkCount,
          targetFiles: w.targetFiles.slice(),
          modifiedFiles,
          outOfBoundsFiles: computeOutOfBoundsFiles(modifiedFiles, w.targetFiles),
          verifyCommand: w.verifyCommand,
          verifyStatus: w.verifyStatus,
          lastError: w.lastError,
        }
      })
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  }

  clearParent(parentSessionId) {
    const map = this.byParent.get(parentSessionId)
    if (!map) return
    for (const wid of map.keys()) this.childToParent.delete(wid)
    this.byParent.delete(parentSessionId)
  }
}
