import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ContractStore } from '../src/contract-store.js'
import { extractVerifySubcommands, matchVerifyCommand } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function createRc8Harness(dir, { sessionId = 'sess-rc8-1' } = {}) {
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

test('RC8 #1: quote/escape-aware command matching preserves literal whitespace, empty args, and quoted && / redirects', async () => {
  // 4 negative variants from A #126 (single-quoted env, double-quoted env, quoted arg, compound subcommand)
  for (const [execCmd, planCmd] of [
    ["EXPECTED='alpha beta' npm test", "EXPECTED='alpha  beta' npm test"],
    ['EXPECTED="alpha beta" npm test', 'EXPECTED="alpha  beta" npm test'],
    ['node check.mjs "alpha beta"', 'node check.mjs "alpha  beta"'],
    ["npm run build && EXPECTED='alpha beta' npm test", "npm run build && EXPECTED='alpha  beta' npm test"],
    ['node check.mjs alpha\\ beta', 'node check.mjs alpha\\ \\ beta'],
    ['node check.mjs', 'node check.mjs ""'],
    ['node -e "console.log(\'a && b\')"', 'node -e "console.log(\'a && b 2>&1\')"'],
    ['node -e "console.log(\'a | tail\')"', 'node -e "console.log(\'a\')"'],
    ['npm test >/dev/null', 'npm test'],
    ['npm test 1>/dev/null', 'npm test'],
    ["EXPECTED='unclosed npm test", "EXPECTED='unclosed npm test"],
  ]) {
    assert.equal(matchVerifyCommand(execCmd, planCmd).matched, false, `Expected rejected: ${execCmd} vs ${planCmd}`)
  }

  // Positive controls: exact quoted literals + outer separating whitespace normalization + quoted &&/2>&1 preserved
  assert.equal(matchVerifyCommand("EXPECTED='alpha  beta'   npm   test", "EXPECTED='alpha  beta' npm test").matched, true)
  assert.equal(matchVerifyCommand('EXPECTED="alpha  beta" npm test 2>&1', 'EXPECTED="alpha  beta" npm test').matched, true)
  assert.equal(matchVerifyCommand('npm test 2>/dev/null', 'npm test').matched, true)
  assert.equal(matchVerifyCommand('node check.mjs   ""', 'node check.mjs ""').matched, true)
  assert.equal(matchVerifyCommand('node -e "console.log(\'a && b 2>&1\')"', 'node -e "console.log(\'a && b 2>&1\')"').matched, true)
  assert.deepEqual(
    extractVerifySubcommands('node -e "console.log(\'a && b 2>&1\')" && npm test'),
    ['node -e "console.log(\'a && b 2>&1\')"', 'npm test'],
  )

  // Controller E2E: mismatched single-space -> steer supplement -> exact two-space supplement pass vs fail
  for (const outcome of ['mismatched_only', 'supplement_exact_pass', 'supplement_exact_fail']) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-rc8-${outcome}-`))
    try {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
      const sid = `s-rc8-${outcome}`
      const h = createRc8Harness(dir, { sessionId: sid })
      await h.init()
      h.claim('Fix src/a.js')
      await h.submit({
        plan: 'Fix src/a.js',
        summary: 'Fix src/a.js',
        writeTargets: ['src/a.js'],
        items: [{ id: 'i1', quote: 'Fix src/a.js', expect: 'tests pass', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: "EXPECTED='alpha  beta' npm test" }],
      })
      h.emitEdit(join(dir, 'src/a.js'))
      // Mismatched single-space execution exits 0, MUST trigger supplement (not verified)
      h.emitBash("EXPECTED='alpha beta' npm test", { exitCode: 0, workdir: dir })
      assert.equal(await h.stop(), true)

      if (outcome === 'mismatched_only') {
        assert.equal(await h.stop(), false)
        const disk = await h.contracts.readCommitted(sid)
        assert.notEqual(disk.verificationStatus, 'verified')
        assert.equal(disk.workStatus, 'paused')
      } else if (outcome === 'supplement_exact_pass') {
        h.emitBash("EXPECTED='alpha  beta'   npm   test", { exitCode: 0, workdir: dir })
        assert.equal(await h.stop(), false)
        const disk = await h.contracts.readCommitted(sid)
        assert.equal(disk.workStatus, 'done')
        assert.equal(disk.verificationStatus, 'verified')
      } else {
        h.emitBash("EXPECTED='alpha  beta' npm test", { exitCode: 1, workdir: dir })
        assert.equal(await h.stop(), true) // local_fix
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
