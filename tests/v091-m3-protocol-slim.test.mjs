import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONTRACT_TOOL, validateContractSubmit } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { buildToolDefinitions, wireOrchestratorHost } from '../src/host-wiring.js'
import { buildContractProtocolSection, HANDBACK_TOOL } from '../src/protocol.js'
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

function createM3Harness(dir, { sessionId = 'sess-m3-1', withReviewer = false } = {}) {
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
  let includedRegistry = null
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
    tools: {
      guard: () => () => {},
      register: () => () => {},
      include: (reg) => { includedRegistry = reg; return () => {} },
    },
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
    emitHost,
    getIncluded: () => includedRegistry,
    async init() {
      await store.load()
      await telemetry.load()
      store.updateGlobal({
        defaultEnabled: true,
        contractMode: 'on',
        planner: PLANNER,
        executor: EXECUTOR,
        ...(withReviewer ? { reviewer: REVIEWER, finalReview: 'always' } : {}),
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
      const callId = `m3-w-${++step}`
      emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name: 'edit', arguments: JSON.stringify({ filePath }) } })
      await writeFile(join(dir, filePath), content, 'utf8')
      const resObj = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'edited' }] }
      await emitHostAsync('tools/post-execute', { agent, callId }, resObj, async () => ({ kind: 'accept' }))
      emitHost('tools/result', { agent, callId }, freezeDeep(resObj))
      emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: false } })
    },
    async emitBash(command, exitCode = 0, stdoutText = '1 passed') {
      const callId = `m3-b-${++step}`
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
  }
}

test('M3 #1: role/state-scoped tool surface hides bind/review when bound & passes DSH 0.3.0 schema check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m3-scope-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')

    // 1a. Validate all contractToolVariants adhere to DSH 0.3.0 explicit additionalProperties rules
    const allowedTypes = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json'])
    const validateNode = (node, path) => {
      assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path} must be object`)
      if (Object.hasOwn(node, 'oneOf')) {
        assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2)
        node.oneOf.forEach((b, i) => validateNode(b, `${path}.oneOf[${i}]`))
        return
      }
      assert.ok(allowedTypes.has(node.type), `${path}.type invalid: ${node.type}`)
      if (node.type === 'object') {
        assert.equal(typeof node.additionalProperties, 'boolean', `${path}.additionalProperties must be boolean`)
      } else if (node.type === 'array' && node.items) {
        validateNode(node.items, `${path}.items`)
      }
    }
    const { contractToolDef, contractToolVariants } = buildToolDefinitions({ controller: {} })
    for (const [role, def] of [['full', contractToolDef], ...Object.entries(contractToolVariants)]) {
      for (const [k, prop] of Object.entries(def.parameters)) {
        validateNode(prop, `${role}.parameters.${k}`)
      }
      validateNode(def.output.schema, `${role}.output.schema`)
    }

    // 1b. Planning -> planner_plan; bound Executor -> executor_bound (no bind/review/submit); Dedicated Reviewer -> reviewer
    const hRev = createM3Harness(dir, { sessionId: 'sess-scope-rev', withReviewer: true })
    await hRev.init()
    const reg = hRev.getIncluded()

    const planTool = reg.get(CONTRACT_TOOL, hRev.agent)
    assert.deepEqual(planTool.parameters.action.enum, ['submit'])
    assert.equal(planTool.parameters.taskId, undefined)
    assert.equal(planTool.parameters.bindings, undefined)
    assert.equal(planTool.parameters.verdict, undefined)
    assert.equal(planTool.parameters.reason, undefined)

    hRev.claim('Update a.js')
    const subBound = await hRev.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: hRev.agent, callId: 's-bound', signal: new AbortController().signal })
    assert.equal(subBound.ok, true)

    const execBoundTool = reg.getAll(hRev.agent).find((t) => t.name === CONTRACT_TOOL)
    assert.deepEqual(execBoundTool.parameters.action.enum, ['escalate'])
    assert.deepEqual(Object.keys(execBoundTool.parameters).sort(), ['action', 'options', 'proposedTargets', 'reason', 'summary'])
    assert.equal(execBoundTool.parameters.bind, undefined)
    assert.equal(execBoundTool.parameters.bindings, undefined)
    assert.equal(execBoundTool.parameters.verdict, undefined)
    assert.equal(reg.get(HANDBACK_TOOL, hRev.agent), undefined)

    await hRev.emitWrite('a.js', 'export const a = 2\n')
    await hRev.emitBash('npm test', 0, '1 passed')
    const contRev = await hRev.agent.ctx.emitTurnStopping({ agent: hRev.agent, signal: new AbortController().signal })
    assert.equal(contRev, true)
    assert.equal(hRev.store.getSession(hRev.agent.id).phase, 'reviewing')

    const reviewerTool = reg.get(CONTRACT_TOOL, hRev.agent)
    assert.deepEqual(reviewerTool.parameters.action.enum, ['review'])
    assert.deepEqual(Object.keys(reviewerTool.parameters).sort(), ['action', 'issueIds', 'summary', 'verdict'])

    // 1c. Unbound check -> executor_unbound; once bound -> immediately narrows to executor_bound; Planner-as-reviewer -> planner_review
    const unbDir = join(dir, 'unb')
    const hUnb = createM3Harness(unbDir, { sessionId: 'sess-scope-unb', withReviewer: false })
    await hUnb.init()
    const regUnb = hUnb.getIncluded()
    hUnb.claim('Update a.js')
    const subUnb = await hUnb.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'i1', quote: 'Update a.js', expect: 'passes', checks: ['c-u'] }],
      checks: [{ id: 'c-u', when: 'after', assertions: ['exits 0'] }],
      review: 'required',
    }, { agent: hUnb.agent, callId: 's-unb', signal: new AbortController().signal })
    assert.equal(subUnb.ok, true)

    assert.deepEqual(regUnb.get(CONTRACT_TOOL, hUnb.agent).parameters.action.enum, ['bind', 'escalate'])
    hUnb.emitContractToolCall('bind-u', { action: 'bind', id: 'c-u', command: 'npm test' })
    const bRes = await hUnb.controller.executeContract({ action: 'bind', id: 'c-u', command: 'npm test' }, { agent: hUnb.agent, callId: 'bind-u' })
    assert.equal(bRes.ok, true)
    assert.deepEqual(regUnb.get(CONTRACT_TOOL, hUnb.agent).parameters.action.enum, ['escalate'])

    await hUnb.emitWrite('a.js', 'export const a = 3\n')
    await hUnb.emitBash('npm test', 0, '1 passed')
    const contPlanRev = await hUnb.agent.ctx.emitTurnStopping({ agent: hUnb.agent, signal: new AbortController().signal })
    assert.equal(contPlanRev, true)
    assert.deepEqual(regUnb.get(CONTRACT_TOOL, hUnb.agent).parameters.action.enum, ['review', 'submit'])
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M3 #2: controller-bound identity succeeds without model version fields and rejects late stale calls across workRev & turn shifts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m3-bind-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    const h = createM3Harness(dir, { withReviewer: true })
    await h.init()
    h.claim('Update a.js', 1)

    // Bind fresh submit call at turn 1 -> executes cleanly
    h.emitContractToolCall('sub-1', { action: 'submit' })
    const sub1 = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: h.agent, callId: 'sub-1', signal: new AbortController().signal })
    assert.equal(sub1.ok, true)

    // Bind escalate call at workRev=0, then edit bumps workRev=1 -> late escalate call MUST fail closed
    h.emitContractToolCall('late-esc', { action: 'escalate' })
    await h.emitWrite('a.js', 'export const a = 2\n')
    const lateEsc = await h.controller.executeContract({
      action: 'escalate',
      reason: 'stale',
      summary: 'Late call from old workRev',
    }, { agent: h.agent, callId: 'late-esc', signal: new AbortController().signal })
    assert.equal(lateEsc.ok, false)
    assert.match(lateEsc.error, /workRev changed/i)
    assert.equal(h.store.getSession(h.agent.id).phase, 'executing')

    // Pass check -> enter final_review -> bind review call at workRev=1 WITHOUT repeating taskId/contractRev/workRev -> succeeds
    await h.emitBash('npm test', 0, '1 passed')
    assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal }), true)
    assert.equal(h.store.getSession(h.agent.id).phase, 'reviewing')

    // Unbound unversioned review still fails closed
    const unboundRev = await h.controller.executeContract({ action: 'review', verdict: 'approved' }, { agent: h.agent })
    assert.equal(unboundRev.ok, false)

    h.emitContractToolCall('rev-bound', { action: 'review', verdict: 'approved' })
    const boundRev = await h.controller.executeContract({ action: 'review', verdict: 'approved' }, { agent: h.agent, callId: 'rev-bound' })
    assert.equal(boundRev.ok, true)
    assert.equal(boundRev.taskId, sub1.taskId)

    // Late call across turn boundary MUST fail closed
    h.emitContractToolCall('turn1-submit', { action: 'submit' })
    h.claim('New user turn', 2)
    const crossTurn = await h.controller.executeContract({
      action: 'submit',
      plan: 'Old turn plan',
      targets: ['a.js'],
      verify: ['npm test'],
    }, { agent: h.agent, callId: 'turn1-submit', signal: new AbortController().signal })
    assert.equal(crossTurn.ok, false)
    assert.match(crossTurn.error, /turn\/config changed/i)
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M3 #3: compact submit (plan/targets/verify/replanIf) verifies machine checks and never auto-passes missing criteria', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-m3-compact-'))
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')

    // 3a. Missing/empty verify or before-only verify rejected (never auto-pass missing criteria)
    assert.equal(validateContractSubmit({ plan: 'Fix a.js', targets: ['a.js'] }, { userText: 'Fix a.js' }).ok, false)
    assert.equal(validateContractSubmit({ plan: 'Fix a.js', targets: ['a.js'], verify: [] }, { userText: 'Fix a.js' }).ok, false)
    assert.equal(validateContractSubmit({ plan: 'Fix a.js', targets: ['a.js'], verify: ['  '] }, { userText: 'Fix a.js' }).ok, false)
    assert.equal(validateContractSubmit({ plan: 'Fix a.js', targets: ['a.js'], verify: [{ id: 'b', when: 'before', command: 'npm test' }] }, { userText: 'Fix a.js' }).ok, false)

    // 3b. criteria[] + verify[] synthesizes grounded machine-checked items (judgment: false)
    const withCriteria = validateContractSubmit({
      plan: 'Fix a.js',
      targets: ['a.js'],
      verify: ['npm test'],
      criteria: ['Updates export', 'All unit tests pass'],
    }, { userText: 'Fix a.js' })
    assert.equal(withCriteria.ok, true)
    assert.equal(withCriteria.contract.items.length, 2)
    assert.equal(withCriteria.contract.items[0].judgment, false)
    assert.deepEqual(withCriteria.contract.items[0].checks, ['v1'])

    // 3c. E2E compact submit: missing check run steers supplement; passing check delivers done
    const h = createM3Harness(dir)
    await h.init()
    h.claim('Fix a.js and pass tests')
    const sub = await h.controller.executeContract({
      action: 'submit',
      plan: 'Update a.js and verify',
      targets: ['a.js'],
      verify: ['npm test'],
      replanIf: ['Need another file'],
    }, { agent: h.agent, callId: 's-c', signal: new AbortController().signal })
    assert.equal(sub.ok, true)
    assert.equal(sub.owner, 'inline') // replanIf keeps inline ownership

    await h.emitWrite('a.js', 'export const a = 2\n')
    const contSupp = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(contSupp, true)
    assert.match(h.agent.steered[0].content[0].text, /executor_supplement_checks/)

    await h.emitBash('npm test', 0, '1 passed')
    const contDone = await h.agent.ctx.emitTurnStopping({ agent: h.agent, signal: new AbortController().signal })
    assert.equal(contDone, false)
    const disk = await h.contracts.readCommitted(h.agent.id)
    assert.equal(disk.verificationStatus, 'verified')
    assert.equal(disk.outcome, 'verified')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('M3 #4: slim buildContractProtocolSection stays < 1,600 chars with and without reviewer', () => {
  const withoutRev = buildContractProtocolSection({
    effective: {
      enabled: true,
      enforceReadOnlyInPlan: true,
      planner: PLANNER,
      executor: EXECUTOR,
    },
  })
  const withRev = buildContractProtocolSection({
    effective: {
      enabled: true,
      enforceReadOnlyInPlan: true,
      planner: PLANNER,
      executor: EXECUTOR,
      reviewer: REVIEWER,
    },
  })
  assert.ok(withoutRev.length < 1600, `withoutRev length=${withoutRev.length}`)
  assert.ok(withRev.length < 1600, `withRev length=${withRev.length}`)
  assert.match(withRev, /plan, targets, verify, replanIf\?/)
  assert.match(withRev, /action: "escalate"/)
  assert.match(withRev, /EVERY item MUST set either non-empty `checks: \[id\]` or `judgment: true`/)
})
