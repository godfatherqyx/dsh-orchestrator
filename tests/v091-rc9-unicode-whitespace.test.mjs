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

function createRc9Harness(dir, { sessionId = 'sess-rc9-1' } = {}) {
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
  const controller = new OrchestratorController({ store, llm, contracts })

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
    contracts,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        finalReview: 'smart',
        planner: PLANNER,
        executor: EXECUTOR,
      })
      wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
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

test('RC9 #1: shell whitespace separation excludes Unicode whitespace (U+00A0, U+3000) and preserves leading/trailing semantic chars', async () => {
  // Negative controls: U+00A0, U+3000, leading/trailing U+00A0/U+3000 MUST NOT match ASCII space/empty
  for (const [execCmd, planCmd] of [
    ['node check.cjs alpha beta', 'node check.cjs alpha\u00A0beta'],
    ['node check.cjs alpha\u00A0beta', 'node check.cjs alpha beta'],
    ['node check.cjs alpha beta', 'node check.cjs alpha\u3000beta'],
    ['node check.cjs alpha\u3000beta', 'node check.cjs alpha beta'],
    ['node check.cjs', 'node check.cjs \u00A0'],
    ['node check.cjs', 'node check.cjs \u3000'],
    ['npm test', '\u00A0npm test'],
  ]) {
    assert.equal(matchVerifyCommand(execCmd, planCmd).matched, false, `Expected rejected: ${JSON.stringify(execCmd)} vs ${JSON.stringify(planCmd)}`)
  }

  // Positive controls: exact Unicode match, ordinary ASCII space & horizontal tab
  assert.equal(matchVerifyCommand('node check.cjs alpha\u00A0beta', 'node check.cjs alpha\u00A0beta').matched, true)
  assert.equal(matchVerifyCommand('node check.cjs alpha\u3000beta', 'node check.cjs alpha\u3000beta').matched, true)
  assert.equal(matchVerifyCommand('node check.cjs \talpha \t beta', 'node check.cjs alpha beta').matched, true)

  // Controller E2E: U+00A0 and U+3000 mismatch -> blocks verified, supplement exact passes vs fails
  for (const [label, planCmd, execWrong, execRight, passRight] of [
    ['nbsp_mismatch_blocked', 'node check.cjs alpha\u00A0beta', 'node check.cjs alpha beta', null, false],
    ['ideographic_mismatch_blocked', 'node check.cjs alpha\u3000beta', 'node check.cjs alpha beta', null, false],
    ['nbsp_supplement_pass', 'node check.cjs alpha\u00A0beta', 'node check.cjs alpha beta', 'node check.cjs alpha\u00A0beta', true],
    ['nbsp_supplement_fail', 'node check.cjs alpha\u00A0beta', 'node check.cjs alpha beta', 'node check.cjs alpha\u00A0beta', false],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc9-${label}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const sid = `s-rc9-${label}`
      const h = createRc9Harness(dir, { sessionId: sid })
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
      h.emitBash(execWrong, { exitCode: 0, workdir: dir })
      assert.equal(await h.stop(), true)

      if (!execRight) {
        assert.equal(await h.stop(), false)
        const disk = await h.contracts.readCommitted(sid)
        assert.notEqual(disk.verificationStatus, 'verified')
        assert.equal(disk.workStatus, 'paused')
      } else if (passRight) {
        h.emitBash(execRight, { exitCode: 0, workdir: dir })
        assert.equal(await h.stop(), false)
        const disk = await h.contracts.readCommitted(sid)
        assert.equal(disk.workStatus, 'done')
        assert.equal(disk.verificationStatus, 'verified')
      } else {
        h.emitBash(execRight, { exitCode: 1, workdir: dir })
        assert.equal(await h.stop(), true)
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
