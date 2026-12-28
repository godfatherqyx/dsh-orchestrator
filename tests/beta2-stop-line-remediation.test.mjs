import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { normalizeEffectiveCheckCwd } from '../src/contract.js'
import { AdmissionReceiptLedger } from '../src/admission-receipts.js'
import { scanFilesystemArtifactDigests } from '../src/artifact-isolation.js'
import { ContractRuntime } from '../src/contract-runtime.js'
import { EvidenceTracker, EVIDENCE_STATUS } from '../src/evidence.js'
import { TelemetryStore } from '../src/telemetry.js'
import { evaluateTaskCohort } from '../src/benchmark-accounting.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'

const hex = (n) => n.toString(16).padStart(64, '0')

function makeMockWiring({ config = {}, quotaPersistence = null, store = null, telemetry = null, controller = null } = {}) {
  const listeners = new Map()
  const toolGuards = []
  let nextCalls = 0
  const ctx = {
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    effect(fn) {
      const clean = fn()
      return typeof clean === 'function' ? clean : () => {}
    },
    tools: {
      guard(fn) {
        toolGuards.push(fn)
        return () => {}
      },
    },
    systemPrompt: {
      section: () => () => {},
      getSectionOrder: () => 0,
    },
    logger: { warn() {} },
  }
  const wired = wireOrchestratorHost({
    ctx,
    defineTool: (d) => d,
    maxHostModelAttempts: config.maxHostModelAttempts,
    quotaPersistence,
    controller: controller || {
      onAgentCreated() {},
      onAgentDisposed() {},
      onSessionEvent() {},
      resolveParentSessionId: () => null,
      isSubagentSession: () => false,
      checkGuard: () => ({ allow: true }),
      runtime: new Map(),
    },
    store: store || { getEffective: () => ({ enabled: false }), getSession: () => null, data: { sessions: {} } },
    telemetry: telemetry || { recordSessionEvent() {} },
    canAccessSession: () => true,
  })
  return {
    wired,
    admit: listeners.get('llm/stream'),
    calls: () => nextCalls,
    next: () => { nextCalls += 1; return 'ok' },
  }
}

test('Stop-line P0-1: strictAdmissionGate rejects non-boolean/async handoff confirmations, missing preconditions, and keeps error messages digit/session-free', () => {
  // Missing maxHostModelAttempts -> locked on install
  const missingCap = makeMockWiring({
    config: { maxHostModelAttempts: undefined },
    quotaPersistence: {
      strictAdmissionGate: true,
      hasPersistHostQuota: true,
      controlledSessionId: 'ctrl-sess-99',
      onUpdate: () => {},
      onAdmission: () => ({ ok: true }),
      onAdmissionHandoff: () => ({ ok: true }),
    },
  })
  assert.equal(missingCap.wired.getAdmissionFaultState().locked, true)
  assert.equal(missingCap.wired.getAdmissionFaultState().reason, 'STRICT_MISSING_ATTEMPT_LIMIT')
  assert.equal(missingCap.wired.checkControlledDispatchAllowed('ctrl-sess-99').ok, false)

  // Missing persistHostQuota -> locked on install
  const missingPersist = makeMockWiring({
    config: { maxHostModelAttempts: 4 },
    quotaPersistence: {
      strictAdmissionGate: true,
      hasPersistHostQuota: false,
      controlledSessionId: 'ctrl-sess-99',
      onUpdate: () => {},
      onAdmission: () => ({ ok: true }),
      onAdmissionHandoff: () => ({ ok: true }),
    },
  })
  assert.equal(missingPersist.wired.getAdmissionFaultState().locked, true)
  assert.equal(missingPersist.wired.getAdmissionFaultState().reason, 'STRICT_MISSING_QUOTA_PERSISTENCE')

  // Reject undefined, {}, { ok: 0 }, and Promise.resolve({ ok: false })
  for (const [label, badReturn] of [
    ['undefined', undefined],
    ['empty-object', {}],
    ['numeric-zero', { ok: 0 }],
    ['promise-false', Promise.resolve({ ok: false })],
    ['promise-true', Promise.resolve({ ok: true })],
  ]) {
    const h = makeMockWiring({
      config: { maxHostModelAttempts: 4 },
      quotaPersistence: {
        strictAdmissionGate: true,
        hasPersistHostQuota: true,
        controlledSessionId: 'ctrl-sess-77',
        used: 0, blocked: 0, events: [], admissions: [],
        onUpdate: () => {},
        onAdmission: () => ({ ok: true }),
        onAdmissionHandoff: () => badReturn,
      },
    })
    let thrown = null
    try {
      h.admit({ sessionId: 'ctrl-sess-77' }, h.next)
    } catch (err) {
      thrown = err
    }
    assert.ok(thrown, `${label} must throw ORCHESTRATOR_REQUEST_LIMIT`)
    assert.equal(thrown.code, 'ORCHESTRATOR_REQUEST_LIMIT')
    assert.equal(/\d/.test(thrown.message), false, `${label} error message must contain zero digits`)
    assert.equal(thrown.message.includes('ctrl-sess-77'), false, `${label} error message must not leak session ID`)
    assert.equal(h.calls(), 0, `${label} must perform zero downstream dispatches`)
    assert.equal(h.wired.getAdmissionFaultState().locked, true)
  }
})

test('Stop-line P0-1: two-process formal index.js cold-start lock preserves used=1 and blocks controlled session (0,0,0) while allowing independent session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-b2-twoproc-'))
  try {
    const entryUrl = new URL('../index.js', import.meta.url).href
    const workerScript = `
      import { registerHooks } from 'node:module'
      const initSym = Symbol.for('test.init')
      const peers = new Map([
        ['@deepseek-ai/cordis', 'export class Service { static init = Symbol.for("test.init"); constructor(ctx) { this.ctx = ctx } }'],
        ['@deepseek-ai/dsh-tools', 'export const defineTool = (x) => x'],
        ['@deepseek-ai/dsh-typert-protocol', 'export const bindTypertRemote = () => ({})'],
        ['@deepseek-ai/schemastery', 'const x = new Proxy({}, { get: () => () => x }); export default x'],
      ])
      const hook = registerHooks({
        resolve(spec, ctx, next) {
          return peers.has(spec)
            ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(peers.get(spec)) }
            : next(spec, ctx)
        },
      })
      const OrchestratorService = (await import(${JSON.stringify(entryUrl)})).default
      hook.deregister()
      const phase = process.argv[1]
      const storageDir = process.argv[2]
      const listeners = new Map()
      let downstream = 0
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name) },
        effect: (fn) => fn(),
        get: () => undefined,
        agents: { list: () => [], get: () => undefined },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        llm: { listProviders: () => [] },
        remoteAccess: { allows: () => true },
        inject: () => {},
      }
      const svc = new OrchestratorService(fakeCtx, {
        storageDir,
        maxHostModelAttempts: 4,
        persistHostQuota: true,
        strictAdmissionGate: true,
        controlledSessionId: 's-ctrl',
      })
      await svc[initSym]()
      const admit = listeners.get('llm/stream')
      if (phase === 'p1') {
        // Admit once on controlled session and simulate crash without closing stream
        admit({ sessionId: 's-ctrl', provider: 'p', model: 'm' }, () => { downstream += 1; return 'ok' })
        const st = svc.getControlledSessionState('s-ctrl')
        const attempts = svc.quotaStore.readPersistedSync()
        console.log(JSON.stringify({ phase, downstream, state: st, attempts }))
      } else {
        let blocked = 0
        for (let i = 0; i < 3; i++) {
          try {
            admit({ sessionId: 's-ctrl', provider: 'p', model: 'm' }, () => { downstream += 1; return 'ok' })
          } catch (e) {
            if (e.code === 'ORCHESTRATOR_REQUEST_LIMIT') blocked += 1
          }
        }
        const ctrlAfter = svc.getControlledSessionState('s-ctrl')
        // Independent new session remains usable and shares global used counter
        let indOk = false
        try {
          admit({ sessionId: 's-independent', provider: 'p', model: 'm' }, () => { indOk = true; return 'ok' })
        } catch {}
        const quotaAfter = svc.quotaStore.readPersistedSync()
        console.log(JSON.stringify({ phase, downstream, blocked, ctrlAfter, indOk, quotaAfter }))
      }
    `
    const runPhase = (phase) => {
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', workerScript, phase, dir], {
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, `phase ${phase} failed: ${res.stderr}`)
      const line = res.stdout.trim().split('\n').pop()
      return JSON.parse(line)
    }
    const p1 = runPhase('p1')
    assert.equal(p1.downstream, 1)
    assert.equal(p1.state.admissionIds.length, 1)
    assert.equal(p1.state.pendingAdmissionIds.length, 1)
    assert.equal(p1.attempts.used, 1)

    const p2 = runPhase('p2')
    assert.equal(p2.downstream, 0)
    assert.equal(p2.blocked, 3)
    assert.equal(p2.ctrlAfter.coldStartLocked, true)
    assert.equal(p2.ctrlAfter.locked, true)
    assert.equal(p2.indOk, true)
    assert.equal(p2.quotaAfter.used, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Stop-line P0-1: 4-bucket lifecycle DTO tracks inFlight, cancelRequested, terminal, and lateReceipts', () => {
  const h = makeMockWiring({
    config: { maxHostModelAttempts: 4 },
    quotaPersistence: {
      strictAdmissionGate: true,
      hasPersistHostQuota: true,
      controlledSessionId: 's-life',
      used: 0, blocked: 0, events: [], admissions: [],
      onUpdate: () => {},
      onAdmission: () => ({ ok: true }),
      onAdmissionHandoff: () => ({ ok: true }),
    },
  })
  h.admit({ sessionId: 's-life' }, h.next)
  const st1 = h.wired.getControlledSessionState('s-life')
  assert.equal(st1.lifecycle.inFlight.length, 1)
  const aid = st1.lifecycle.inFlight[0]
  h.wired.notifyAdmissionClosed({ admissionId: aid, cancelRequested: true, externalTransportStopConfirmed: false })
  const st2 = h.wired.getControlledSessionState('s-life')
  assert.equal(st2.lifecycle.cancelRequested.length, 1)
  assert.equal(st2.externalTransportStopConfirmed, false)
  h.wired.notifyAdmissionClosed({ admissionId: aid, cancelRequested: false, externalTransportStopConfirmed: true })
  const st3 = h.wired.getControlledSessionState('s-life')
  assert.equal(st3.lifecycle.terminal.length, 1)
  assert.equal(st3.externalTransportStopConfirmed, true)
  h.wired.notifyAdmissionAttempt({ admissionId: aid, sessionId: 's-life' })
  const st4 = h.wired.getControlledSessionState('s-life')
  assert.equal(st4.lifecycle.lateReceipts.length, 1)
})

test('Stop-line P0-2: omitted contract cwd normalizes to "." and rejects receipt cwd="pkg" as well as callCwd vs reportedCwd contradiction', () => {
  assert.equal(normalizeEffectiveCheckCwd(undefined), '.')
  assert.equal(normalizeEffectiveCheckCwd(''), '.')
  assert.equal(normalizeEffectiveCheckCwd('  pkg  '), 'pkg')

  const tracker = new EvidenceTracker({
    taskId: 't1',
    workRev: 1,
    writeTargets: ['src/a.js'],
    checks: [{ id: 'c1', when: 'after', command: 'npm test' }], // cwd omitted -> '.'
  })
  assert.equal(tracker.checks.get('c1').cwd, '.')

  // Receipt from subdirectory 'pkg' must fail cwd verification
  tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 1, callId: 'call-1', checkId: 'c1', workRev: 1 })
  const r1 = tracker.recordCallResult({
    sessionId: 's1', generation: 1, wave: 1, callId: 'call-1', checkId: 'c1',
    result: { exitCode: 0, stdout: 'ok' },
    currentWorkRev: 1,
    callCwd: '/repo/pkg',
    reportedCwd: '/repo/pkg',
    explicitCallWorkdir: true,
    requireTrustedCwd: true,
    workspaceRoot: '/repo',
  })
  assert.equal(r1.status, EVIDENCE_STATUS.UNKNOWN)
  assert.equal(r1.reason, 'cwd_mismatch')

  // Contradiction between explicit callCwd and reportedCwd must reject as cwd_mismatch (not missing_cwd)
  tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 1, callId: 'call-2', checkId: 'c1', workRev: 1 })
  const r2 = tracker.recordCallResult({
    sessionId: 's1', generation: 1, wave: 1, callId: 'call-2', checkId: 'c1',
    result: { exitCode: 0, stdout: 'ok' },
    currentWorkRev: 1,
    callCwd: '/repo/pkg',
    reportedCwd: '/repo',
    explicitCallWorkdir: true,
    requireTrustedCwd: true,
    workspaceRoot: '/repo',
  })
  assert.equal(r2.status, EVIDENCE_STATUS.UNKNOWN)
  assert.equal(r2.reason, 'cwd_mismatch')

  // Missing cwd under strict/trusted mode must reject as missing_cwd
  tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 1, callId: 'call-3', checkId: 'c1', workRev: 1 })
  const r3 = tracker.recordCallResult({
    sessionId: 's1', generation: 1, wave: 1, callId: 'call-3', checkId: 'c1',
    result: { exitCode: 0, stdout: 'ok' },
    currentWorkRev: 1,
    callCwd: null,
    reportedCwd: null,
    requireTrustedCwd: true,
    workspaceRoot: '/repo',
  })
  assert.equal(r3.status, EVIDENCE_STATUS.UNKNOWN)
  assert.equal(r3.reason, 'missing_cwd')
})

test('Stop-line P0-3: dual-key (sid, seq: 23) + eventId dedup & conflict across telemetry WAL and benchmark accounting, plus atomic whole-pair link', async () => {
  const mk = (extra = {}) => ({
    ts: 1000, turn: 1, step: 1, seq: 23,
    provider: 'p', model: 'm', role: 'single',
    uncachedInput: 100, cacheRead: 0, cacheWrite: 0, billedInput: 100, output: 10, reasoningTokens: 0, total: 110, cacheHitRate: 0, durationMs: 0,
    ...extra,
  })

  // Compatible pair (one side missing eventId) in BOTH orders -> single step, 0 conflicts
  for (const [label, first, second] of [
    ['gid-first', mk({ eventId: 'evt-23' }), mk({})],
    ['seq-first', mk({}), mk({ eventId: 'evt-23' })],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-p03-compat-${label}-`))
    try {
      const tel = new TelemetryStore({ storageDir: dir })
      await writeFile(tel.walPath, `${JSON.stringify({ sid: 's-23', entry: first })}\n${JSON.stringify({ sid: 's-23', entry: second })}\n`, 'utf8')
      await tel.load()
      assert.equal(tel.walConflicts.length, 0, `${label}: zero conflicts expected`)
      assert.equal(tel.data.sessions['s-23'].steps.length, 1, `${label}: must dedup to 1 step`)
      assert.equal(tel.data.sessions['s-23'].steps[0].eventId, 'evt-23', `${label}: must preserve enriched eventId`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Conflicting pair (same seq: 23, different output) in BOTH orders -> incomplete + cleared attribution
  const admA = hex(0xaa)
  const admB = hex(0xbb)
  for (const [label, first, second] of [
    ['conflict-gid-first', mk({ eventId: 'evt-23', admissionId: admA, output: 10 }), mk({ admissionId: admB, output: 99 })],
    ['conflict-seq-first', mk({ admissionId: admB, output: 99 }), mk({ eventId: 'evt-23', admissionId: admA, output: 10 })],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-p03-conf-${label}-`))
    try {
      const tel = new TelemetryStore({ storageDir: dir })
      await writeFile(tel.walPath, `${JSON.stringify({ sid: 's-23', entry: first })}\n${JSON.stringify({ sid: 's-23', entry: second })}\n`, 'utf8')
      await tel.load()
      assert.ok(tel.walConflicts.length > 0, `${label}: conflict expected`)
      assert.equal(tel.data.sessions['s-23'].cumulativeIncomplete, true)
      const st = tel.data.sessions['s-23'].steps[0]
      assert.equal(st.identityConflict, true)
      assert.equal(st.admissionId, undefined)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Benchmark accounting dual-key dedup (same seq: 23, only one has eventId)
  const pricingOverrides = { 'p/m': { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } }
  const compatCohort = evaluateTaskCohort({
    strategy: 'orch',
    preassignedTasks: ['t1'],
    pricingOverrides,
    runs: [{
      taskId: 't1', sessionId: 's-23', attempt: 1, started: true, delivered: true, externalAccepted: true, internalVerified: true,
      steps: [mk({ eventId: 'evt-23' }), mk({})],
    }],
  })
  assert.equal(compatCohort.totalStepCount, 1)
  assert.equal(compatCohort.eventConflictCount, 0)

  // Atomic whole-pair linkAdmissionToStep: never half-write partner field on mismatch
  const linkDir = await mkdtemp(join(tmpdir(), 'dsh-p03-atomic-'))
  try {
    const tel = new TelemetryStore({ storageDir: linkDir })
    tel.data.sessions['s-atom'] = {
      updatedAt: 1000,
      steps: [mk({ seq: 7, admissionId: admB })],
    }
    const res1 = tel.linkAdmissionToStep({ sessionId: 's-atom', seq: 7, admissionId: admA, reservationId: 'res-A' })
    assert.equal(res1.ok, false)
    assert.equal(res1.reason, 'ADMISSION_ID_CONFLICT')
    assert.equal(tel.data.sessions['s-atom'].steps[0].reservationId, undefined, 'must NOT half-write reservationId when admissionId conflicts')

    tel.data.sessions['s-atom2'] = {
      updatedAt: 1000,
      steps: [mk({ seq: 8, reservationId: 'res-B' })],
    }
    const res2 = tel.linkAdmissionToStep({ sessionId: 's-atom2', seq: 8, admissionId: admA, reservationId: 'res-A' })
    assert.equal(res2.ok, false)
    assert.equal(res2.reason, 'RESERVATION_ID_CONFLICT')
    assert.equal(tel.data.sessions['s-atom2'].steps[0].admissionId, undefined, 'must NOT half-write admissionId when reservationId conflicts')
  } finally {
    await rm(linkDir, { recursive: true, force: true })
  }
})

test('Stop-line exec.concludeTurn: evaluateReviewTurnConclusion gates approved review conclusion on all safety guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conclude-turn-'))
  try {
    await writeFile(join(dir, 'deliverable.txt'), 'ok\n', 'utf8')
    const artifactBaseline = await scanFilesystemArtifactDigests(dir)
    const contract = {
      taskId: 't-conclude',
      generation: 1,
      contractRev: 1,
      workRev: 1,
      owner: 'inline',
      writeTargets: ['deliverable.txt'],
      items: [{ id: 'i1', quote: 'write deliverable', expect: 'file written', verifyBy: 'reviewer', checks: [] }],
      checks: [],
      reviewHint: 'required',
      requestedArtifacts: { coverage: false, cache: false, any: false },
      artifactBaseline,
    }
    const tracker = new EvidenceTracker(contract)
    const reviewRecord = { verdict: 'approved', contractRev: 1, workRev: 1, issueIds: [] }
    const makeEnv = ({
      contractMode = 'on',
      concludeTurn = () => {},
      aborted = false,
      reviewCurrentOk = true,
      nextStep = [],
      pendingActionId = null,
      activeWorkers = 0,
      toolCalls = new Map([['c-rev', 'orchestrator_contract']]),
      visibleDeliveryWorkRev = 1,
    } = {}) => {
      const controller = {
        store: { getEffective: () => ({ contractMode, finalReview: 'smart', reviewer: null }) },
        llm: {},
        workers: { countRunning: () => activeWorkers },
        runtime: new Map(),
        maxFinalReviewRounds: 2,
        _filterExistingOutOfBounds: (list) => list,
        _hasUnmanagedRunningSubagent: () => false,
      }
      const cr = new ContractRuntime(controller)
      cr.reviewCurrent = () => reviewCurrentOk
      const rt = {
        workspaceRoot: dir,
        contract,
        contractTracker: tracker,
        contractLatestReview: reviewRecord,
        contractPendingActionId: pendingActionId,
        contractUnknownSideEffects: false,
        contractBackgroundChecks: new Set(),
        verifyPendingCalls: new Set(),
        contractPendingWriteCalls: new Set(),
        currentStepToolCalls: toolCalls,
        visibleDeliveryWorkRev,
        modifiedFiles: new Set(['deliverable.txt']),
        plannerSelfModifiedFiles: new Set(),
        contractStepsWithoutProgress: 0,
        contractQuotas: {},
        contractDedupedFailures: [],
        contractAdjudicationDone: false,
        contractCancelled: false,
        contractApprovalInvalid: false,
        contractPermissionDenied: false,
        contractMissingCreds: false,
        contractTransientInfraError: false,
        reviewRoundsInTurn: 1,
      }
      const window = { approval: reviewRecord, files: null, failure: null }
      const agent = { id: 's-conclude', inbox: { nextStep } }
      const exec = {
        signal: { aborted },
        ...(concludeTurn ? { concludeTurn } : {}),
      }
      return { cr, agent, exec, rt, window }
    }

    // Positive control
    const okEnv = makeEnv()
    assert.deepEqual(await okEnv.cr.evaluateReviewTurnConclusion({
      agent: okEnv.agent, exec: okEnv.exec, rt: okEnv.rt, sessionId: 's-conclude', contract, window: okEnv.window,
    }), { ok: true })

    // Host without concludeTurn
    const noHost = makeEnv({ concludeTurn: null })
    assert.equal((await noHost.cr.evaluateReviewTurnConclusion({
      agent: noHost.agent, exec: noHost.exec, rt: noHost.rt, sessionId: 's-conclude', contract, window: noHost.window,
    })).reason, 'host_conclude_unsupported')

    // Queued nextStep input
    const queued = makeEnv({ nextStep: [{ type: 'user' }] })
    assert.equal((await queued.cr.evaluateReviewTurnConclusion({
      agent: queued.agent, exec: queued.exec, rt: queued.rt, sessionId: 's-conclude', contract, window: queued.window,
    })).reason, 'pending_input')

    // Sibling tool call in same batch
    const sibling = makeEnv({ toolCalls: new Map([['c-rev', 'orchestrator_contract'], ['c-2', 'read']]) })
    assert.equal((await sibling.cr.evaluateReviewTurnConclusion({
      agent: sibling.agent, exec: sibling.exec, rt: sibling.rt, sessionId: 's-conclude', contract, window: sibling.window,
    })).reason, 'sibling_tool_calls')

    // Missing visible delivery text at current workRev
    const noDelivery = makeEnv({ visibleDeliveryWorkRev: null })
    assert.equal((await noDelivery.cr.evaluateReviewTurnConclusion({
      agent: noDelivery.agent, exec: noDelivery.exec, rt: noDelivery.rt, sessionId: 's-conclude', contract, window: noDelivery.window,
    })).reason, 'no_visible_delivery')

    // Expired / non-current review window or aborted signal
    const expired = makeEnv({ reviewCurrentOk: false })
    assert.equal((await expired.cr.evaluateReviewTurnConclusion({
      agent: expired.agent, exec: expired.exec, rt: expired.rt, sessionId: 's-conclude', contract, window: expired.window,
    })).reason, 'review_not_current')
    const aborted = makeEnv({ aborted: true })
    assert.equal((await aborted.cr.evaluateReviewTurnConclusion({
      agent: aborted.agent, exec: aborted.exec, rt: aborted.rt, sessionId: 's-conclude', contract, window: aborted.window,
    })).reason, 'review_not_current')

    // Active worker still running
    const busyWorker = makeEnv({ activeWorkers: 1 })
    assert.equal((await busyWorker.cr.evaluateReviewTurnConclusion({
      agent: busyWorker.agent, exec: busyWorker.exec, rt: busyWorker.rt, sessionId: 's-conclude', contract, window: busyWorker.window,
    })).reason, 'active_workers')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Stop-line P0-1 entry matrix: strictAdmissionGate without maxHostModelAttempts rejects at llm/stream with 0 downstream/terminal calls and empty events', async () => {
  const entryUrl = new URL('../index.js', import.meta.url).href
  const runScenario = async (config, sessionIds = ['check-local']) => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-b2-entry-matrix-'))
    try {
      const script = `
        import { registerHooks } from 'node:module'
        import { readFileSync, existsSync } from 'node:fs'
        import { join } from 'node:path'
        const initSym = Symbol.for('test.init')
        const peers = new Map([
          ['@deepseek-ai/cordis', 'export class Service { static init = Symbol.for("test.init"); constructor(ctx) { this.ctx = ctx } }'],
          ['@deepseek-ai/dsh-tools', 'export const defineTool = (x) => x'],
          ['@deepseek-ai/dsh-typert-protocol', 'export const bindTypertRemote = () => ({})'],
          ['@deepseek-ai/schemastery', 'const x = new Proxy({}, { get: () => () => x }); export default x'],
        ])
        const hook = registerHooks({
          resolve(spec, ctx, next) {
            return peers.has(spec)
              ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(peers.get(spec)) }
              : next(spec, ctx)
          },
        })
        const OrchestratorService = (await import(${JSON.stringify(entryUrl)})).default
        hook.deregister()
        const storageDir = process.argv[1]
        const cfg = JSON.parse(process.argv[2])
        const sids = JSON.parse(process.argv[3])
        const streamHooks = []
        const cleanups = []
        let downstreamCalls = 0
        let terminalCalls = 0
        let productHooks = 0
        // Ordinary downstream listener registered BEFORE service init
        streamHooks.push({ fn: (opts, next) => { downstreamCalls += 1; return next() }, global: false, prepend: false })
        const fakeCtx = {
          logger: { info() {}, warn() {}, error() {}, debug() {} },
          on: (name, fn, opts) => {
            if (name === 'llm/stream') {
              productHooks += 1
              const rec = { fn, global: Boolean(opts?.global), prepend: Boolean(opts?.prepend) }
              if (rec.prepend) streamHooks.unshift(rec)
              else streamHooks.push(rec)
              return () => {
                const idx = streamHooks.indexOf(rec)
                if (idx >= 0) streamHooks.splice(idx, 1)
              }
            }
            return () => {}
          },
          effect: (fn) => {
            const c = fn()
            if (typeof c === 'function') cleanups.push(c)
            return c
          },
          get: () => undefined,
          agents: { list: () => [], get: () => undefined },
          tools: { guard: () => () => {}, include: () => () => {} },
          systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
          llm: { listProviders: () => [] },
          remoteAccess: { allows: () => true },
          inject: () => {},
        }
        const svc = new OrchestratorService(fakeCtx, { storageDir, ...cfg })
        await svc[initSym]()
        const dispatch = async (options) => {
          let i = 0
          let scopedAdmissionId = null
          const next = () => {
            if (i < streamHooks.length) {
              const cur = streamHooks[i++]
              return cur.fn(options, next)
            }
            terminalCalls += 1
            scopedAdmissionId = svc.getCurrentAdmissionReceipt()?.admissionId || null
            return (async function* () {})()
          }
          const out = next()
          if (out && typeof out[Symbol.asyncIterator] === 'function') {
            for await (const _ of out) {}
          }
          return { scopedAdmissionId }
        }
        const results = []
        for (const sid of sids) {
          const opts = sid === null ? { provider: 'p', model: 'm' } : { sessionId: sid, provider: 'p', model: 'm' }
          try {
            const r = await dispatch(opts)
            results.push({ sid, ok: true, scopedAdmissionId: r.scopedAdmissionId })
          } catch (err) {
            results.push({ sid, ok: false, code: err?.code || null, message: err?.message || String(err) })
          }
        }
        const faultState = svc.getAdmissionFaultState()
        const ctrlState = svc.getControlledSessionState('check-local')
        const attempts = svc.quotaStore?.readPersistedSync?.() || null
        const receipts = svc.getAdmissionReceipts()
        const auditPath = svc.quotaStore ? svc.quotaStore.auditFilePath : null
        const auditLines = auditPath && existsSync(auditPath)
          ? readFileSync(auditPath, 'utf8').trim().split('\\n').filter(Boolean).length
          : 0
        const hooksBeforeDispose = streamHooks.length
        for (const c of cleanups.reverse()) c()
        const hooksAfterDispose = streamHooks.length
        const quotaFileExists = svc.quotaStore ? existsSync(svc.quotaStore.filePath) : false
        console.log(JSON.stringify({
          productHooks,
          downstreamCalls,
          terminalCalls,
          results,
          faultState,
          ctrlState,
          attempts,
          receiptCount: receipts.entries.length,
          auditLines,
          quotaFileExists,
          hooksBeforeDispose,
          hooksAfterDispose,
        }))
      `
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir, JSON.stringify(config), JSON.stringify(sessionIds)], {
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, `scenario failed: ${res.stderr}`)
      return JSON.parse(res.stdout.trim().split('\n').pop())
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Row 1: ordinary mode, persistHostQuota on, no limit -> 1 / 1, no quota listener
  const row1 = await runScenario({ persistHostQuota: true, controlledSessionId: 'check-local' })
  assert.equal(row1.productHooks, 0)
  assert.equal(row1.downstreamCalls, 1)
  assert.equal(row1.terminalCalls, 1)
  assert.equal(row1.receiptCount, 0)
  assert.equal(row1.auditLines, 0)
  assert.equal(row1.quotaFileExists, false)

  // Row 2: strict, persistHostQuota on, limit 2 -> 1 / 1, used=1, consistent IDs
  const row2 = await runScenario({ strictAdmissionGate: true, persistHostQuota: true, maxHostModelAttempts: 2, controlledSessionId: 'check-local' })
  assert.equal(row2.productHooks, 1)
  assert.equal(row2.downstreamCalls, 1)
  assert.equal(row2.terminalCalls, 1)
  assert.equal(row2.attempts.used, 1)
  assert.equal(row2.receiptCount, 1)
  assert.equal(row2.auditLines, 1)
  assert.ok(row2.results[0].scopedAdmissionId)
  assert.equal(row2.ctrlState.admissionIds[0], row2.results[0].scopedAdmissionId)

  // Row 3: strict, persistHostQuota off, limit 2 -> 0 / 0, STRICT_MISSING_QUOTA_PERSISTENCE
  const row3 = await runScenario({ strictAdmissionGate: true, persistHostQuota: false, maxHostModelAttempts: 2, controlledSessionId: 'check-local' })
  assert.equal(row3.productHooks, 1)
  assert.equal(row3.downstreamCalls, 0)
  assert.equal(row3.terminalCalls, 0)
  assert.equal(row3.faultState.locked, true)
  assert.equal(row3.faultState.reason, 'STRICT_MISSING_QUOTA_PERSISTENCE')
  assert.equal(row3.results[0].code, 'ORCHESTRATOR_REQUEST_LIMIT')
  assert.equal(row3.receiptCount, 0)
  assert.equal(row3.auditLines, 0)

  // Row 4: strict, persistHostQuota on, NO limit -> 0 / 0 for controlled, other, missing, and repeated calls
  const row4 = await runScenario(
    { strictAdmissionGate: true, persistHostQuota: true, controlledSessionId: 'check-local' },
    ['check-local', 'other-session', null, 'check-local'],
  )
  assert.equal(row4.productHooks, 1, 'must install llm/stream guard even when maxHostModelAttempts is omitted')
  assert.equal(row4.downstreamCalls, 0, 'downstream listener must NOT be reached')
  assert.equal(row4.terminalCalls, 0, 'terminal sink must NOT be reached')
  assert.equal(row4.faultState.locked, true)
  assert.equal(row4.faultState.reason, 'STRICT_MISSING_ATTEMPT_LIMIT')
  assert.equal(row4.ctrlState.locked, true)
  assert.equal(row4.results.length, 4)
  for (const r of row4.results) {
    assert.equal(r.ok, false)
    assert.equal(r.code, 'ORCHESTRATOR_REQUEST_LIMIT')
    assert.equal(/\d/.test(r.message), false, 'error message must contain zero digits')
  }
  assert.equal(row4.receiptCount, 0)
  assert.equal(row4.auditLines, 0)
  assert.equal(row4.quotaFileExists, false)
  assert.equal(row4.ctrlState.pendingAdmissionIds.length, 0)
  assert.equal(row4.hooksBeforeDispose, 2)
  assert.equal(row4.hooksAfterDispose, 1, 'cleanup must remove the llm/stream guard listener')
})

test('Stop-line P0-1 receipt ledger readFault: ENOENT ok, ENOTDIR/EACCES lock before dispatch, corrupt line separated, and recovery blocked', async () => {
  // Direct unit checks (portable across root/non-root)
  const unitDir = await mkdtemp(join(tmpdir(), 'dsh-b2-rcpt-unit-'))
  try {
    // True missing file (ENOENT) -> ok: true, readFault: false
    const missing = new AdmissionReceiptLedger({ storageDir: unitDir })
    assert.deepEqual(missing.loadSync(), { ok: true, count: 0 })
    assert.equal(missing.readFault, false)

    // ENOTDIR (parent path is a file) -> ok: false, readFault: true
    const fileAsDir = join(unitDir, 'not-a-dir')
    await writeFile(fileAsDir, 'x', 'utf8')
    const enotdir = new AdmissionReceiptLedger({ filePath: join(fileAsDir, 'admission-receipts.jsonl') })
    const enotdirRes = enotdir.loadSync()
    assert.equal(enotdirRes.ok, false)
    assert.equal(enotdir.readFault, true)

    // Corrupt JSON line in readable file -> ok: true, readFault: false, conflict recorded separately
    const corruptDir = await mkdtemp(join(tmpdir(), 'dsh-b2-rcpt-corrupt-'))
    try {
      const corrupt = new AdmissionReceiptLedger({ storageDir: corruptDir })
      await writeFile(corrupt.filePath, '{not json\n', 'utf8')
      const res = corrupt.loadSync()
      assert.equal(res.ok, true)
      assert.equal(corrupt.readFault, false)
      assert.equal(corrupt.conflicts.length, 1)
    } finally {
      await rm(corruptDir, { recursive: true, force: true })
    }
  } finally {
    await rm(unitDir, { recursive: true, force: true })
  }

  // Formal index.js entry tests: readable empty, readable with history, and unreadable-but-appendable
  const entryUrl = new URL('../index.js', import.meta.url).href
  const { chmodSync, openSync, closeSync, readFileSync: readSync } = await import('node:fs')
  const runEntry = async (storageDir, sids) => {
    const script = `
      import { registerHooks } from 'node:module'
      import { readFileSync, existsSync } from 'node:fs'
      const initSym = Symbol.for('test.init')
      const peers = new Map([
        ['@deepseek-ai/cordis', 'export class Service { static init = Symbol.for("test.init"); constructor(ctx) { this.ctx = ctx } }'],
        ['@deepseek-ai/dsh-tools', 'export const defineTool = (x) => x'],
        ['@deepseek-ai/dsh-typert-protocol', 'export const bindTypertRemote = () => ({})'],
        ['@deepseek-ai/schemastery', 'const x = new Proxy({}, { get: () => () => x }); export default x'],
      ])
      const hook = registerHooks({
        resolve(spec, ctx, next) {
          return peers.has(spec)
            ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(peers.get(spec)) }
            : next(spec, ctx)
        },
      })
      const OrchestratorService = (await import(${JSON.stringify(entryUrl)})).default
      hook.deregister()
      const storageDir = process.argv[1]
      const sids = JSON.parse(process.argv[2])
      const streamHooks = []
      let downstreamCalls = 0
      let terminalCalls = 0
      streamHooks.push({ fn: (opts, next) => { downstreamCalls += 1; return next() }, prepend: false })
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: (name, fn, opts) => {
          if (name === 'llm/stream') {
            const rec = { fn, prepend: Boolean(opts?.prepend) }
            if (rec.prepend) streamHooks.unshift(rec)
            else streamHooks.push(rec)
            return () => {}
          }
          return () => {}
        },
        effect: (fn) => fn(),
        get: () => undefined,
        agents: { list: () => [], get: () => undefined },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        llm: { listProviders: () => [] },
        remoteAccess: { allows: () => true },
        inject: () => {},
      }
      const svc = new OrchestratorService(fakeCtx, {
        storageDir,
        strictAdmissionGate: true,
        persistHostQuota: true,
        maxHostModelAttempts: 3,
        controlledSessionId: 'local-quota',
      })
      await svc[initSym]()
      const preFault = svc.getAdmissionFaultState()
      const loadedHistoryCount = svc.admissionReceipts.admissions.size
      const receiptReadFault = svc.admissionReceipts.readFault
      const results = []
      for (const sid of sids) {
        const opts = sid === null ? { provider: 'p', model: 'm' } : { sessionId: sid, provider: 'p', model: 'm' }
        let i = 0
        const next = () => {
          if (i < streamHooks.length) return streamHooks[i++].fn(opts, next)
          terminalCalls += 1
          return (async function* () {})()
        }
        try {
          const out = next()
          if (out && typeof out[Symbol.asyncIterator] === 'function') {
            for await (const _ of out) {}
          }
          results.push({ sid, ok: true })
        } catch (err) {
          results.push({ sid, ok: false, code: err?.code || null })
        }
      }
      const recoveryAttempt = svc.recoverControlledSession({ sessionId: 'local-quota', reason: 'attempt bypass', confirmExternalStop: true })
      const postFault = svc.getAdmissionFaultState()
      const attempts = svc.quotaStore?.readPersistedSync?.() || null
      console.log(JSON.stringify({ preFault, postFault, receiptReadFault, loadedHistoryCount, downstreamCalls, terminalCalls, results, recoveryAttempt, attempts }))
    `
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, storageDir, JSON.stringify(sids)], {
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, `entry failed: ${res.stderr}`)
    return JSON.parse(res.stdout.trim().split('\n').pop())
  }

  // Readable empty
  const emptyDir = await mkdtemp(join(tmpdir(), 'dsh-b2-rcpt-empty-'))
  try {
    const out = await runEntry(emptyDir, ['local-quota'])
    assert.equal(out.preFault.locked, false)
    assert.equal(out.receiptReadFault, false)
    assert.equal(out.loadedHistoryCount, 0)
    assert.equal(out.downstreamCalls, 1)
    assert.equal(out.terminalCalls, 1)
    assert.equal(out.attempts.used, 1)
  } finally {
    await rm(emptyDir, { recursive: true, force: true })
  }

  // Readable with 1 historical admission
  const histLine = `${JSON.stringify({ type: 'admission', ts: 1000, admissionId: hex(0xabc), used: 1, remaining: 2, blocked: 0, sessionId: 'local-quota', auditPersisted: true })}\n`
  const histDir = await mkdtemp(join(tmpdir(), 'dsh-b2-rcpt-hist-'))
  try {
    await writeFile(join(histDir, 'admission-receipts.jsonl'), histLine, 'utf8')
    const out = await runEntry(histDir, ['local-quota'])
    assert.equal(out.preFault.locked, false)
    assert.equal(out.loadedHistoryCount, 1)
    assert.equal(out.downstreamCalls, 1)
    assert.equal(out.terminalCalls, 1)
  } finally {
    await rm(histDir, { recursive: true, force: true })
  }

  // Unreadable-but-appendable ledger (chmod 0o200) — assert only when EACCES + append open both hold
  for (const [label, initialContent] of [['unreadable-empty', ''], ['unreadable-history', histLine]]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-b2-rcpt-${label}-`))
    const ledgerPath = join(dir, 'admission-receipts.jsonl')
    try {
      await writeFile(ledgerPath, initialContent, 'utf8')
      chmodSync(ledgerPath, 0o200)
      let readErrCode = null
      let appendOk = false
      try {
        readSync(ledgerPath, 'utf8')
      } catch (err) {
        readErrCode = err?.code || 'ERR'
      }
      try {
        const fd = openSync(ledgerPath, 'a')
        closeSync(fd)
        appendOk = true
      } catch {
        appendOk = false
      }
      if (readErrCode !== 'EACCES' || !appendOk) {
        // Environment does not enforce write-only mode (e.g. root); skip permission assertion cleanly.
        continue
      }
      const out = await runEntry(dir, ['local-quota', 'other-session', null, 'local-quota'])
      assert.equal(out.preFault.locked, true, `${label}: must lock BEFORE first stream`)
      assert.equal(out.preFault.reason, 'STRICT_RECEIPT_READ_FAULT')
      assert.equal(out.receiptReadFault, true)
      assert.equal(out.downstreamCalls, 0, `${label}: downstream must be 0`)
      assert.equal(out.terminalCalls, 0, `${label}: terminal must be 0`)
      assert.equal(out.attempts.missing, true, `${label}: no quota ledger write allowed`)
      for (const r of out.results) {
        assert.equal(r.ok, false)
        assert.equal(r.code, 'ORCHESTRATOR_REQUEST_LIMIT')
      }
      assert.equal(out.recoveryAttempt.ok, false, `${label}: recovery must NOT bypass receipt read fault`)
      assert.equal(out.postFault.locked, true)
      assert.equal(out.postFault.reason, 'STRICT_RECEIPT_READ_FAULT')
      chmodSync(ledgerPath, 0o600)
      assert.equal(readSync(ledgerPath, 'utf8'), initialContent, `${label}: disk bytes must remain unchanged`)
    } finally {
      try { chmodSync(ledgerPath, 0o600) } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    }
  }
})
