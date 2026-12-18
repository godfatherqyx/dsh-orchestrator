import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONTRACT_TOOL, validateContractSubmit } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { decide } from '../src/decision.js'
import { EVIDENCE_STATUS, EvidenceTracker } from '../src/evidence.js'
import { buildToolDefinitions, wireOrchestratorHost } from '../src/host-wiring.js'
import { buildContractProtocolSection } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }
const REVIEWER = { provider: 'openai', model: 'gpt-6.2-rev' }

function freezeDeep(obj) {
  if (!obj || typeof obj !== 'object') return obj
  Object.freeze(obj)
  for (const v of Object.values(obj)) freezeDeep(v)
  return obj
}

function createM4Harness(dir, { sessionId = 'sess-m4-1', withReviewer = false, finalReview = 'smart' } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  trackDirStores(dir, [store, telemetry, contracts])

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-rev' }]
      : [{ id: 'hy4flash-free' }]),
  }
  const hostListeners = new Map()
  const agentListeners = new Map()
  const controller = new OrchestratorController({ store, llm, contracts })

  const agent = {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, header: { cwd: dir } },
    model: {
      provider: PLANNER.provider,
      model: PLANNER.model,
      current() { return { provider: this.provider, model: this.model } },
      select(sel) { this.provider = sel.provider; this.model = sel.model },
    },
    steered: [],
    steer(m) { this.steered.push(m) },
    followup() {},
    ctx: {
      on: (ev, fn) => {
        const l = agentListeners.get(ev) || []
        l.push(fn)
        agentListeners.set(ev, l)
        return () => {}
      },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of agentListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [agent], get: (id) => (id === sessionId ? agent : undefined) },
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => {
      const l = hostListeners.get(ev) || []
      l.push(fn)
      hostListeners.set(ev, l)
      return () => {}
    },
    effect: (fn) => { fn() },
  }

  let step = 0
  const emitHost = (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) fn(...args)
  }
  const emitHostAsync = async (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) await fn(...args)
  }

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        finalReview,
        planner: PLANNER,
        executor: EXECUTOR,
        ...(withReviewer ? { reviewer: REVIEWER } : {}),
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
      emitHost('agent/created', { agent })
    },
    claim(text, turn = 1) {
      controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
    },
    emitContractToolCall(callId, args = {}) {
      emitHost('session/event', agent.session, {
        type: 'tool/call',
        data: { turn: 1, step: ++step, callId, name: CONTRACT_TOOL, arguments: JSON.stringify(args) },
      })
    },
    async emitWrite(filePath, content = 'updated\n') {
      const callId = `m4-w-${++step}`
      emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name: 'edit', arguments: JSON.stringify({ filePath }) } })
      await writeFile(join(dir, filePath), content, 'utf8')
      const resObj = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'edited' }] }
      await emitHostAsync('tools/post-execute', { agent, callId }, resObj, async () => ({ kind: 'accept' }))
      emitHost('tools/result', { agent, callId }, freezeDeep(resObj))
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: false } })
    },
    async emitBash(command, exitCode = 0, stdoutText = '1 passed') {
      const callId = `m4-b-${++step}`
      emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name: 'bash', arguments: JSON.stringify({ command }) } })
      const resObj = {
        isError: false,
        value: { kind: 'foreground', cwd: dir, exitCode, stdout: { text: stdoutText, truncated: false }, stderr: { text: '', truncated: false } },
        content: [{ type: 'text', text: stdoutText }],
        meta: { cwd: dir },
      }
      await emitHostAsync('tools/post-execute', { agent, callId }, resObj, async () => ({ kind: 'accept' }))
      emitHost('tools/result', { agent, callId }, freezeDeep(resObj))
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: false } })
    },
    async emitNoopRead(filePath) {
      const callId = `m4-r-${++step}`
      emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name: 'read', arguments: JSON.stringify({ filePath }) } })
      const resObj = { isError: false, value: { content: 'same' }, content: [{ type: 'text', text: 'same' }] }
      await emitHostAsync('tools/post-execute', { agent, callId }, resObj, async () => ({ kind: 'accept' }))
      emitHost('tools/result', { agent, callId }, freezeDeep(resObj))
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: false } })
    },
  }
}

test('M4 #1: verifyBy validation, backward compatibility, and conflict guards', () => {
  const userText = 'Fix bug, keep README accurate, and pick naming'
  // Valid machine / reviewer / human items + legacy judgment: true
  const okRes = validateContractSubmit({
    plan: 'Fix and document',
    writeTargets: ['a.js', 'README.md'],
    items: [
      { id: 'it-m', quote: 'Fix bug', expect: 'tests pass', checks: ['c1'] },
      { id: 'it-r', quote: 'keep README accurate', expect: 'docs match code', verifyBy: 'reviewer' },
      { id: 'it-h', quote: 'pick naming', expect: 'user picks name', judgment: true },
    ],
    checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
  }, { userText })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.contract.items[0].verifyBy, 'machine')
  assert.equal(okRes.contract.items[0].judgment, false)
  assert.equal(okRes.contract.items[1].verifyBy, 'reviewer')
  assert.equal(okRes.contract.items[1].judgment, false)
  assert.equal(okRes.contract.items[2].verifyBy, 'human')
  assert.equal(okRes.contract.items[2].judgment, true)

  // Invalid verifyBy value rejected
  const badVal = validateContractSubmit({
    plan: 'Fix',
    items: [{ id: 'it-1', quote: 'Fix bug', expect: 'ok', verifyBy: 'auto' }],
    checks: [],
  }, { userText })
  assert.equal(badVal.ok, false)
  assert.ok(badVal.errors.some((e) => e.code === 'INVALID_VALUE'))

  // Conflicting verifyBy + judgment rejected
  for (const combo of [
    { verifyBy: 'machine', judgment: true, checks: ['c1'] },
    { verifyBy: 'reviewer', judgment: true },
    { verifyBy: 'human', judgment: false },
  ]) {
    const conflict = validateContractSubmit({
      plan: 'Fix',
      items: [{ id: 'it-1', quote: 'Fix bug', expect: 'ok', ...combo }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { userText })
    assert.equal(conflict.ok, false)
    assert.ok(conflict.errors.some((e) => e.code === 'CONFLICT'))
  }

  // Machine item without checks rejected
  const machineNoCheck = validateContractSubmit({
    plan: 'Fix',
    items: [{ id: 'it-1', quote: 'Fix bug', expect: 'ok', verifyBy: 'machine' }],
    checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
  }, { userText })
  assert.equal(machineNoCheck.ok, false)
  assert.ok(machineNoCheck.errors.some((e) => e.code === 'MISSING' && /needs at least one check id or judgment: true/.test(e.message)))

  // Compact criteria[] preserves verifyBy: 'reviewer' alongside machine criteria
  const compactMixed = validateContractSubmit({
    plan: 'Fix and review',
    targets: ['a.js'],
    verify: ['npm test'],
    criteria: [
      'Tests pass',
      { id: 'c-rev', expect: 'README stays accurate', verifyBy: 'reviewer' },
    ],
  }, { userText })
  assert.equal(compactMixed.ok, true)
  assert.equal(compactMixed.contract.items[0].verifyBy, 'machine')
  assert.deepEqual(compactMixed.contract.items[0].checks, ['v1'])
  assert.equal(compactMixed.contract.items[1].verifyBy, 'reviewer')
  assert.deepEqual(compactMixed.contract.items[1].checks, [])
})

test('M4 #2: reviewer item routes to authorized Final Review -> deliver_done, never self-approved or silently passed with finalReview=off', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m4-reviewer-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createM4Harness(dir, { sessionId: 'sess-m4-rev', withReviewer: true, finalReview: 'smart' })
    await h.init()
    h.claim('Fix a.js and verify docs quality')

    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js and verify docs',
      writeTargets: ['a.js'],
      items: [
        { id: 'it-m', quote: 'Fix a.js', expect: 'tests pass', verifyBy: 'machine', checks: ['c1'] },
        { id: 'it-r', quote: 'verify docs quality', expect: 'docs match export', verifyBy: 'reviewer', checks: ['c1'] },
      ],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent, callId: 'sub-rev', signal: new AbortController().signal })
    assert.equal(sub.ok, true)

    await h.emitWrite('a.js', 'export const a = 2\n')
    // Linked check still missing -> supplements check first (not review_pending yet)
    const contSupp = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(contSupp, true)
    assert.match(h.agent.steered[0].content[0].text, /executor_supplement_checks/)

    // Linked check passes -> it-r becomes review_pending -> routes to Final Review (NOT settle_partial)
    await h.emitBash('npm test', 0, '1 passed')
    const rt = h.controller._runtimeFor(h.agent.id)
    assert.equal(rt.contractTracker.summarize().itemStates.find((i) => i.id === 'it-r').status, 'review_pending')

    const contReview = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(contReview, true)
    assert.equal(h.store.getSession(h.agent.id).phase, 'reviewing')
    assert.match(h.agent.steered[1].content[0].text, /final_review.*Reviewer-verified item\(s\): it-r/)

    // Executor cannot self-approve; authorized Reviewer approves via controller-bound review
    h.emitContractToolCall('rev-1', { action: 'review', verdict: 'approved' })
    const revRes = await h.controller.executeContract({ action: 'review', verdict: 'approved' }, { agent: h.agent, callId: 'rev-1' })
    assert.equal(revRes.ok, true)

    const contDone = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(contDone, false)
    const disk = await h.contracts.readCommitted(h.agent.id)
    assert.equal(disk.verificationStatus, 'verified')
    assert.equal(disk.outcome, 'verified')

    // finalReview: 'off' + review_pending -> fail-closed pause (never auto-pass!)
    const decOff = decide({
      owner: 'inline',
      checks: [{ id: 'c1', status: EVIDENCE_STATUS.PASSED, command: 'npm test' }],
      itemStates: [{ id: 'it-r', verifyBy: 'reviewer', status: 'review_pending' }],
      finalReviewPolicy: 'off',
    })
    assert.equal(decOff.action, 'pause')
    assert.ok(decOff.reasonCodes.includes('final_review_off_conflicts_with_reviewer_item'))

    // True human item still settles partial as requires_user_judgment
    const decHuman = decide({
      owner: 'inline',
      checks: [{ id: 'c1', status: EVIDENCE_STATUS.PASSED, command: 'npm test' }],
      itemStates: [{ id: 'it-h', verifyBy: 'human', status: 'judgment_pending' }],
      finalReviewPolicy: 'smart',
    })
    assert.equal(decHuman.action, 'settle_partial')
    assert.ok(decHuman.reasonCodes.includes('requires_user_judgment'))
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M4 #3 (O10): late result from older workRev does not clobber newer PASSED or PENDING check on current workRev', async () => {
  // Unit test on EvidenceTracker (both PASSED and PENDING protection)
  const contract = {
    taskId: 't-o10',
    workRev: 0,
    checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    items: [{ id: 'i1', checks: ['c1'], verifyBy: 'machine', judgment: false }],
  }
  const tracker = new EvidenceTracker(contract)
  assert.equal(tracker.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'old-call', checkId: 'c1', workRev: 0 }), true)
  // Edit bumps workRev to 1 & invalidates c1 to STALE
  tracker.invalidateAfterChecks('workspace_write')
  assert.equal(tracker.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'new-call', checkId: 'c1', workRev: 1 }), true)
  // Late old-call arrives while new-call is PENDING -> ignored, stays PENDING
  const whilePending = tracker.recordCallResult({
    sessionId: 's',
    generation: 1,
    wave: 0,
    callId: 'old-call',
    checkId: 'c1',
    currentWorkRev: 1,
    result: { output: { exitCode: 1, stdout: 'old fail' } },
  })
  assert.equal(whilePending.ignored, true)
  assert.equal(whilePending.reason, 'late_result_ignored_for_active_newer_call')
  assert.equal(tracker.checks.get('c1').status, EVIDENCE_STATUS.PENDING)

  // New call passes on workRev=1
  const newPass = tracker.recordCallResult({
    sessionId: 's',
    generation: 1,
    wave: 0,
    callId: 'new-call',
    checkId: 'c1',
    currentWorkRev: 1,
    outputDigest: 'pass-v1',
    result: { output: { exitCode: 0, stdout: '1 passed' } },
  })
  assert.equal(newPass.status, EVIDENCE_STATUS.PASSED)

  // Another older workRev=0 call arrives late with exitCode=1 after workRev=1 already PASSED -> ignored!
  assert.equal(tracker.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'old-call-2', checkId: 'c1', workRev: 0 }), true)
  const afterPass = tracker.recordCallResult({
    sessionId: 's',
    generation: 1,
    wave: 0,
    callId: 'old-call-2',
    checkId: 'c1',
    currentWorkRev: 1,
    result: { output: { exitCode: 1, stdout: 'old fail 2' } },
  })
  assert.equal(afterPass.ignored, true)
  assert.equal(afterPass.reason, 'late_result_ignored_for_newer_rev')
  assert.equal(tracker.checks.get('c1').status, EVIDENCE_STATUS.PASSED)
  assert.equal(tracker.checks.get('c1').workRev, 1)

  // E2E verification: no unnecessary executor_supplement_checks triggered
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m4-o10-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createM4Harness(dir, { sessionId: 'sess-m4-o10', finalReview: 'off' })
    await h.init()
    h.claim('Fix a.js')
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: h.agent, callId: 's-o10', signal: new AbortController().signal })

    // Start real check call on workRev=0 via host event
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'old-b', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    await h.emitWrite('a.js', 'export const a = 2\n')
    await h.emitBash('npm test', 0, '1 passed')
    // Now deliver late old-b (workRev=0) failure
    h.controller.onToolPostExecute({ agent: h.agent, callId: 'old-b' }, { output: { exitCode: 1, stdout: 'stale fail' }, isError: true })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: 'old-b', isError: true } })

    const contDone = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(contDone, false)
    assert.equal(h.agent.steered.length, 0)
    const disk = await h.contracts.readCommitted(h.agent.id)
    assert.equal(disk.outcome, 'verified')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M4 #4 (O8): repeated identical green check on same workRev counts toward anti-spin (6 nudge / 12 escalate)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m4-o8-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createM4Harness(dir, { sessionId: 'sess-m4-o8', finalReview: 'off' })
    await h.init()
    h.claim('Fix a.js')
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: h.agent, callId: 's-o8', signal: new AbortController().signal })

    const rt = h.controller._runtimeFor(h.agent.id)
    const nextStep = async (p) => ({ kind: 'continue', messages: p?.messages || [] })
    const runStepEnd = (stepNum) => {
      h.controller.onSessionEvent(h.agent.session, { type: 'step/end', data: { turn: 1, step: stepNum } })
    }

    // First green pass on workRev=0 IS progress (resets counter to 0)
    await h.emitBash('npm test', 0, '1 passed')
    runStepEnd(1)
    assert.equal(rt.contractStepsWithoutProgress, 0)

    // Repeat identical green check 6 times on same workRev=0 -> increments to 6 and triggers anti-spin nudge
    for (let s = 2; s <= 7; s += 1) {
      await h.emitBash('npm test', 0, '1 passed')
      runStepEnd(s)
    }
    assert.equal(rt.contractStepsWithoutProgress, 6)
    assert.equal(rt.contractSpinNudgedAt, 6)
    const preNudge = await h.controller.onPreStep({ agent: h.agent, turn: 1, step: 8, messages: [] }, nextStep)
    assert.ok((preNudge?.messages || []).some((m) => /anti-spin/i.test(m.content?.[0]?.text || '')))

    // Edit file (workRev=1) and run green check -> genuine progress resets counter to 0
    await h.emitWrite('a.js', 'export const a = 2\n')
    await h.emitBash('npm test', 0, '1 passed')
    runStepEnd(8)
    assert.equal(rt.contractStepsWithoutProgress, 0)

    // Repeat identical green check 12 more times on workRev=1 -> reaches 12 (escalate)
    for (let s = 9; s <= 20; s += 1) {
      await h.emitBash('npm test', 0, '1 passed')
      runStepEnd(s)
    }
    assert.equal(rt.contractStepsWithoutProgress, 12)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M4 #5: buildContractProtocolSection stays < 1,600 chars and tool schemas declare explicit additionalProperties', () => {
  const withoutRev = buildContractProtocolSection({
    effective: { enabled: true, enforceReadOnlyInPlan: true, planner: PLANNER, executor: EXECUTOR },
  })
  const withRev = buildContractProtocolSection({
    effective: { enabled: true, enforceReadOnlyInPlan: true, planner: PLANNER, executor: EXECUTOR, reviewer: REVIEWER },
  })
  assert.ok(withoutRev.length < 1600, `withoutRev=${withoutRev.length}`)
  assert.ok(withRev.length < 1600, `withRev=${withRev.length}`)
  assert.match(withRev, /verifyBy/)
  assert.match(withRev, /EVERY item MUST set either non-empty `checks: \[id\]` or `judgment: true`/)

  const { contractToolDef, contractToolVariants } = buildToolDefinitions({ controller: {} })
  const checkNode = (node, p) => {
    if (Object.hasOwn(node, 'oneOf')) {
      node.oneOf.forEach((b, i) => checkNode(b, `${p}.oneOf[${i}]`))
      return
    }
    if (node.type === 'object') assert.equal(typeof node.additionalProperties, 'boolean', `${p} missing additionalProperties`)
    if (node.type === 'array' && node.items) checkNode(node.items, `${p}.items`)
  }
  for (const [k, def] of [['full', contractToolDef], ...Object.entries(contractToolVariants)]) {
    for (const [pk, pv] of Object.entries(def.parameters)) checkNode(pv, `${k}.${pk}`)
    checkNode(def.output.schema, `${k}.output`)
  }
})

test('M4 #6 (Blocker 1 & 2): unreferenced after checks fail closed, per-check digests catch external edits between checks, and unresolved side effects block escalate', async () => {
  // Blocker 1a: validateContractSubmit rejects unreferenced after checks
  const unref = validateContractSubmit({
    plan: 'Write data.txt',
    writeTargets: ['data.txt'],
    items: [{ id: 'it-1', quote: 'Write data.txt', expect: 'word OK', checks: ['word'] }],
    checks: [
      { id: 'word', when: 'after', command: 'node word.mjs' },
      { id: 'format', when: 'after', command: 'node format.mjs' },
    ],
  }, { userText: 'Write data.txt' })
  assert.equal(unref.ok, false)
  assert.ok(unref.errors.some((e) => e.code === 'UNREFERENCED_CHECK' && e.field === 'checks.format'))

  // Blocker 1b: decide() Priority 8 never delivers done when any after check is stale/missing/failed even if items appear passed and supplementBatch=0
  const decStaleAfter = decide({
    owner: 'inline',
    checks: [
      { id: 'word', when: 'after', status: EVIDENCE_STATUS.PASSED, command: 'node word.mjs' },
      { id: 'format', when: 'after', status: EVIDENCE_STATUS.STALE, command: 'node format.mjs' },
    ],
    itemStates: [{ id: 'it-1', verifyBy: 'machine', status: EVIDENCE_STATUS.PASSED }],
    remainingActions: { supplementBatch: 0 },
    finalReviewPolicy: 'off',
  })
  assert.equal(decStaleAfter.action, 'settle_partial')
  assert.ok(decStaleAfter.evidenceIds.includes('format'))

  // Blocker 2a: equal-length external edit between c1 pass and c2 pass is caught by per-check verified digests
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m4-b2-'))
  try {
    await writeFile(join(dir, 'data.txt'), 'AA\n', 'utf8')
    const h = createM4Harness(dir, { sessionId: 'sess-m4-b2', finalReview: 'off' })
    await h.init()
    h.claim('Verify both checks on data.txt')
    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Verify both checks',
      writeTargets: ['data.txt'],
      items: [{ id: 'it-1', quote: 'Verify both checks', expect: 'both pass', checks: ['c1', 'c2'] }],
      checks: [
        { id: 'c1', when: 'after', command: 'node c1.mjs' },
        { id: 'c2', when: 'after', command: 'node c2.mjs' },
      ],
    }, { agent: h.agent, callId: 'sub-b2', signal: new AbortController().signal })
    assert.equal(sub.ok, true)

    await h.emitWrite('data.txt', 'AB\n')
    await h.emitBash('node c1.mjs', 0, 'ok')
    // Equal-length external modification (without owner write event) between c1 and c2
    await writeFile(join(dir, 'data.txt'), 'AC\n', 'utf8')
    await h.emitBash('node c2.mjs', 0, 'ok')

    const cont = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(cont, false)
    const disk = await h.contracts.readCommitted(h.agent.id)
    assert.notEqual(disk.outcome, 'verified')
    assert.equal(disk.outcome, 'pause')
    assert.ok(Array.isArray(disk.riskIds) && disk.riskIds.includes('user_edit_conflict'))

    // Blocker 2b: TOOL_OUTCOME_UNKNOWN on write and background_running on check both block escalate without deducting quota
    const dirEsc = join(dir, 'esc')
    await mkdir(dirEsc, { recursive: true })
    await writeFile(join(dirEsc, 'a.js'), 'export const a = 1\n', 'utf8')
    const hEsc = createM4Harness(dirEsc, { sessionId: 'sess-m4-b2-esc', finalReview: 'off' })
    await hEsc.init()
    hEsc.claim('Fix a.js')
    await hEsc.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: hEsc.agent, callId: 'sub-esc', signal: new AbortController().signal })

    // Simulate edit returning TOOL_OUTCOME_UNKNOWN via event.data.error.code
    hEsc.controller.onSessionEvent(hEsc.agent.session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'unk-w', name: 'edit', arguments: JSON.stringify({ filePath: 'a.js' }) } })
    hEsc.controller.onSessionEvent(hEsc.agent.session, { type: 'tool/result', data: { callId: 'unk-w', isError: true, error: { code: 'TOOL_OUTCOME_UNKNOWN' } } })

    hEsc.emitContractToolCall('esc-unk', { action: 'escalate' })
    const escUnk = await hEsc.controller.executeContract({
      action: 'escalate',
      reason: 'unknown_write',
      summary: 'Need planner',
    }, { agent: hEsc.agent, callId: 'esc-unk', signal: new AbortController().signal })
    assert.equal(escUnk.ok, false)
    assert.match(escUnk.error, /unknownSideEffects=true/)
    assert.equal(hEsc.controller._runtimeFor(hEsc.agent.id).contractQuotas.escalate, 2)

    // Subsequent clean write MUST NOT clear sticky contractUnknownSideEffects, AND owner_write clears after digests
    await hEsc.emitWrite('a.js', 'export const a = 2\n')
    assert.equal(hEsc.controller._runtimeFor(hEsc.agent.id).contractUnknownSideEffects, true)
    assert.equal(hEsc.controller._runtimeFor(hEsc.agent.id).contractCheckVerifiedDigests.size, 0)
    hEsc.emitContractToolCall('esc-still-unk', { action: 'escalate' })
    const escStillUnk = await hEsc.controller.executeContract({
      action: 'escalate',
      reason: 'still_unknown',
      summary: 'Need planner',
    }, { agent: hEsc.agent, callId: 'esc-still-unk', signal: new AbortController().signal })
    assert.equal(escStillUnk.ok, false)
    assert.match(escStillUnk.error, /unknownSideEffects=true/)

    // background_running check blocks escalate in an isolated session without deducting quota
    const dirBg = join(dir, 'bg')
    await mkdir(dirBg, { recursive: true })
    await writeFile(join(dirBg, 'a.js'), 'export const a = 1\n', 'utf8')
    const hBg = createM4Harness(dirBg, { sessionId: 'sess-m4-b2-bg', finalReview: 'off' })
    await hBg.init()
    hBg.claim('Fix a.js')
    await hBg.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: hBg.agent, callId: 'sub-bg', signal: new AbortController().signal })
    hBg.controller.onSessionEvent(hBg.agent.session, { type: 'tool/call', data: { turn: 1, step: 2, callId: 'bg-c', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    hBg.controller.onToolPostExecute({ agent: hBg.agent, callId: 'bg-c' }, { value: { kind: 'background', jobId: 'job-1' }, isError: false })
    hBg.controller.onSessionEvent(hBg.agent.session, { type: 'tool/result', data: { callId: 'bg-c', isError: false } })

    hBg.emitContractToolCall('esc-bg', { action: 'escalate' })
    const escBg = await hBg.controller.executeContract({
      action: 'escalate',
      reason: 'bg_running',
      summary: 'Need planner',
    }, { agent: hBg.agent, callId: 'esc-bg', signal: new AbortController().signal })
    assert.equal(escBg.ok, false)
    assert.match(escBg.error, /backgroundChecks=1/)
    assert.equal(hBg.controller._runtimeFor(hBg.agent.id).contractQuotas.escalate, 2)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M4 #7 (rc4): regression revision digest, compound && split drift, sticky background/write guards, and unified reviewer 1/1 status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m4-rc4-'))
  try {
    // 1. __repo_regression__ passes on OK\n -> external edit to NO\n -> format passes -> escalate + resubmit -> regression MUST be stale
    const regDir = join(dir, 'reg')
    await mkdir(regDir, { recursive: true })
    await writeFile(join(regDir, 'data.txt'), 'OK\n', 'utf8')
    const hReg = createM4Harness(regDir, { sessionId: 'sess-rc4-reg', finalReview: 'off' })
    await hReg.init()
    hReg.claim('Verify word and format')
    const regArgs = {
      action: 'submit',
      plan: 'Verify word and format',
      writeTargets: ['data.txt'],
      items: [{ id: 'text', quote: 'Verify word and format', expect: 'both pass', checks: ['format'] }],
      checks: [{ id: 'format', when: 'after', command: 'node format.mjs' }],
      verifyCommand: 'node word.mjs',
    }
    assert.equal((await hReg.controller.executeContract(regArgs, { agent: hReg.agent, callId: 'reg-s1', signal: new AbortController().signal })).ok, true)
    await hReg.emitWrite('data.txt', 'OK\n')
    await hReg.emitBash('node word.mjs', 0, 'OK')
    await writeFile(join(regDir, 'data.txt'), 'NO\n', 'utf8')
    await hReg.emitBash('node format.mjs', 0, 'OK')
    hReg.emitContractToolCall('reg-esc', { action: 'escalate' })
    assert.equal((await hReg.controller.executeContract({ action: 'escalate', reason: 'scope_review', summary: 'Review' }, { agent: hReg.agent, callId: 'reg-esc', signal: new AbortController().signal })).ok, true)
    assert.equal((await hReg.controller.executeContract(regArgs, { agent: hReg.agent, callId: 'reg-s2', signal: new AbortController().signal })).ok, true)
    const regRt = hReg.controller._runtimeFor(hReg.agent.id)
    assert.equal(regRt.contractTracker.regression.status, EVIDENCE_STATUS.STALE)
    assert.equal(await hReg.agent.ctx.emitTurnStopping({ agent: hReg.agent, signal: new AbortController().signal }), true)

    // 2. Compound && split subcommands with external edit in between -> userEditConflict + STALE
    const cmpDir = join(dir, 'cmp')
    await mkdir(cmpDir, { recursive: true })
    await writeFile(join(cmpDir, 'data.txt'), 'OK\n', 'utf8')
    const hCmp = createM4Harness(cmpDir, { sessionId: 'sess-rc4-cmp', finalReview: 'off' })
    await hCmp.init()
    hCmp.claim('Compound check')
    assert.equal((await hCmp.controller.executeContract({
      action: 'submit',
      plan: 'Run both',
      writeTargets: ['data.txt'],
      items: [{ id: 'it-1', quote: 'Compound check', expect: 'both', checks: ['both'] }],
      checks: [{ id: 'both', when: 'after', command: 'node word.mjs && node format.mjs' }],
    }, { agent: hCmp.agent, callId: 'cmp-s1', signal: new AbortController().signal })).ok, true)
    await hCmp.emitWrite('data.txt', 'OK\n')
    await hCmp.emitBash('node word.mjs', 0, 'OK')
    await writeFile(join(cmpDir, 'data.txt'), 'NO\n', 'utf8')
    await hCmp.emitBash('node format.mjs', 0, 'NO')
    assert.equal(hCmp.controller._runtimeFor(hCmp.agent.id).contractTracker.userEditConflict, true)
    assert.equal(hCmp.controller._runtimeFor(hCmp.agent.id).contractTracker.checks.get('both').status, EVIDENCE_STATUS.STALE)
    assert.equal(await hCmp.agent.ctx.emitTurnStopping({ agent: hCmp.agent, signal: new AbortController().signal }), false)
    assert.notEqual((await hCmp.contracts.readCommitted(hCmp.agent.id)).outcome, 'verified')

    // 3. Non-check background write + foreground check NOT clearing prior background job
    const bgDir = join(dir, 'bg2')
    await mkdir(bgDir, { recursive: true })
    await writeFile(join(bgDir, 'a.js'), 'export const a = 1\n', 'utf8')
    const hBg = createM4Harness(bgDir, { sessionId: 'sess-rc4-bg2', finalReview: 'off' })
    await hBg.init()
    hBg.claim('Fix a.js')
    assert.equal((await hBg.controller.executeContract({
      action: 'submit',
      plan: 'Fix a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: hBg.agent, callId: 'bg2-s1', signal: new AbortController().signal })).ok, true)
    hBg.controller.onSessionEvent(hBg.agent.session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'bg-w', name: 'edit', arguments: JSON.stringify({ filePath: 'a.js' }) } })
    hBg.controller.onToolPostExecute({ agent: hBg.agent, callId: 'bg-w' }, { value: { kind: 'background', jobId: 'w-job-1' }, isError: false })
    hBg.controller.onSessionEvent(hBg.agent.session, { type: 'tool/result', data: { callId: 'bg-w', isError: false } })
    hBg.emitContractToolCall('bg2-esc1', { action: 'escalate' })
    const escW = await hBg.controller.executeContract({ action: 'escalate', reason: 'w_bg', summary: 'Blocked' }, { agent: hBg.agent, callId: 'bg2-esc1', signal: new AbortController().signal })
    assert.equal(escW.ok, false)
    assert.match(escW.error, /unknownSideEffects=true/)

    // Check background job remains sticky even after a newer foreground green run of same checkId
    hBg.controller._runtimeFor(hBg.agent.id).contractUnknownSideEffects = false
    hBg.controller.onSessionEvent(hBg.agent.session, { type: 'tool/call', data: { turn: 1, step: 2, callId: 'bg-c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    hBg.controller.onToolPostExecute({ agent: hBg.agent, callId: 'bg-c1' }, { value: { kind: 'background', jobId: 'c-job-1' }, isError: false })
    hBg.controller.onSessionEvent(hBg.agent.session, { type: 'tool/result', data: { callId: 'bg-c1', isError: false } })
    await hBg.emitBash('npm test', 0, '1 passed')
    hBg.emitContractToolCall('bg2-esc2', { action: 'escalate' })
    const escC = await hBg.controller.executeContract({ action: 'escalate', reason: 'c_bg', summary: 'Blocked' }, { agent: hBg.agent, callId: 'bg2-esc2', signal: new AbortController().signal })
    assert.equal(escC.ok, false)
    assert.match(escC.error, /backgroundChecks=1/)

    // 4. M0 unified effective status: reviewer approval -> ledger + snapshot show 1/1 passed (verifiedBy: reviewer)
    const revDir = join(dir, 'rev')
    await mkdir(revDir, { recursive: true })
    await writeFile(join(revDir, 'a.js'), 'export const a = 1\n', 'utf8')
    const hRev = createM4Harness(revDir, { sessionId: 'sess-rc4-rev', withReviewer: true, finalReview: 'smart' })
    await hRev.init()
    hRev.claim('Check tone')
    assert.equal((await hRev.controller.executeContract({
      action: 'submit',
      plan: 'Review tone',
      writeTargets: ['a.js'],
      items: [{ id: 'tone', quote: 'Check tone', expect: 'clear tone', verifyBy: 'reviewer' }],
      checks: [],
    }, { agent: hRev.agent, callId: 'rev-s1', signal: new AbortController().signal })).ok, true)
    assert.equal(await hRev.agent.ctx.emitTurnStopping({ agent: hRev.agent, signal: new AbortController().signal }), true)
    hRev.emitContractToolCall('rev-ok', { action: 'review', verdict: 'approved' })
    assert.equal((await hRev.controller.executeContract({ action: 'review', verdict: 'approved' }, { agent: hRev.agent, callId: 'rev-ok' })).ok, true)
    const rtRev = hRev.controller._runtimeFor(hRev.agent.id)
    assert.equal(rtRev.contractTracker.summarize({ latestReview: rtRev.contractLatestReview, contractRev: 1, workRev: 1 }).verifiedCount, 0)
    assert.equal(await hRev.agent.ctx.emitTurnStopping({ agent: hRev.agent, signal: new AbortController().signal }), false)
    const revDisk = await hRev.contracts.readCommitted(hRev.agent.id)
    assert.equal(revDisk.verificationStatus, 'verified')
    assert.equal(revDisk.items[0].status, 'passed')
    assert.equal(revDisk.items[0].verifiedBy, 'reviewer')
    assert.equal(revDisk.latestReview.verdict, 'approved')
    const snap = hRev.controller.getSnapshot(hRev.agent.id)
    assert.equal(snap.session.contract.verifiedItems, 1)
    assert.equal(snap.session.contract.totalItems, 1)
  } finally {
    await cleanupTempDir(dir)
  }
})
