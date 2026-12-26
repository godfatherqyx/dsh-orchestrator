import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  extractVerifySubcommandSpecs,
  matchVerifyCommand,
  trimShellSpaces,
} from './protocol.js'

function canonicalizeDir(dir, base = '') {
  if (!dir) return ''
  const abs = base ? resolve(base, dir) : resolve(dir)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function resolveSimpleRelativeDir(currentDir, rawTarget) {
  const target = String(rawTarget || '').trim()
  if (!target) return { ok: false }
  if (target === '-' || /[`$~]/.test(target) || target.includes('\n') || target.includes('\r')) {
    return { ok: false }
  }
  const cleanCurrent = currentDir && currentDir !== '.' ? currentDir : '.'
  const joined = target.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(target)
    ? resolve(target)
    : resolve(cleanCurrent === '.' ? '.' : cleanCurrent, target)
  return { ok: true, dir: joined }
}

/**
 * Extract directory-aware subcommand specs for an executed command given a call base directory.
 * Returns `null` when a `cd` target is ambiguous (e.g. shell expansion or `cd -`).
 */
export function extractExecutedSubcommandSpecs(command, callBaseDir = '') {
  if (typeof command !== 'string' || !trimShellSpaces(command)) return []
  const rawSpecs = extractVerifySubcommandSpecs(command)
  if (!Array.isArray(rawSpecs) || rawSpecs.length === 0) return []
  const baseAbs = callBaseDir ? canonicalizeDir(callBaseDir) : ''
  return rawSpecs.map((spec) => {
    if (!spec || spec.relDir == null) return { sub: spec?.sub || '', absDir: null, relDir: null }
    if (!baseAbs) return { sub: spec.sub, absDir: null, relDir: spec.relDir }
    const absDir = canonicalizeDir(spec.relDir, baseAbs)
    return { sub: spec.sub, absDir, relDir: spec.relDir }
  })
}

export function extractCallWorkdir(rawArgs) {
  const parsed = typeof rawArgs === 'string'
    ? (() => { try { return JSON.parse(rawArgs) } catch { return null } })()
    : (rawArgs && typeof rawArgs === 'object' ? rawArgs : null)
  if (!parsed) return ''
  const raw = parsed.workdir ?? parsed.cwd
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * Initialize or reset a verify tracker state object for `inline` or `isolated` execution.
 */
export function createVerifyState(verifyCommand = '', verifyCriteria = '') {
  const cmd = typeof verifyCommand === 'string' ? trimShellSpaces(verifyCommand) : ''
  const criteria = typeof verifyCriteria === 'string' ? verifyCriteria.trim() : ''
  const specs = cmd ? extractVerifySubcommandSpecs(cmd) : []
  const subCounts = new Map()
  for (const s of specs) subCounts.set(s.sub, (subCounts.get(s.sub) || 0) + 1)
  const requiredSubcommands = specs.map((s) => (subCounts.get(s.sub) > 1 ? `${s.relDir ?? '?'}::${s.sub}` : s.sub))
  return {
    verifyCommand: cmd,
    verifyCriteria: criteria,
    requiredSubcommands,
    requiredSpecs: specs,
    matchedSubcommands: [],
    workRev: 0,
    status: cmd ? 'not-observed' : (criteria ? 'criteria-only' : 'not-requested'),
  }
}

/**
 * Unconditionally advance `workRev` and invalidate any partial/passed/pending
 * verification evidence whenever a mutating tool call occurs.
 *
 * Importantly, when prior status was `not-observed` after partial subcommand A
 * passed, we clear `matchedSubcommands` and keep `not-observed` so a subsequent
 * B-only run cannot merge with stale A. When prior status was `passed` or
 * `observed-pending`, we transition to `stale` (never `unconfirmed`).
 */
export function invalidateVerifyOnWrite(state, pendingCalls) {
  if (!state) return
  state.workRev = (state.workRev || 0) + 1
  if (pendingCalls && typeof pendingCalls.values === 'function') {
    for (const entry of pendingCalls.values()) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        entry.staleByWrite = true
      }
    }
  }
  if (!state.verifyCommand) return
  if (Array.isArray(state.matchedSubcommands)) {
    state.matchedSubcommands = []
  }
  if (state.status === 'passed' || state.status === 'observed-pending') {
    state.status = 'stale'
    if (pendingCalls && typeof pendingCalls.clear === 'function') {
      pendingCalls.clear()
    }
  }
}

/**
 * Match a shell tool call against a planned verify command with strict effective-directory binding.
 * Returns `{ matched, matchedSubs, pipedDisplay, cwdMismatch, expectedCallDir }`.
 */
export function matchVerifyCallWithCwd({
  executedCmd,
  rawArgs,
  verifyCommand,
  requiredSubcommands = [],
  requiredSpecs = null,
  workspaceRoot = '',
}) {
  const cmd = typeof executedCmd === 'string' ? trimShellSpaces(executedCmd) : ''
  const planCmd = typeof verifyCommand === 'string' ? trimShellSpaces(verifyCommand) : ''
  if (!cmd || !planCmd) {
    return { matched: false, matchedSubs: [], pipedDisplay: false, cwdMismatch: false, expectedCallDir: '' }
  }

  const callWorkdir = extractCallWorkdir(rawArgs)
  const explicitCallWorkdir = Boolean(callWorkdir)
  const wsCanonical = workspaceRoot ? canonicalizeDir(workspaceRoot) : ''
  const expectedCallDir = callWorkdir
    ? (wsCanonical ? canonicalizeDir(callWorkdir, wsCanonical) : canonicalizeDir(callWorkdir))
    : wsCanonical

  const planSpecs = Array.isArray(requiredSpecs) && requiredSpecs.length > 0
    ? requiredSpecs
    : extractVerifySubcommandSpecs(planCmd)
  const subCounts = new Map()
  for (const ps of planSpecs) subCounts.set(ps.sub, (subCounts.get(ps.sub) || 0) + 1)
  const planKeyByIdx = planSpecs.map((ps, idx) => {
    if (Array.isArray(requiredSubcommands) && requiredSubcommands.length === planSpecs.length) {
      return requiredSubcommands[idx]
    }
    return subCounts.get(ps.sub) > 1 ? `${ps.relDir ?? '?'}::${ps.sub}` : ps.sub
  })
  const plainReqSubs = Array.from(new Set(planSpecs.map((ps) => ps.sub)))

  const baseMatch = matchVerifyCommand(cmd, planCmd, plainReqSubs)
  if (!baseMatch.matched) {
    return { matched: false, matchedSubs: [], pipedDisplay: false, cwdMismatch: false, expectedCallDir }
  }

  // Enforce effective directory equality for every matched subcommand when workspaceRoot
  // or explicit call workdir / cd segments exist.
  const execSpecs = extractVerifySubcommandSpecs(cmd)

  // If either plan or executed command has ambiguous `cd` (e.g. shell variable / `cd -`),
  // refuse directory-equivalence merging across calls.
  if (planSpecs.some((s) => s.ambiguousDir) || execSpecs.some((s) => s.ambiguousDir)) {
    return { matched: false, matchedSubs: [], pipedDisplay: false, cwdMismatch: true, expectedCallDir }
  }

  if (wsCanonical || explicitCallWorkdir || execSpecs.some((s) => s.relDir && s.relDir !== '.')) {
    const resolvePlanDir = (ps) => (
      ps.relDir && ps.relDir !== '.'
        ? (wsCanonical ? canonicalizeDir(ps.relDir, wsCanonical) : ps.relDir)
        : (wsCanonical || '.')
    )
    const resolveExecDir = (es) => {
      if (!es || !es.relDir || es.relDir === '.') return expectedCallDir || '.'
      const base = expectedCallDir || wsCanonical
      return base ? canonicalizeDir(es.relDir, base) : es.relDir
    }
    const planEntries = planSpecs.map((ps, idx) => ({
      sub: ps.sub,
      dir: resolvePlanDir(ps),
      key: planKeyByIdx[idx],
    }))

    const matchedDirKeys = []
    const usedPlanIndices = new Set()
    if (execSpecs.length > 0 && execSpecs.every((es) => planEntries.some((pe) => pe.sub === es.sub))) {
      for (const es of execSpecs) {
        const actualDir = resolveExecDir(es)
        const matchIdx = planEntries.findIndex((pe, idx) => (
          !usedPlanIndices.has(idx) && pe.sub === es.sub && Boolean(pe.dir && actualDir && pe.dir === actualDir)
        ))
        if (matchIdx < 0) {
          return { matched: false, matchedSubs: [], pipedDisplay: false, cwdMismatch: true, expectedCallDir }
        }
        usedPlanIndices.add(matchIdx)
        matchedDirKeys.push(planEntries[matchIdx].key)
      }
    } else {
      for (const matchedSub of baseMatch.matchedSubs) {
        const matchingExecs = execSpecs.filter((item) => item.sub === matchedSub)
        const candidateDir = matchingExecs.length > 0
          ? resolveExecDir(matchingExecs[0])
          : (execSpecs.length === 1 ? resolveExecDir(execSpecs[0]) : (expectedCallDir || '.'))
        const matchIdx = planEntries.findIndex((pe, idx) => (
          !usedPlanIndices.has(idx) && pe.sub === matchedSub && Boolean(pe.dir && candidateDir && pe.dir === candidateDir)
        ))
        if (matchIdx < 0) {
          const fallbackIdx = planEntries.findIndex((pe) => pe.sub === matchedSub && Boolean(pe.dir && candidateDir && pe.dir === candidateDir))
          if (fallbackIdx < 0) {
            return { matched: false, matchedSubs: [], pipedDisplay: false, cwdMismatch: true, expectedCallDir }
          }
          matchedDirKeys.push(planEntries[fallbackIdx].key)
          continue
        }
        usedPlanIndices.add(matchIdx)
        matchedDirKeys.push(planEntries[matchIdx].key)
      }
    }
    return {
      matched: true,
      matchedSubs: matchedDirKeys.length > 0 ? matchedDirKeys : baseMatch.matchedSubs,
      pipedDisplay: baseMatch.pipedDisplay,
      cwdMismatch: false,
      expectedCallDir,
      explicitCallWorkdir,
    }
  }

  return {
    matched: true,
    matchedSubs: baseMatch.matchedSubs,
    pipedDisplay: baseMatch.pipedDisplay,
    cwdMismatch: false,
    expectedCallDir,
    explicitCallWorkdir,
  }
}

/**
 * Resolve a tool/result outcome for a pending verify call, enforcing:
 * - result-time `structured.cwd` agreement when available,
 * - write invalidation (`staleByWrite` or `startedAtRev < currentWorkRev`),
 * - preserving `unconfirmed` strictly for legacy piped display commands & TOOL_OUTCOME_UNKNOWN.
 */
export function resolveVerifyPendingResult({
  pending,
  currentWorkRev = 0,
  notStarted = false,
  outcomeUnknown = false,
  isErr = false,
  structured = null,
  workspaceRoot = '',
  matchedSubcommands = [],
  requiredSubcommands = [],
  pendingCountAfterDelete = 0,
}) {
  const subs = Array.isArray(pending) ? pending : (pending?.subs || [])
  const pipedDisplay = Boolean(!Array.isArray(pending) && pending?.pipedDisplay)
  const startedAtRev = (!Array.isArray(pending) && typeof pending?.startedAtRev === 'number')
    ? pending.startedAtRev
    : currentWorkRev
  const staleByWrite = Boolean((!Array.isArray(pending) && pending?.staleByWrite) || startedAtRev < currentWorkRev)
  const nextMatched = Array.isArray(matchedSubcommands) ? matchedSubcommands.slice() : []
  const revoke = (list) => {
    const drop = new Set(list)
    return nextMatched.filter((s) => !drop.has(s))
  }

  if (notStarted) {
    return {
      notStarted: true,
      matchedSubcommands: nextMatched,
      status: (pendingCountAfterDelete === 0 && nextMatched.length === 0) ? 'not-observed' : null,
      clearCallId: true,
    }
  }
  if (outcomeUnknown) {
    return {
      notStarted: false,
      matchedSubcommands: requiredSubcommands.length > 1 ? revoke(subs) : nextMatched,
      status: 'unconfirmed',
      clearCallId: true,
    }
  }
  if (isErr) {
    return {
      notStarted: false,
      matchedSubcommands: revoke(subs),
      status: 'failed',
      clearCallId: true,
    }
  }

  // Reject results whose actual reported cwd disagrees with the planned/expected call cwd.
  const resultCwd = typeof structured?.cwd === 'string' && structured.cwd.trim() ? structured.cwd.trim() : ''
  const expectedCallDir = (!Array.isArray(pending) && typeof pending?.expectedCallDir === 'string') ? pending.expectedCallDir : ''
  const explicitCallWorkdir = Boolean(!Array.isArray(pending) && pending?.explicitCallWorkdir)
  if (resultCwd && expectedCallDir && (workspaceRoot || explicitCallWorkdir)) {
    const actualResDir = workspaceRoot ? canonicalizeDir(resultCwd, workspaceRoot) : canonicalizeDir(resultCwd)
    const expDir = workspaceRoot ? canonicalizeDir(expectedCallDir, workspaceRoot) : canonicalizeDir(expectedCallDir)
    if (actualResDir !== expDir) {
      return {
        notStarted: false,
        matchedSubcommands: revoke(subs),
        status: nextMatched.length > 0 ? 'stale' : 'not-observed',
        clearCallId: true,
        cwdMismatch: true,
      }
    }
  }

  if (staleByWrite) {
    return {
      notStarted: false,
      matchedSubcommands: revoke(subs),
      status: 'stale',
      clearCallId: true,
    }
  }

  const cleanExitZero = !pipedDisplay
    && structured
    && typeof structured.exitCode === 'number'
    && structured.exitCode === 0
    && !structured.timedOut
    && !structured.aborted
    && structured.signal == null
    && !structured.emptyTestSuite
    && !structured.allTestsSkipped
    && !structured.truncated

  if (!cleanExitZero) {
    return {
      notStarted: false,
      matchedSubcommands: revoke(subs),
      status: 'unconfirmed',
      clearCallId: true,
    }
  }

  for (const s of subs) {
    if (!nextMatched.includes(s)) nextMatched.push(s)
  }
  const allCovered = requiredSubcommands.length === 0 || requiredSubcommands.every((r) => nextMatched.includes(r))
  if (allCovered) {
    return {
      notStarted: false,
      matchedSubcommands: nextMatched,
      status: 'passed',
      clearCallId: true,
      passedNow: true,
    }
  }
  return {
    notStarted: false,
    matchedSubcommands: nextMatched,
    status: pendingCountAfterDelete === 0 ? 'not-observed' : null,
    clearCallId: pendingCountAfterDelete === 0,
  }
}

export { resolveSimpleRelativeDir }
