import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ContractRuntime } from '../src/contract-runtime.js'
import { ContractStore } from '../src/contract-store.js'
import { ObservationStore } from '../src/observation-store.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

async function createEquivHarness(dir) {
  const store = new OrchestratorStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  const observations = new ObservationStore({ storageDir: dir })
  await store.load()
  store.updateGlobal({
    defaultEnabled: true,
    contractMode: 'on',
    executionMode: 'auto',
    planner: PLANNER,
    executor: EXECUTOR,
    finalReview: 'off',
  })
  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const controller = new OrchestratorController({ store, llm, contracts, observations })
  let curModel = { ...PLANNER }
  const steered = []
  const aListeners = new Map()
  const agent = {
    id: 'sess-m1-equiv',
    cwd: dir,
    session: { id: 'sess-m1-equiv', header: { cwd: dir } },
    model: {
      current: () => curModel,
      select: (sel) => { curModel = sel },
    },
    steer: (msg) => steered.push(msg),
    followup: () => {},
    ctx: {
      on(ev, fn) {
        if (!aListeners.has(ev)) aListeners.set(ev, [])
        aListeners.get(ev).push(fn)
        return () => {}
      },
      async emitPreStep(payload) {
        let decision = { kind: 'proceed', messages: [] }
        for (const fn of (aListeners.get('agent/pre-step') || [])) {
          decision = await fn(payload, async () => decision)
        }
        return decision
      },
      async emitTurnStopping(payload) {
        let cont = false
        for (const fn of (aListeners.get('agent/turn-stopping') || [])) {
          if ((await fn(payload)) === true) cont = true
        }
        return cont
      },
    },
  }
  controller.onAgentCreated(agent)
  aListeners.set('agent/pre-step', [(p, next) => controller.onPreStep(p, next)])
  aListeners.set('agent/turn-stopping', [(p) => controller.onTurnStopping(p)])
  return {
    store,
    contracts,
    observations,
    controller,
    agent,
    steered,
    flush: async () => {
      await store.flush()
      await contracts.flush()
      await observations.flush()
    },
  }
}

test('v0.9.1 M1: ContractRuntime extracted cleanly & preserves full controller equivalence', async () => {
  const smSource = await readFile(new URL('../src/state-machine.js', import.meta.url), 'utf8')
  const smLines = smSource.split('\n').length
  assert.ok(smLines < 3800, `expected state-machine.js < 3800 lines, got ${smLines}`)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-m1-equiv-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = await createEquivHarness(dir)
    assert.ok(h.controller.contractRuntime instanceof ContractRuntime)

    // 1. Submit (inline via unbound check + replanIf), bind, edit invalidation, local_fix -> adjudicate -> self resubmit -> deliver_done
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js' }] }, 1)
    const sub1 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      replanIf: ['If verify fails twice'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', assertions: ['exits 0'] }],
    }, { agent: h.agent })
    assert.equal(sub1.ok, true)
    assert.equal(sub1.owner, 'inline')

    const bind1 = await h.controller.executeContract({
      action: 'bind',
      taskId: sub1.taskId,
      contractRev: sub1.contractRev,
      bindings: [{ id: 'c1', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(bind1.ok, true)
    const bindIdem = await h.controller.executeContract({
      action: 'bind',
      taskId: sub1.taskId,
      contractRev: sub1.contractRev,
      bindings: [{ id: 'c1', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(bindIdem.ok, true)

    // Edit invalidates and fails twice -> local_fix -> planner_adjudicate
    for (const [idx, val] of [['1', 'v1'], ['2', 'v2']]) {
      h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: `w-${idx}`, name: 'edit_file', arguments: JSON.stringify({ path: 'a.js' }) } })
      await writeFile(join(dir, 'a.js'), `export const a = "${val}"\n`, 'utf8')
      h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: `w-${idx}`, isError: false } })
      h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: `b-${idx}`, name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
      h.controller.onToolResult({ agent: h.agent, callId: `b-${idx}` }, { output: { exitCode: 1, stdout: 'fail' }, isError: true })
      h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: `b-${idx}`, isError: true } })
      assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), true)
    }

    // Re-read and resubmit as self -> deliver_done
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: 'r-self', name: 'read', arguments: JSON.stringify({ file_path: join(dir, 'a.js') }) } })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: 'r-self', isError: false } })
    const sub2 = await h.controller.executeContract({
      action: 'submit',
      taskId: sub1.taskId,
      plan: 'Finish a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    assert.equal(sub2.ok, true)
    assert.equal(sub2.owner, 'self')

    h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: 'b-pass', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    h.controller.onToolResult({ agent: h.agent, callId: 'b-pass' }, { output: { exitCode: 0, stdout: 'ok' }, isError: false })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: 'b-pass', isError: false } })
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), false)
    assert.equal((await h.contracts.readCommitted(h.agent.id)).outcome, 'verified')

    // 2. Env block + reconcile abandon/settle conflict
    h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check a.js' }] }, 2)
    await h.controller.executeContract({
      action: 'submit',
      plan: 'Check a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Check a.js', expect: 'passes', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent: h.agent })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/call', data: { callId: 'b-env', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    h.controller.onToolResult({ agent: h.agent, callId: 'b-env' }, { isError: true, error: { code: 'SANDBOX_UNAVAILABLE', message: 'no sandbox backend is usable' } })
    h.controller.onSessionEvent(h.agent.session, { type: 'tool/result', data: { callId: 'b-env', isError: true } })
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), false)
    assert.equal((await h.contracts.readCommitted(h.agent.id)).outcome, 'pause_env')

    const recInfo = await h.controller.inspectContractReconcile(h.agent.id)
    assert.equal(recInfo.ok, true)
    assert.equal(recInfo.hasPending, false)

    await h.flush()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
