import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'

const planner = { provider: 'local', model: 'fixture-p' }
const executor = { provider: 'local', model: 'fixture-e' }
const tick = () => new Promise((resolve) => setImmediate(resolve))

function setup(config = {}, services = {}) {
  const store = new OrchestratorStore({ storageDir: process.cwd() })
  store.scheduleSave = () => {}
  store.updateGlobal({
    defaultEnabled: true,
    planner,
    executor,
    contractMode: 'off',
    executionMode: 'auto',
    finalReview: 'off',
    compactBeforePlannerTokens: 0,
    enforceReadOnlyInPlan: true,
    hideDisallowedToolsInPlan: true,
    blockShellInPlan: false,
    stopTurnOnGuardViolation: false,
    ...config,
  })
  const receipt = Promise.withResolvers()
  const spawned = Promise.withResolvers()
  const activation = { childId: 'w', name: 'w', messageId: 'initial', result: receipt.promise, async dispose() {} }
  const calls = { spawn: 0, resume: 0, stop: 0, steer: 0, followup: 0 }
  const subagents = {
    getProvider: (name) => (name === 'spawn' ? { name } : null),
    startActivation() {
      calls.spawn += 1
      spawned.resolve()
      return services.activation ? services.activation.promise : Promise.resolve(activation)
    },
    async sendMessage() {
      calls.resume += 1
      return 'resumed'
    },
    interruptByUser() {
      calls.stop += 1
      return services.interruptResult ?? { accepted: true }
    },
  }
  const ctrl = new OrchestratorController({
    store,
    getSubagents: () => subagents,
    getCompaction: () => services.compaction,
    getUserQuestions: () => services.questions,
    llm: { listProviders: () => [{ id: 'local' }], listModels: () => [planner, executor].map((r) => ({ id: r.model })) },
    logger: { warn() {} },
  })
  const id = 'parent'
  let route = planner
  let seq = 0
  const denials = new Set()
  const agent = {
    id,
    session: { id, header: {} },
    status: 'idle',
    model: {
      current: () => route,
      select(next) {
        if (next.model === services.failModel) throw new Error('fixture: refused selection')
        route = next
      },
    },
    ctx: {
      tools: {
        restrict({ deny }) {
          const set = new Set(deny)
          denials.add(set)
          return () => denials.delete(set)
        },
      },
    },
    steer() {
      calls.steer += 1
      return true
    },
    followup() {
      calls.followup += 1
      return true
    },
  }
  const emit = (type, data) => ctrl.onSessionEvent(agent.session, { type, data })
  const claim = (turn, text) => {
    emit('turn/start', { turn })
    ctrl.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
  }
  ctrl.onAgentCreated(agent)
  claim(1, 'first task')
  const handoff = (mode, extra = {}) => ctrl.executeHandoff({
    mode,
    plan: 'original plan',
    summary: 'first task',
    targetFiles: ['a.js'],
    ...extra,
  }, { agent, callId: `h${++seq}`, signal: new AbortController().signal })
  const stop = () => ctrl.onTurnStopping({ agent, turn: 1 })
  const denied = () => [...denials].some((set) => set.has('write_file'))
  return {
    ctrl,
    agent,
    activation,
    receipt,
    spawned,
    calls,
    claim,
    emit,
    handoff,
    stop,
    denied,
    state: () => store.getSession(id),
    rt: () => ctrl.runtime.get(id),
    model: () => route.model,
    worker: () => ctrl.workers.getWorker('w'),
    end: (stopReason = 'completed', runId = 'first-run') => ctrl.onSubagentEnd({
      id: 'w',
      parentSessionId: id,
      provider: 'spawn',
      runId,
      local: true,
      stopReason,
    }),
  }
}

for (const [id, mode] of [['R1', 'inline'], ['R2', 'self']]) {
  test(`${id}: ${mode} normal finish immediately restores ordinary tool restriction`, async () => {
    const f = setup()
    assert.equal(f.denied(), true)
    const result = await f.handoff(mode)
    assert.equal(result.mode, mode)
    assert.equal(f.denied(), false)
    await f.stop()
    assert.deepEqual([f.state().phase, f.rt().plannerSelfExecuting, f.model()], ['planning', false, planner.model])
    assert.equal(f.denied(), true, 'write_file must be hidden immediately on return from onTurnStopping')
    assert.ok(f.ctrl.checkGuard({ name: 'write_file', arguments: { path: 'a.js' }, agent: f.agent })?.reason)
  })
}

test('R3: superseded activation does not overwrite new turn and still protects target files', async () => {
  const activation = Promise.withResolvers()
  const f = setup({}, { activation })
  const first = f.handoff('isolated')
  await f.spawned.promise
  f.claim(2, 'a different task')
  const before = {
    turn: f.rt().userTurnSeq,
    plan: f.state().activePlanSummary,
    handoffs: f.state().handoffsInTurn,
    inBatch: f.rt().isolatedWorkerBatchIds.has('w'),
    attributedToNewTurn: f.worker()?.parentTurnSeq === 2,
  }
  activation.resolve(f.activation)
  const outcome = await first
  assert.equal(outcome.handedOff, false)
  assert.equal(outcome.superseded, true)
  assert.equal(f.calls.spawn, 1)
  assert.deepEqual({
    turn: f.rt().userTurnSeq,
    plan: f.state().activePlanSummary,
    handoffs: f.state().handoffsInTurn,
    inBatch: f.rt().isolatedWorkerBatchIds.has('w'),
    attributedToNewTurn: f.worker()?.parentTurnSeq === 2,
  }, before)
  // Positive tracking assertion: child is still registered under turn 1 and blocks conflicting dispatch.
  assert.equal(f.worker()?.status, 'running')
  assert.equal(f.worker()?.parentTurnSeq, 1)
  const conflict = await f.handoff('isolated', { targetFiles: ['a.js'], plan: 'conflicting new task' })
  assert.equal(conflict.handedOff, false)
  assert.match(conflict.error || '', /overlap/i)
  // Late settlement of the superseded child records under lateSettledWorkers, not current turn batch.
  f.receipt.resolve({ stopReason: 'completed', output: [] })
  await tick()
  assert.equal(f.worker()?.status, 'completed')
  assert.equal(f.rt().lateSettledWorkers.length, 1)
  assert.equal(f.rt().lateSettledWorkers[0].parentTurnSeq, 1)
})

test('R4: late wave-1 receipt cannot settle resumed wave-2 worker; runId mismatch rejected', async () => {
  const f = setup()
  assert.equal((await f.handoff('isolated')).handedOff, true)
  const w1Gen = f.worker().instanceGen
  f.end('completed', 'run-wave-1')
  assert.equal(f.worker().settled, true)
  const resumed = await f.handoff('isolated', { resumeWorkerId: 'w', summary: 'second wave', plan: 'try again' })
  assert.equal(resumed.resumed, true)
  assert.equal(f.worker().instanceGen, w1Gen)
  const view = () => [
    f.worker().wave,
    f.worker().status,
    f.ctrl.workers.countRunning('parent'),
    f.state().history.filter((h) => h.type === 'isolated_complete').length,
  ]
  assert.deepEqual(view(), [2, 'running', 1, 1])
  f.receipt.resolve({ stopReason: 'completed', output: [] })
  await tick()
  assert.deepEqual(view(), [2, 'running', 1, 1])
  // Direct wave/gen mismatch rejected
  assert.equal(f.ctrl.workers.markSettled('w', { status: 'stopped', expectedWave: 1 }), null)
  assert.equal(f.ctrl.workers.markSettled('w', { status: 'stopped', expectedInstanceGen: w1Gen + 99 }), null)
  // Valid wave-2 completion settles cleanly once
  f.end('completed', 'run-wave-2')
  assert.deepEqual(view(), [2, 'completed', 0, 2])
})

test('R5: interrupt ack sets stopRequested and keeps target locked until terminal confirmation', async () => {
  const f = setup()
  assert.equal((await f.handoff('isolated')).handedOff, true)
  assert.equal((await f.handoff('inline')).handedOff, false)
  const stopRes = await f.ctrl.stopWorker(f.agent.id, 'w')
  assert.equal(stopRes.ok, true)
  assert.equal(stopRes.stopRequested, true)
  assert.equal(f.calls.stop, 1)
  assert.equal(f.worker().status, 'stopRequested')
  assert.equal(f.ctrl.workers.countRunning('parent'), 1)
  // Target remains locked for both inline handoff and resume while stopRequested
  assert.equal((await f.handoff('inline')).handedOff, false)
  const resumeBlocked = await f.handoff('isolated', { resumeWorkerId: 'w', summary: 'too early', plan: 'retry' })
  assert.equal(resumeBlocked.handedOff, false)
  assert.match(resumeBlocked.error || '', /not settled yet/i)
  // clearRuntime must not erase unconfirmed worker ownership
  f.ctrl.clearRuntime(f.agent.id)
  assert.equal(f.ctrl.workers.getWorker('w')?.status, 'stopRequested')
  // Once terminal confirmation arrives, ownership is released
  f.end('aborted')
  assert.equal(f.worker().status, 'stopped')
  assert.equal(f.ctrl.workers.countRunning('parent'), 0)
  assert.equal((await f.handoff('inline')).handedOff, true)
})

test('Batch 4 guard: only session-transitions, storage, and strict-turn may write .phase directly', () => {
  const allowed = new Set(['session-transitions.js', 'storage.js', 'strict-turn.js'])
  const srcDir = join(process.cwd(), 'src')
  const violations = []
  for (const file of readdirSync(srcDir)) {
    if (!file.endsWith('.js') || allowed.has(file)) continue
    const text = readFileSync(join(srcDir, file), 'utf8')
    const lines = text.split('\n')
    lines.forEach((line, idx) => {
      if (/\b(?:state|s|st|base|session)\.phase\s*=\s*[^=]/.test(line)) {
        violations.push(`${file}:${idx + 1}: ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(violations, [], `Unexpected direct .phase assignments:\n${violations.join('\n')}`)
})

test('Batch 3 cold recovery: reconcileColdRestart is idempotent across consecutive calls', () => {
  const store = new OrchestratorStore({ storageDir: process.cwd() })
  store.scheduleSave = () => {}
  store.updateGlobal({ defaultEnabled: true, planner, executor })
  const state = store.ensureSession('cold-1')
  state.phase = 'executing'
  state.executorStepsSinceReview = 3
  state.handoffsInTurn = 1
  const ctrl = new OrchestratorController({
    store,
    llm: { listProviders: () => [{ id: 'local' }], listModels: () => [planner, executor].map((r) => ({ id: r.model })) },
    logger: { warn() {} },
  })
  const first = ctrl.reconcileColdRestart()
  const second = ctrl.reconcileColdRestart()
  assert.equal(first, 1)
  assert.equal(second, 0)
  assert.equal(store.getSession('cold-1').phase, 'planning')
  assert.equal(store.getSession('cold-1').history.filter((h) => h.type === 'cold_restart').length, 1)
})
