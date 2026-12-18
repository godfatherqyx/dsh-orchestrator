import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ContractStore } from '../src/contract-store.js'
import { matchVerifyCommand } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function createRc7Harness(dir, { sessionId = 'sess-rc7-1', getSubagents } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  trackDirStores(dir, [store, telemetry, contracts])

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-6.2-sol' }]
      : [{ id: 'hy4flash-free' }]),
  }
  const hostListeners = new Map()
  const agentListeners = new Map()
  const controller = new OrchestratorController({
    store,
    llm,
    contracts,
    getSubagents: getSubagents !== undefined ? getSubagents : (() => ({ list: () => [] })),
  })

  let currentModel = { ...PLANNER }
  const agent = {
    id: sessionId,
    cwd: dir,
    status: 'idle',
    model: {
      current: () => currentModel,
      select: (sel) => { currentModel = { provider: sel.provider, model: sel.model } },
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

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    async init({ restart = false } = {}) {
      await store.load()
      await telemetry.load()
      if (!restart) {
        store.updateGlobal({
          defaultEnabled: true,
          contractMode: 'on',
          finalReview: 'smart',
          planner: PLANNER,
          executor: EXECUTOR,
        })
      }
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
      if (restart) controller.reconcileColdRestart()
      emitHost('agent/created', { agent })
    },
    claim(text, turn = 1) {
      controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
    },
    async submit(input) {
      return controller.executeContract({ action: 'submit', ...input }, {
        agent,
        callId: `sub-${++step}`,
        signal: new AbortController().signal,
      })
    },
    emitEdit(filePath) {
      const callId = `edit-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'edit', arguments: { file_path: filePath } } })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: false } })
    },
    emitBash(command, { exitCode = 0, stdout = 'ok', workdir = dir } = {}) {
      const callId = `bash-${++step}`
      emitHost('session/event', agent, { type: 'tool/call', data: { callId, name: 'bash', arguments: { command, workdir } } })
      const output = { exitCode, stdout, stderr: '', signal: null, timedOut: false, aborted: false }
      controller.onToolPostExecute({ agent, callId }, { output })
      emitHost('session/event', agent, { type: 'tool/result', data: { callId, isError: exitCode !== 0, output } })
    },
    async stop() {
      return agent.ctx.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
    },
  }
}

test('RC7 #1: consecutive cold restarts preserve unconfirmed worker protection until explicit termination proof or human reconcile', async () => {
  const negModes = ['still_unknown', 'still_throws', 'reports_running', 'missing_record', 'service_unavailable']
  for (const mode of negModes) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc7-w-${mode}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const sid = `s-rc7-${mode}`
      const h1 = createRc7Harness(dir, { sessionId: sid })
      await h1.init()
      h1.claim('Fix src/a.js')
      await h1.submit({
        plan: 'Fix src/a.js',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      })
      assert.equal(await h1.stop(), true)
      assert.equal(await h1.stop(), false)
      h1.store.ensureSession(sid).activeWorkers = [{ workerId: 'w-persist-1', executor: 'workbuddy/hy4flash-free', summary: 'old' }]
      h1.store.scheduleSave()
      await h1.store.flush()
      const origLedger = await h1.contracts.readCommitted(sid)
      assert.ok(origLedger.pendingActionId)

      // Cold restart #1: unknown/throws -> rejects Turn 2, clears activeWorkers on disk but persists unconfirmedColdRestartWorkers
      const h2 = createRc7Harness(dir, {
        sessionId: sid,
        getSubagents: () => ({ getStatus: () => ({ status: 'unknown' }) }),
      })
      await h2.init({ restart: true })
      assert.equal(h2.store.getSession(sid).activeWorkers.length, 0)
      assert.equal(h2.store.getSession(sid).unconfirmedColdRestartWorkers.length, 1)
      h2.claim('Turn 2 try', 2)
      const sub2 = await h2.submit({
        plan: 'Turn 2',
        summary: 'Turn 2',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Turn 2 try', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      })
      assert.equal(sub2.ok, false)
      await h2.store.flush()

      // Cold restart #2: same worker STILL unknown / throws / running / missing / unavailable -> MUST still block
      const queriedIds = []
      const h3 = createRc7Harness(dir, {
        sessionId: sid,
        getSubagents: mode === 'service_unavailable'
          ? (() => null)
          : (() => ({
              getStatus: (id) => {
                queriedIds.push(id)
                if (mode === 'still_throws') throw new Error('still failing')
                if (mode === 'reports_running') return { status: 'running' }
                if (mode === 'missing_record') return null
                return { status: 'unknown' }
              },
            })),
      })
      await h3.init({ restart: true })
      if (mode !== 'service_unavailable') {
        assert.deepEqual(queriedIds, ['w-persist-1'])
      }
      h3.claim('Turn 3 try', 3)
      const sub3 = await h3.submit({
        plan: 'Turn 3',
        summary: 'Turn 3',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Turn 3 try', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
      })
      assert.equal(sub3.ok, false, `Expected blocked on restart #2 for ${mode}`)
      assert.match(sub3.error, /Unresolved pending contract action|ineligible/)
      const afterH3 = await h3.contracts.readCommitted(sid)
      assert.equal(afterH3.pendingActionId, origLedger.pendingActionId)
      assert.equal(afterH3.reconciledActions?.length || 0, 0)
    } finally {
      await cleanupTempDir(dir)
    }
  }

  // Positive control: unknown on restart #1 -> completed on restart #2 (queries same workerId -> unlocks & verifies)
  const dirPos = await mkdtemp(join(tmpdir(), 'dsh-rc7-w-pos-'))
  try {
    await mkdir(join(dirPos, 'src'), { recursive: true })
    await writeFile(join(dirPos, 'src/a.js'), 'export const a = 1\n', 'utf8')
    const sid = 's-rc7-pos'
    const h1 = createRc7Harness(dirPos, { sessionId: sid })
    await h1.init()
    h1.claim('Fix src/a.js')
    await h1.submit({
      plan: 'Fix src/a.js',
      summary: 'Fix src/a.js',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    assert.equal(await h1.stop(), true)
    assert.equal(await h1.stop(), false)
    h1.store.ensureSession(sid).activeWorkers = [{ workerId: 'w-persist-pos', executor: 'workbuddy/hy4flash-free', summary: 'old' }]
    h1.store.scheduleSave()
    await h1.store.flush()
    const origPending = (await h1.contracts.readCommitted(sid)).pendingActionId

    const h2 = createRc7Harness(dirPos, {
      sessionId: sid,
      getSubagents: () => ({ getStatus: () => ({ status: 'unknown' }) }),
    })
    await h2.init({ restart: true })
    h2.claim('Turn 2 blocked', 2)
    assert.equal((await h2.submit({
      plan: 'Turn 2',
      summary: 'Turn 2',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Turn 2 blocked', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })).ok, false)
    await h2.store.flush()

    const queriedPos = []
    const h3 = createRc7Harness(dirPos, {
      sessionId: sid,
      getSubagents: () => ({
        getStatus: (id) => {
          queriedPos.push(id)
          return { status: 'completed' }
        },
      }),
    })
    await h3.init({ restart: true })
    assert.deepEqual(queriedPos, ['w-persist-pos'])
    assert.equal(h3.store.getSession(sid).unconfirmedColdRestartWorkers.length, 0)
    h3.claim('Turn 3 continue', 3)
    const sub3 = await h3.submit({
      plan: 'Turn 3',
      summary: 'Turn 3',
      writeTargets: ['src/a.js'],
      items: [{ id: 'i1', quote: 'Turn 3 continue', expect: 'tests pass', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    })
    assert.equal(sub3.ok, true)
    const afterSub3 = await h3.contracts.readCommitted(sid)
    assert.equal(afterSub3.pendingActionId, null)
    assert.ok(afterSub3.reconciledActions.some((r) => r.actionId === origPending && r.resolution === 'abandoned_unverified'))
    h3.emitEdit(join(dirPos, 'src/a.js'))
    h3.emitBash('npm test', { exitCode: 0, workdir: dirPos })
    assert.equal(await h3.stop(), false)
    assert.equal((await h3.contracts.readCommitted(sid)).verificationStatus, 'verified')
  } finally {
    await cleanupTempDir(dirPos)
  }
})

test('RC7 #2: generic project commands reject added, removed, or replaced env prefixes (TERM, FORCE_COLOR, NO_COLOR)', async () => {
  for (const [execCmd, planCmd] of [
    ['TERM=xterm-256color npm test', 'npm test'],
    ['FORCE_COLOR=1 npm test', 'npm test'],
    ['NO_COLOR=1 npm test', 'npm test'],
    ['npm test', 'NO_COLOR=1 npm test'],
    ['FORCE_COLOR=0 npm test', 'FORCE_COLOR=1 npm test'],
  ]) {
    assert.equal(matchVerifyCommand(execCmd, planCmd).matched, false, `Expected rejected: ${execCmd} vs ${planCmd}`)
  }
  assert.equal(matchVerifyCommand('TERM=xterm-256color npm test', 'TERM=xterm-256color npm test').matched, true)
  assert.equal(matchVerifyCommand('npm test', 'npm test').matched, true)

  // Controller E2E: TERM=xterm-256color npm test does NOT verify bare `npm test`, while exact match DOES
  for (const [name, planCmd, execCmd, expectVerified] of [
    ['added_term_rejected', 'npm test', 'TERM=xterm-256color npm test', false],
    ['same_term_verified', 'TERM=xterm-256color npm test', 'TERM=xterm-256color npm test', true],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc7-env-${name}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const sid = `s-${name}`
      const h = createRc7Harness(dir, { sessionId: sid })
      await h.init()
      h.claim('Fix src/a.js')
      await h.submit({
        plan: 'Fix src/a.js',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: planCmd }],
      })
      h.emitEdit(join(dir, 'src/a.js'))
      h.emitBash(execCmd, { exitCode: 0, workdir: dir })
      const cont = await h.stop()
      if (expectVerified) {
        assert.equal(cont, false)
        assert.equal((await h.contracts.readCommitted(sid)).verificationStatus, 'verified')
      } else {
        assert.equal(cont, true)
        assert.equal(await h.stop(), false)
        const disk = await h.contracts.readCommitted(sid)
        assert.notEqual(disk.verificationStatus, 'verified')
        assert.equal(disk.workStatus, 'paused')
      }
    } finally {
      await cleanupTempDir(dir)
    }
  }
})
