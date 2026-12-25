import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cleanupTempDir } from './helpers/cleanup.mjs'

import { ContractStore } from '../src/contract-store.js'
import { buildToolDefinitions, wireOrchestratorHost } from '../src/host-wiring.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

function createRealDtoHarness(dir) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const listeners = new Map()
  const aListeners = new Map()
  const controller = new OrchestratorController({ store, llm, contracts })
  const agent = {
    id: 'sess-030-1',
    status: 'idle',
    session: { id: 'sess-030-1', header: { cwd: dir } },
    model: { provider: 'openai', model: 'gpt-6.2-sol', select(sel) { this.provider = sel.provider; this.model = sel.model } },
    steered: [],
    steer(m) { this.steered.push(m) },
    followup() {},
    ctx: {
      tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      on: (ev, fn) => { const l = aListeners.get(ev) || []; l.push(fn); aListeners.set(ev, l); return () => {} },
      emitTurnStopping: async (p) => { let r; for (const fn of aListeners.get('agent/turn-stopping') || []) r = await fn(p); return r },
    },
  }
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: { list: () => [agent], get: () => agent },
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }
  const emitHost = (ev, ...args) => {
    for (const fn of listeners.get(ev) || []) fn(...args)
  }

  return {
    store,
    telemetry,
    contracts,
    controller,
    agent,
    emitHost,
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
      emitHost('agent/created', { agent })
    },
    emitBash(callId, command, outputDto) {
      emitHost('session/event', agent.session, { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } })
      // Real @mode emit `tools/result` sends ONLY (exec, result) — no `next` callback!
      emitHost('tools/result', { agent, callId }, { output: outputDto, isError: (outputDto.exitCode ?? 0) !== 0 })
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: (outputDto.exitCode ?? 0) !== 0 } })
    },
  }
}

test('DSH 0.3.0-rc.1 compat: tools/result emit (2 args), dsh-tool-bash DTOs (truncated, promoted, sandbox.denied, cwd mismatch), and AbortSignal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-030-'))
  try {
    await mkdir(join(dir, 'pkg'), { recursive: true })
    await writeFile(join(dir, 'pkg/a.js'), 'export const a = 1\n', 'utf8')

    // 1. Truncated stream, promoted job, cwd mismatch
    const h1 = createRealDtoHarness(dir)
    await h1.init()
    h1.controller.onInboxClaimed(h1.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run checks' }] }, 1)
    await h1.controller.executeContract({
      action: 'submit',
      plan: 'Run checks',
      writeTargets: ['pkg/a.js'],
      items: [{ id: 'i1', quote: '`Run checks`', expect: 'all pass', checks: ['c_trunc', 'c_prom', 'c_cwd'] }],
      checks: [
        { id: 'c_trunc', when: 'after', command: 'npm run test:a' },
        { id: 'c_prom', when: 'after', command: 'npm run test:b' },
        { id: 'c_cwd', when: 'after', command: 'npm run test:c', cwd: 'pkg' },
      ],
    }, { agent: h1.agent, callId: 'sub1', signal: new AbortController().signal })

    h1.emitBash('b1', 'npm run test:a', { kind: 'foreground', cwd: dir, exitCode: 0, stdout: { text: 'ok', truncated: true }, stderr: { text: '', truncated: false } })
    h1.emitBash('b2', 'npm run test:b', { kind: 'promoted', cwd: dir, jobId: 'job-99', timeoutMs: 5000, output: 'running...' })
    h1.emitBash('b3', 'npm run test:c', { kind: 'foreground', cwd: dir, exitCode: 0, stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false } })

    const rt1 = h1.controller._runtimeFor(h1.agent.id)
    assert.equal(rt1.contractTracker.checks.get('c_trunc').status, 'unknown')
    assert.equal(rt1.contractTracker.checks.get('c_trunc').reason, 'output_truncated')
    assert.equal(rt1.contractTracker.checks.get('c_prom').status, 'unknown')
    assert.equal(rt1.contractTracker.checks.get('c_prom').reason, 'background_execution')
    assert.equal(rt1.contractTracker.checks.get('c_cwd').status, 'unknown')
    assert.equal(rt1.contractTracker.checks.get('c_cwd').reason, 'cwd_mismatch')

    // Turn-stopping with aborted signal pauses cleanly with 0 steers
    const ac = new AbortController()
    ac.abort()
    const contAbort = await h1.agent.ctx.emitTurnStopping({ agent: h1.agent, turn: 1, signal: ac.signal })
    assert.equal(contAbort, false)
    assert.equal(h1.agent.steered.length, 0)
    assert.equal(h1.contracts.getCached(h1.agent.id).outcome, 'pause')

    // 2. Sandbox denial -> env_blocked -> pause_env (not blind retry!)
    const h2 = createRealDtoHarness(dir)
    await h2.init()
    h2.controller.onInboxClaimed(h2.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run net check' }] }, 1)
    await h2.controller.executeContract({
      action: 'submit',
      plan: 'Run net check',
      writeTargets: ['pkg/a.js'],
      items: [{ id: 'i1', quote: 'Run net check', expect: 'passes', checks: ['c_net'] }],
      checks: [{ id: 'c_net', when: 'after', command: 'npm run net' }],
    }, { agent: h2.agent, callId: 'sub2', signal: new AbortController().signal })

    h2.emitBash('b4', 'npm run net', { kind: 'foreground', cwd: dir, exitCode: 1, stdout: { text: '', truncated: false }, stderr: { text: 'network blocked', truncated: false }, sandbox: { mode: 'workspace-write', denied: true } })
    const contSand = await h2.agent.ctx.emitTurnStopping({ agent: h2.agent, turn: 1, signal: new AbortController().signal })
    assert.equal(contSand, false)
    assert.equal(h2.contracts.getCached(h2.agent.id).outcome, 'pause_env')
    assert.ok(h2.contracts.getCached(h2.agent.id).riskIds.includes('env_blocked'))

    await cleanupTempDir(dir, [h1, h2])
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('DSH 0.3.0-rc.1 compat: all defineTool parameter and output schemas declare explicit boolean additionalProperties on every object node', () => {
  const allowedTypes = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json'])
  const validateValueSchema = (node, path) => {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path} must be a schema object`)
    if (Object.hasOwn(node, 'oneOf')) {
      assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${path}.oneOf must have >= 2 branches`)
      node.oneOf.forEach((branch, idx) => validateValueSchema(branch, `${path}.oneOf[${idx}]`))
      return
    }
    assert.ok(allowedTypes.has(node.type), `${path}.type (${String(node.type)}) must be supported`)
    if (node.type === 'object') {
      assert.ok(
        Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties === 'boolean',
        `${path}.additionalProperties must be explicitly true or false`,
      )
      if (node.properties !== undefined) {
        assert.ok(node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties), `${path}.properties must be an object`)
        for (const [k, prop] of Object.entries(node.properties)) {
          if (Object.hasOwn(prop, 'required')) assert.equal(prop.required, true, `${path}.properties.${k}.required must be true when present`)
          validateValueSchema(prop, `${path}.properties.${k}`)
        }
      }
    } else if (node.type === 'array' && node.items !== undefined) {
      validateValueSchema(node.items, `${path}.items`)
    }
  }

  const { handoffToolDef, handbackToolDef, contractToolDef } = buildToolDefinitions({ controller: {} })
  for (const def of [handoffToolDef, handbackToolDef, contractToolDef]) {
    assert.ok(def.parameters && typeof def.parameters === 'object' && !Array.isArray(def.parameters), `${def.name}.parameters must be an object`)
    for (const [k, prop] of Object.entries(def.parameters)) {
      if (Object.hasOwn(prop, 'required')) assert.equal(prop.required, true, `${def.name}.parameters.${k}.required must be true when present`)
      validateValueSchema(prop, `${def.name}.parameters.${k}`)
    }
    validateValueSchema(def.output.schema, `${def.name}.output.schema`)
  }
})
