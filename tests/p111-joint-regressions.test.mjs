import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cleanupTempDir } from './helpers/cleanup.mjs'

import { applyContractReview, validateContractSubmit } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { decide } from '../src/decision.js'
import { EvidenceTracker } from '../src/evidence.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

const hash = (s) => createHash('sha256').update(s).digest('hex')

function createP111Harness(dir, { userQuestions = null } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const listeners = new Map()
  const aListeners = new Map()
  const tools = []
  const controller = new OrchestratorController({
    store,
    llm,
    contracts,
    getUserQuestions: () => userQuestions,
  })
  const makeAgent = (id, cwd, onSteer = null) => {
    const agent = {
      id,
      status: 'idle',
      session: { id, header: { cwd } },
      model: { provider: 'openai', model: 'gpt-6.2-sol', select(sel) { this.provider = sel.provider; this.model = sel.model } },
      steered: [],
      steer(m) {
        this.steered.push(m)
        onSteer?.(m)
      },
      followup() {},
      ctx: {
        tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
        on: (ev, fn) => { const l = aListeners.get(ev) || []; l.push(fn); aListeners.set(ev, l); return () => {} },
        emitTurnStopping: async (p) => { let r; for (const fn of aListeners.get('agent/turn-stopping') || []) r = await fn(p); return r },
      },
    }
    return agent
  }
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [], get: () => undefined },
    tools: { guard: () => () => {}, register: (def) => { tools.push(def); return () => {} }, include: (p) => { tools.push(p); return () => {} } },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: (k) => (k === 'userQuestions' ? userQuestions : undefined),
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }
  const emitHost = (ev, ...args) => { for (const fn of listeners.get(ev) || []) fn(...args) }

  return {
    store,
    telemetry,
    contracts,
    controller,
    tools,
    emitHost,
    makeAgent,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        planner: { provider: 'openai', model: 'gpt-6.2-sol' },
        executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
    },
  }
}

test('P111 lifecycle: interrupt & offAdmitted, partial/complete, changed/same, replaced/conflict/lateempty, userreview/unversionedReview, artifact/cwd, pendingAtSteer/pendingAfterStop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p111-life-'))
  const harnesses = []
  try {
    // 1. interrupt & offAdmitted: switching session to off during approval blocks dispatch and removes tool admission
    const hInt = createP111Harness(dir, {
      userQuestions: {
        ask: async (req) => {
          hInt.store.updateSession('s-int', { contractMode: 'off' })
          await hInt.store.flush()
          return { answers: [{ id: req.questions[0].id, selected: ['Approve'] }] }
        },
      },
    })
    harnesses.push(hInt)
    await hInt.init()
    hInt.store.updateSession('s-int', { requireUserApproval: true })
    const aInt = hInt.makeAgent('s-int', dir)
    hInt.emitHost('agent/created', { agent: aInt })
    hInt.controller.onInboxClaimed(aInt, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check order' }] }, 1)
    const intRes = await hInt.controller.executeContract({
      action: 'submit',
      plan: 'Check order',
      writeTargets: ['entry.txt'],
      items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['c'] }],
      checks: [{ id: 'c', when: 'after', command: 'npm test' }],
    }, { agent: aInt, callId: 'sub-int', signal: new AbortController().signal })
    assert.equal(intRes.ok, false)
    assert.equal(hInt.store.getSession('s-int').phase, 'planning')
    assert.equal(aInt.model.model, 'gpt-6.2-sol')
    assert.equal(hInt.controller.isToolAdmitted('orchestrator_contract', aInt), false)

    // 2. partial vs complete; changed vs same; replaced, conflict, lateempty; pipe pendingAtSteer/pendingAfterStop
    const runScenario = async (name) => {
      const cwd = join(dir, name)
      await mkdir(join(cwd, 'subdir'), { recursive: true })
      await writeFile(join(cwd, 'entry.txt'), 'draft', 'utf8')
      const h = createP111Harness(dir)
      harnesses.push(h)
      await h.init()
      let pendingAtSteer = null
      const diskPath = join(dir, 'contracts', `s-${name}.json`)
      const agent = h.makeAgent(`s-${name}`, cwd, () => {
        pendingAtSteer = Boolean(JSON.parse(readFileSync(diskPath, 'utf8')).pendingActionId)
      })
      h.emitHost('agent/created', { agent })
      const userText = name === 'userreview' ? 'Check order and review before delivery' : 'Check order'
      h.controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] }, 1)

      const pair = ['changed', 'same'].includes(name)
      const checkDef = { id: 'check', when: 'after', command: (name === 'partial' || name === 'complete') ? 'npm test && npm run build' : 'npm test' }
      if (name === 'artifact') checkDef.artifact = 'P1'
      if (name === 'cwd' || name === 'cwdmatch') checkDef.cwd = 'subdir'
      if (pair) checkDef.compareTo = 'baseline'
      const checks = pair ? [{ id: 'baseline', when: 'before', command: 'npm test' }, checkDef] : [checkDef]

      const sub = await h.controller.executeContract({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: checks.map((c) => c.id) }],
        checks,
        ...(name === 'required' ? { review: 'required' } : {}),
      }, { agent, callId: 'sub', signal: new AbortController().signal })
      assert.equal(sub.ok, true)

      let callSeq = 0
      const emitBash = async (command, output, isError = false, replaceToError = false) => {
        const callId = `b-${++callSeq}`
        h.emitHost('session/event', agent.session, { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } })
        h.emitHost('tools/post-execute', { agent, callId }, { output, isError }, async () => {})
        const final = replaceToError ? { isError: true, content: [{ type: 'text', text: 'blocked' }] } : { output, isError, content: [] }
        h.emitHost('tools/result', { agent, callId }, final)
        h.emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: final.isError } })
      }

      if (pair) await emitBash('npm test', { exitCode: 0, stdout: '1 passed' })
      h.emitHost('session/event', agent.session, { type: 'tool/call', data: { callId: 'ed', name: 'edit', arguments: JSON.stringify({ filePath: join(cwd, 'entry.txt') }) } })
      await writeFile(join(cwd, 'entry.txt'), 'fixed', 'utf8')

      let out = { exitCode: 0, stdout: '1 passed' }
      let err = false
      let cmd = 'npm test'
      if (name === 'changed') out = { exitCode: 0, stdout: 'different result' }
      if (name === 'complete') cmd = 'npm test && npm run build'
      if (name === 'pipe') cmd = 'npm test 2>&1 | tail -5'
      if (name === 'conflict') err = true
      if (name === 'lateempty') out = { exitCode: 0, stdout: 'log '.repeat(550) + 'collected 0 items' }
      if (name === 'cwdmatch') out = { exitCode: 0, cwd: join(cwd, 'subdir'), stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } }

      await emitBash(cmd, out, err, name === 'replaced')
      const cont = await agent.ctx.emitTurnStopping({ agent, signal: new AbortController().signal })
      await h.contracts.flush()
      const disk = JSON.parse(await readFile(diskPath, 'utf8'))
      return { cont, disk, pendingAtSteer, notices: agent.steered.map((m) => m.content[0].text), sub, controller: h.controller }
    }

    assert.equal((await runScenario('partial')).cont, true)
    assert.equal((await runScenario('complete')).disk.verificationStatus, 'verified')
    assert.equal((await runScenario('changed')).cont, true)
    assert.equal((await runScenario('same')).disk.verificationStatus, 'verified')
    assert.equal((await runScenario('replaced')).cont, true)
    assert.equal((await runScenario('conflict')).cont, true)
    assert.equal((await runScenario('lateempty')).cont, true)
    assert.equal((await runScenario('artifact')).cont, true)
    assert.equal((await runScenario('cwd')).cont, true)
    assert.equal((await runScenario('cwdmatch')).disk.verificationStatus, 'verified')

    const rUser = await runScenario('userreview')
    assert.equal(rUser.cont, true)
    assert.match(rUser.notices[0], /final_review/)

    const rPipe = await runScenario('pipe')
    assert.equal(rPipe.cont, true)
    assert.equal(rPipe.pendingAtSteer, true)
    assert.equal(Boolean(rPipe.disk.pendingActionId), true)

    // unversionedReview must fail; full version must pass
    const rReq = await runScenario('required')
    assert.equal(rReq.cont, true)
    const unv = await rReq.controller.executeContract({ action: 'review', verdict: 'approved' }, { agent: { id: 's-required' } })
    assert.equal(unv.ok, false)
    const ver = await rReq.controller.executeContract({
      action: 'review',
      verdict: 'approved',
      taskId: rReq.disk.taskId,
      contractRev: rReq.disk.contractRev,
      workRev: rReq.disk.workRev,
    }, { agent: { id: 's-required' } })
    assert.equal(ver.ok, true)
  } finally {
    await cleanupTempDir(dir, harnesses)
  }
})

test('P111 pure evidence & decision & rollback ledger invariants', async () => {
  // 1. duplicateCheck rejected
  const dup = validateContractSubmit({
    plan: 'keep',
    writeTargets: ['entry.txt'],
    items: [{ id: 'i1', quote: 'keep', expect: 'ok', checks: ['c'] }],
    checks: [{ id: 'c', when: 'after', command: 'a' }, { id: 'c', when: 'after', command: 'b' }],
  }, { userText: 'keep' })
  assert.equal(dup.ok, false)

  // 2. emptySnapshot cannot deliver_done
  assert.notEqual(decide({}).action, 'deliver_done')

  // 3. conflictingError (isError: true with exitCode: 0) must NOT pass
  const tConf = new EvidenceTracker({
    items: [{ id: 'i1', checks: ['c'] }],
    checks: [{ id: 'c', when: 'after', command: 'npm test' }],
  })
  tConf.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'c1', checkId: 'c', workRev: 0 })
  const rConf = tConf.recordCallResult({ sessionId: 's', generation: 1, wave: 0, callId: 'c1', checkId: 'c', currentWorkRev: 0, result: { isError: true, output: { exitCode: 0, stdout: '1 passed' } } })
  assert.equal(rConf.status, 'unknown')

  // 4. missingArtifact & missingComparison must NOT deliver_done
  const tArt = new EvidenceTracker({
    items: [{ id: 'i1', checks: ['c'] }],
    checks: [{ id: 'c', when: 'after', command: 'npm test', artifact: 'P1' }],
  })
  tArt.artifactDigests.set('P1', hash('expected'))
  tArt.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'c1', checkId: 'c', workRev: 0 })
  tArt.recordCallResult({ sessionId: 's', generation: 1, wave: 0, callId: 'c1', checkId: 'c', currentWorkRev: 0, artifactDigest: null, result: { output: { exitCode: 0, stdout: '1 passed' } } })
  assert.notEqual(decide({ ...tArt.summarize(), checks: [...tArt.checks.values()], owner: 'inline' }).action, 'deliver_done')

  const tCmp = new EvidenceTracker({
    items: [{ id: 'i1', checks: ['base', 'c'] }],
    checks: [{ id: 'base', when: 'before', command: 'npm test' }, { id: 'c', when: 'after', command: 'npm test', compareTo: 'base' }],
  })
  tCmp.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'b0', checkId: 'base', workRev: 0 })
  tCmp.recordCallResult({ sessionId: 's', generation: 1, wave: 0, callId: 'b0', checkId: 'base', currentWorkRev: 0, outputDigest: hash('expected'), result: { output: { exitCode: 0 } } })
  tCmp.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'b1', checkId: 'c', workRev: 0 })
  tCmp.recordCallResult({ sessionId: 's', generation: 1, wave: 0, callId: 'b1', checkId: 'c', currentWorkRev: 0, outputDigest: null, result: { output: { exitCode: 0 } } })
  assert.notEqual(decide({ ...tCmp.summarize(), checks: [...tCmp.checks.values()], owner: 'inline' }).action, 'deliver_done')

  // 5. rollback ledger: foreignSettlement, foreignWrite, replayedStart, stuckPending
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p111-ledger-'))
  let ledger = null
  let reloaded = null
  try {
    ledger = new ContractStore({ storageDir: dir })
    await ledger.saveSession('s1', { taskId: 't1', checks: [{ id: 'c', status: 'missing' }] })
    assert.equal((await ledger.beginAction('s1', 'new', 'localFix')).ok, true)

    reloaded = new ContractStore({ storageDir: dir })
    await reloaded.loadSession('s1')
    const foreign = await reloaded.settleAction('s1', 'other', { verificationStatus: 'verified' })
    assert.equal(foreign.ok, false)
    assert.notEqual(JSON.parse(await readFile(join(dir, 'contracts/s1.json'), 'utf8')).verificationStatus, 'verified')

    assert.equal((await reloaded.settleAction('s1', 'new')).ok, true)
    const replayed = await reloaded.beginAction('s1', 'new')
    assert.equal(replayed.ok, false)
    assert.equal(Boolean(JSON.parse(await readFile(join(dir, 'contracts/s1.json'), 'utf8')).pendingActionId), false)
  } finally {
    await cleanupTempDir(dir, [ledger, reloaded])
  }
})
