import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cleanupTempDir, trackDirStores } from './helpers/cleanup.mjs'

import { ContractStore } from '../src/contract-store.js'
import { createSessionUsdReader, wireOrchestratorHost } from '../src/host-wiring.js'
import { CONTRACT_TOOL_NAME, HANDBACK_TOOL, HANDOFF_TOOL } from '../src/protocol.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

function freezeDeep(x) {
  if (x && typeof x === 'object') {
    for (const v of Object.values(x)) freezeDeep(v)
    return Object.freeze(x)
  }
  return x
}

async function openHarness(storageDir, { mode = 'on', approval = false, userQuestions = null, restart = false, supportInclude = true } = {}) {
  const logger = { warn() {}, error() {}, info() {}, debug() {} }
  const store = new OrchestratorStore({ storageDir, logger })
  const telemetry = new TelemetryStore({ storageDir, logger })
  const contracts = new ContractStore({ storageDir, logger })
  trackDirStores(storageDir, [store, telemetry, contracts])
  await store.load()
  await telemetry.load()
  if (!restart) {
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      requireUserApproval: approval,
      planner: PLANNER,
      executor: EXECUTOR,
      contractMode: mode,
    })
  }
  const llm = {
    listProviders: () => [{ id: PLANNER.provider }, { id: EXECUTOR.provider }],
    listModels: async (p) => (p === PLANNER.provider ? [{ id: PLANNER.model }] : [{ id: EXECUTOR.model, cost: { input: 0, output: 0 } }]),
  }

  const hostListeners = new Map()
  const agentListeners = new Map()
  const guards = []
  const registeredTools = []
  const includedProviders = []
  const notices = []
  const asks = []

  const ctx = {
    logger,
    llm,
    effect: (fn) => fn(),
    agents: { list: () => [] },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: (k) => (k === 'userQuestions' ? userQuestions : undefined),
    inject: () => {},
    on: (ev, fn) => {
      const l = hostListeners.get(ev) || []
      l.push(fn)
      hostListeners.set(ev, l)
      return () => {}
    },
    tools: {
      guard: (fn) => { guards.push(fn); return () => {} },
      register: (def) => { registeredTools.push(def); return () => {} },
      ...(supportInclude ? { include: (provider) => { includedProviders.push(provider); return () => {} } } : {}),
    },
  }

  const effectiveQuestions = userQuestions || {
    async ask({ questions }) {
      asks.push(questions[0])
      return { answers: [{ id: questions[0].id, selected: ['Approve'] }] }
    },
  }

  const controller = new OrchestratorController({
    store,
    contracts,
    llm,
    logger,
    getUserQuestions: () => effectiveQuestions,
  })
  controller.reconcileColdRestart()
  wireOrchestratorHost({ ctx, store, telemetry, contracts, controller, defineTool: (d) => d })

  const cwd = join(storageDir, 'tree')
  const id = 'sess-reg-1'
  const agent = {
    id,
    status: 'idle',
    session: { id, header: { cwd } },
    model: { ...PLANNER, select(r) { this.provider = r.provider; this.model = r.model } },
    steer(m) { notices.push(m.content[0].text) },
    followup() {},
    ctx: {
      tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      on: (ev, fn) => {
        const l = agentListeners.get(ev) || []
        l.push(fn)
        agentListeners.set(ev, l)
        return () => {}
      },
      emit: (ev, p) => {
        let r
        for (const fn of agentListeners.get(ev) || []) r = fn(p)
        return r
      },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of agentListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }
  for (const fn of hostListeners.get('agent/created') || []) fn({ agent })

  let step = 0
  const emitHost = (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) fn(...args)
  }
  const emitHostAsync = async (ev, ...args) => {
    for (const fn of hostListeners.get(ev) || []) await fn(...args)
  }
  const visibleTools = (targetAgent = agent) => includedProviders.flatMap((p) => p.getAll(targetAgent))
  const getTool = (name, targetAgent = agent) => {
    for (const p of includedProviders) {
      const t = p.get(name, targetAgent)
      if (t) return t
    }
    return undefined
  }
  const isDenied = (name, args, targetAgent = agent) => guards.some((g) => Boolean(g({ agent: targetAgent, name, arguments: args })))
  const claim = (text, turn = 1) => agent.ctx.emit('agent/inbox/claimed', {
    agent,
    turn,
    message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  const emitTool = async (name, args, value, { native = true, replaceError = false } = {}) => {
    const callId = `call-${++step}`
    assert.equal(isDenied(name, args), false, `${name} should not be blocked by guard`)
    emitHost('session/event', agent.session, { type: 'tool/call', data: { turn: 1, step, callId, name, arguments: JSON.stringify(args) } })
    if (name === 'edit') await writeFile(args.filePath || join(cwd, 'entry.txt'), 'fixed', 'utf8')
    const content = [{ type: 'text', text: name === 'bash' ? `${value?.stdout?.text ?? ''}\n[exit code: ${value?.exitCode ?? 0}]` : 'done' }]
    const result = { isError: false, [native ? 'value' : 'output']: value, content, meta: { cwd: value?.cwd } }
    await emitHostAsync('tools/post-execute', { agent, callId }, result, async () => ({ kind: 'accept' }))
    const final = replaceError ? { isError: true, error: { message: 'blocked' }, content: [{ type: 'text', text: 'blocked' }] } : result
    emitHost('tools/result', { agent, callId }, freezeDeep(final))
    emitHost('session/event', agent.session, {
      type: 'tool/result',
      data: {
        turn: 1,
        step,
        message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: final.content, isError: final.isError },
        ...(final.meta ? { meta: final.meta } : {}),
      },
    })
  }
  const flush = async () => { await store.flush(); await telemetry.flush(); await contracts.flush() }
  const readDisk = async () => JSON.parse(await readFile(join(storageDir, 'contracts', `${id}.json`), 'utf8'))
  const stop = async () => {
    const prev = notices.length
    const again = await agent.ctx.emitTurnStopping({ agent, signal: new AbortController().signal })
    await flush()
    const row = await readDisk()
    let action = 'inconsistent'
    if (again === true && notices.length === prev + 1) {
      const msg = notices[prev]
      if (msg.includes('executor_supplement_checks')) action = 'supplement'
      else if (msg.includes('executor_local_fix')) action = 'repair'
      else if (msg.includes('final_review')) action = 'review'
    } else if (again === false && notices.length === prev) {
      if (row.workStatus === 'done' && row.verificationStatus === 'verified') action = 'verified'
      else if (row.workStatus === 'paused' && row.verificationStatus !== 'verified') action = 'paused'
    }
    return { again, row, action }
  }

  return {
    id,
    cwd,
    store,
    telemetry,
    contracts,
    controller,
    agent,
    guards,
    registeredTools,
    includedProviders,
    notices,
    asks,
    emitHost,
    visibleTools,
    getTool,
    isDenied,
    claim,
    emitTool,
    stop,
    flush,
    readDisk,
  }
}

test('v0.9.0-fix #1: ctx.tools.include({ get, getAll }) scoping, fixed def reuse, guard & executeContract checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-scope-'))
  try {
    await mkdir(join(dir, 'tree'), { recursive: true })
    const h = await openHarness(dir, { mode: 'on' })

    // Missing scope, preset, or wrapped { agent } returns [] / undefined
    assert.deepEqual(h.includedProviders[0].getAll(undefined), [])
    assert.equal(h.includedProviders[0].get(CONTRACT_TOOL_NAME, undefined), undefined)
    assert.deepEqual(h.includedProviders[0].getAll({ id: 'preset' }), [])
    assert.equal(h.includedProviders[0].get(CONTRACT_TOOL_NAME, { id: 'preset' }), undefined)
    assert.deepEqual(h.includedProviders[0].getAll({ agent: h.agent }), [])
    assert.equal(h.includedProviders[0].get(CONTRACT_TOOL_NAME, { agent: h.agent }), undefined)

    // Eligible on session: contract + handback visible, handoff hidden; same fixed object reused
    const allOn = h.visibleTools()
    assert.deepEqual(allOn.map((t) => t.name).sort(), [CONTRACT_TOOL_NAME, HANDBACK_TOOL].sort())
    assert.equal(h.getTool(CONTRACT_TOOL_NAME), allOn.find((t) => t.name === CONTRACT_TOOL_NAME))
    assert.equal(h.getTool(HANDOFF_TOOL), undefined)

    // Stale declaration check: capture def while on, switch off -> hidden, guard denies, direct execute rejects
    const staleDef = h.getTool(CONTRACT_TOOL_NAME)
    h.store.updateSession(h.id, { contractMode: 'off' })
    assert.equal(h.visibleTools().some((t) => t.name === CONTRACT_TOOL_NAME), false)
    assert.equal(h.getTool(CONTRACT_TOOL_NAME), undefined)
    assert.equal(h.isDenied(CONTRACT_TOOL_NAME, { action: 'submit' }), true)
    const staleExec = await staleDef.execute({ action: 'submit', plan: 'p', items: [{ id: 'i1', quote: 'q', expect: 'e', checks: ['c1'] }], checks: [{ id: 'c1', command: 'npm test' }] }, { agent: h.agent })
    assert.equal(staleExec.ok, false)
    assert.equal(h.store.getSession(h.id).phase, 'planning')
    assert.equal(h.agent.model.model, PLANNER.model)
    h.store.updateSession(h.id, { contractMode: 'on' })

    // Subagent: zero tools, guard blocks contract, executeContract rejects
    const sub = { id: 'sub-1', session: { id: 'sub-1', header: { parentSession: h.id, origin: 'subagent' } } }
    assert.deepEqual(h.visibleTools(sub), [])
    assert.equal(h.getTool(CONTRACT_TOOL_NAME, sub), undefined)
    assert.equal(h.isDenied(CONTRACT_TOOL_NAME, { action: 'submit' }, sub), true)
    const subExec = await h.controller.executeContract({ action: 'submit' }, { agent: sub })
    assert.equal(subExec.ok, false)

    // off & record: contract tool hidden, guard blocks, executeContract rejects
    for (const m of ['off', 'record']) {
      h.store.updateSession(h.id, { contractMode: m })
      assert.deepEqual(h.visibleTools().map((t) => t.name).sort(), [HANDBACK_TOOL, HANDOFF_TOOL].sort())
      assert.equal(h.getTool(CONTRACT_TOOL_NAME), undefined)
      assert.equal(h.isDenied(CONTRACT_TOOL_NAME, { action: 'submit' }), true)
      const res = await h.controller.executeContract({ action: 'submit', plan: 'p', items: [{ id: 'i1', quote: 'q', expect: 'e', checks: ['c1'] }], checks: [{ id: 'c1', command: 'npm test' }] }, { agent: h.agent })
      assert.equal(res.ok, false)
    }

    // Fixed executionMode (isolated) -> contract ineligible (v1.1.0 enables inline)
    h.store.updateSession(h.id, { contractMode: 'on', executionMode: 'isolated' })
    assert.equal(h.getTool(CONTRACT_TOOL_NAME), undefined)
    assert.equal(h.isDenied(CONTRACT_TOOL_NAME, { action: 'submit' }), true)
    assert.equal((await h.controller.executeContract({ action: 'submit', plan: 'p', items: [{ id: 'i1', quote: 'q', expect: 'e', checks: ['c1'] }], checks: [{ id: 'c1', command: 'npm test' }] }, { agent: h.agent })).ok, false)

    // Legacy host without ctx.tools.include: never registers orchestrator_contract globally
    const hNoInc = await openHarness(dir, { mode: 'on', supportInclude: false })
    assert.equal(hNoInc.includedProviders.length, 0)
    assert.deepEqual(hNoInc.registeredTools.map((t) => t.name).sort(), [HANDBACK_TOOL, HANDOFF_TOOL].sort())

    await h.flush()
    await hNoInc.flush()
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #2 & #3: lateoff pauses without deducting; approve works for inline & self and preserves invalidations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-lateoff-approve-'))
  try {
    // 1. lateoff: submit on -> piped check -> switch off + flush -> stop pauses cleanly with no new pending
    const dLate = join(dir, 'late')
    await mkdir(join(dLate, 'tree'), { recursive: true })
    await writeFile(join(dLate, 'tree/entry.txt'), 'draft', 'utf8')
    const hLate = await openHarness(dLate, { mode: 'on' })
    hLate.claim('Check order')
    const subLate = await hLate.getTool(CONTRACT_TOOL_NAME).execute({
      action: 'submit',
      plan: 'Check order',
      writeTargets: ['entry.txt'],
      items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
      checks: [{ id: 'check', when: 'after', command: 'npm test' }],
    }, { agent: hLate.agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(subLate.ok, true)
    await hLate.emitTool('edit', { filePath: join(dLate, 'tree/entry.txt') }, { cwd: join(dLate, 'tree') })
    await hLate.emitTool('bash', { command: 'npm test 2>&1 | tail -5', workdir: join(dLate, 'tree') }, { kind: 'foreground', cwd: join(dLate, 'tree'), exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
    hLate.store.updateSession(hLate.id, { contractMode: 'off' })
    await hLate.flush()
    const lateStop = await hLate.stop()
    assert.equal(lateStop.action, 'paused')
    assert.equal(Boolean(lateStop.row.pendingActionId), false)
    assert.equal(lateStop.row.remainingActions.supplementBatch, 1)

    // 2. approve positive: inline AND self
    for (const ownerKind of ['inline', 'self']) {
      const dApp = join(dir, `app-${ownerKind}`)
      await mkdir(join(dApp, 'tree'), { recursive: true })
      await writeFile(join(dApp, 'tree/entry.txt'), 'draft', 'utf8')
      const hApp = await openHarness(dApp, { mode: 'on', approval: true })
      hApp.claim('Check order')
      if (ownerKind === 'self') {
        hApp.emitHost('session/event', hApp.agent.session, { type: 'tool/call', data: { callId: 'r1', name: 'read_file', arguments: JSON.stringify({ filePath: join(dApp, 'tree/entry.txt') }) } })
        hApp.emitHost('session/event', hApp.agent.session, { type: 'tool/result', data: { callId: 'r1', isError: false } })
      }
      const res = await hApp.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }, { agent: hApp.agent, callId: 'c1', signal: new AbortController().signal })
      assert.equal(res.ok, true)
      assert.equal(res.owner, ownerKind)
      assert.equal(hApp.asks.length, 1)
      await hApp.flush()
    }

    // 3. approve negative: executor route changed during approval -> invalidated
    const dInv = join(dir, 'app-inv')
    await mkdir(join(dInv, 'tree'), { recursive: true })
    await writeFile(join(dInv, 'tree/entry.txt'), 'draft', 'utf8')
    let hInv
    hInv = await openHarness(dInv, {
      mode: 'on',
      approval: true,
      userQuestions: {
        async ask({ questions }) {
          hInv.store.updateSession(hInv.id, { executor: { provider: 'workbuddy', model: 'other-exec' } })
          return { answers: [{ id: questions[0].id, selected: ['Approve'] }] }
        },
      },
    })
    hInv.claim('Check order')
    const resInv = await hInv.getTool(CONTRACT_TOOL_NAME).execute({
      action: 'submit',
      plan: 'Check order',
      writeTargets: ['entry.txt'],
      items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
      checks: [{ id: 'check', when: 'after', command: 'npm test' }],
    }, { agent: hInv.agent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(resInv.ok, false)
    assert.match(resInv.error, /invalidated/i)
    await hInv.flush()
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #4: native result.value verified & nativeblocked frozen error invalidates prior output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-native-'))
  try {
    for (const kind of ['native', 'nativeblocked']) {
      const d = join(dir, kind)
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: join(d, 'tree') }, { native: true })
      await h.emitTool('bash', { command: 'npm test', workdir: join(d, 'tree') }, {
        kind: 'foreground',
        cwd: join(d, 'tree'),
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 5000,
        stdout: { text: '1 passed', truncated: false },
        stderr: { text: '', truncated: false },
      }, { native: true, replaceError: kind === 'nativeblocked' })
      const stopRes = await h.stop()
      assert.equal(stopRes.action, kind === 'native' ? 'verified' : 'supplement')
    }
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #5: recover, secondfail (atomic quota), and cold restart pending protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-ledger-'))
  try {
    const runLedgerCase = async (kind) => {
      const d = join(dir, kind)
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      const input = {
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }
      await h.getTool(CONTRACT_TOOL_NAME).execute(input, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: join(d, 'tree') })
      await h.emitTool('bash', { command: 'npm test 2>&1 | tail -5', workdir: join(d, 'tree') }, { kind: 'foreground', cwd: join(d, 'tree'), exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
      const first = await h.stop()
      const pending = first.row.pendingActionId
      assert.equal(first.action, 'supplement')
      assert.ok(pending)
      assert.equal(first.row.remainingActions.supplementBatch, 0)

      if (kind === 'cold') {
        const next = await openHarness(d, { mode: 'on', restart: true })
        next.claim('Check order', 2)
        const sub2 = await next.controller.executeContract(structuredClone(input), { agent: next.agent, callId: 'c2', signal: new AbortController().signal })
        assert.equal(sub2.ok, false)
        await next.flush()
        const saved = await next.readDisk()
        assert.equal(saved.pendingActionId, pending)
        assert.equal(saved.remainingActions.supplementBatch, 0)
        return
      }

      if (kind === 'secondfail') {
        await h.emitTool('bash', { command: 'npm test', workdir: join(d, 'tree') }, { kind: 'foreground', cwd: join(d, 'tree'), exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 failed', truncated: false }, stderr: { text: '', truncated: false } })
        const second = await h.stop()
        assert.equal(second.action, 'repair')
        assert.equal(second.row.settledActionIds.filter((s) => s === pending).length, 1)
        assert.ok(second.row.pendingActionId && second.row.pendingActionId !== pending)
        assert.equal(second.row.remainingActions.localFix, 0)
        assert.equal(second.row.riskIds.some((x) => x.startsWith('pending_action_active:')), false)
      } else {
        await h.emitTool('bash', { command: 'npm test', workdir: join(d, 'tree') }, { kind: 'foreground', cwd: join(d, 'tree'), exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
        const second = await h.stop()
        assert.equal(second.action, 'verified')
        assert.equal(second.row.settledActionIds.filter((s) => s === pending).length, 1)
        assert.equal(second.row.pendingActionId, null)
        assert.equal(second.row.remainingActions.localFix, 1)
      }
    }

    await runLedgerCase('recover')
    await runLedgerCase('secondfail')
    await runLedgerCase('cold')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #6: chinese review, resume preserves review without leaking to new task, semicolon, splitdiff, directories, changedir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-rules-'))
  try {
    const runRule = async (name) => {
      const d = join(dir, name)
      const subDir = join(d, 'tree/subdir')
      await mkdir(subDir, { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      const userMsg = name === 'chinese'
        ? 'Check order，交付前必须复核。'
        : ((name === 'english' || name === 'resume') ? 'Check order and review before delivery' : 'Check order')
      h.claim(userMsg)
      const combined = 'npm test && npm run build'
      const split = name.startsWith('split')
      const check = { id: 'check', when: 'after', command: (split || ['chain', 'semicolon'].includes(name)) ? combined : 'npm test' }
      const checks = [check]
      if (split) {
        checks.unshift({ id: 'base', when: 'before', command: combined })
        check.compareTo = 'base'
      }
      if (name === 'directories') checks.push({ ...check, id: 'root', cwd: '.' })
      if (['directories', 'changedir'].includes(name)) check.cwd = 'subdir'
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: checks.map((c) => c.id) }],
        checks,
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })

      if (name === 'resume') {
        h.emitHost('session/event', h.agent.session, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'temporary error' } } } })
        h.claim('继续', 2)
        assert.equal(h.store.getSession(h.id).phase, 'executing')
      }
      const bash = (cmd, text = '1 passed', wd = join(d, 'tree'), exitCode = 0) => h.emitTool('bash', { command: cmd, workdir: wd }, { kind: 'foreground', cwd: wd, exitCode, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text, truncated: false }, stderr: { text: '', truncated: false } })
      if (split) { await bash('npm test', 'A'); await bash('npm run build', 'built') }
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: join(d, 'tree') })
      if (split) { await bash('npm test', name === 'splitdiff' ? 'B' : 'A'); await bash('npm run build', 'built') }
      else if (name === 'chain') await bash(combined)
      else if (name === 'semicolon') await bash('npm test; npm run build', '1 failed\nbuild ok')
      else if (name === 'directories') { await bash('npm test', '1 passed', join(d, 'tree')); await bash('npm test', '1 passed', subDir) }
      else if (name === 'changedir') await bash('cd .. && npm test', '1 passed', subDir)
      else await bash('npm test')
      const res = await h.stop()

      if (name === 'resume') {
        // New unrelated user task must NOT inherit review flag
        h.claim('Check order', 3)
        assert.equal(h.controller._runtimeFor(h.id).contractUserRequestedReview, false)
      }
      return res.action
    }

    assert.equal(await runRule('english'), 'review')
    assert.equal(await runRule('chinese'), 'review')
    assert.equal(await runRule('resume'), 'review')
    assert.equal(await runRule('chain'), 'verified')
    assert.equal(await runRule('semicolon'), 'supplement')
    assert.equal(await runRule('splitsame'), 'verified')
    assert.equal(await runRule('splitdiff'), 'repair')
    assert.equal(await runRule('directories'), 'verified')
    assert.equal(await runRule('changedir'), 'supplement')
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #7: index.js wires getSessionUsd via createSessionUsdReader to enforce sessionBudgetUsd', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-usd-'))
  try {
    const idxSource = await readFile(new URL('../index.js', import.meta.url), 'utf8')
    assert.match(idxSource, /getSessionUsd:\s*createSessionUsdReader\(/)

    const store = new OrchestratorStore({ storageDir: dir })
    const telemetry = new TelemetryStore({ storageDir: dir })
    await store.load()
    await telemetry.load()
    store.updateGlobal({
      defaultEnabled: true,
      contractMode: 'on',
      sessionBudgetUsd: 0.01,
      planner: PLANNER,
      executor: EXECUTOR,
    })

    const llm = {
      listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
      listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free', cost: { input: 0, output: 0 } }]),
    }
    const controller = new OrchestratorController({
      store,
      llm,
      getSessionUsd: createSessionUsdReader({ telemetry, store }),
    })

    const sid = 'sess-usd-1'
    const agent = {
      id: sid,
      session: { id: sid, header: { cwd: dir } },
      model: { ...PLANNER, select() {} },
      ctx: {
        tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      },
    }
    assert.equal(controller.getSessionUsd(sid), 0)

    telemetry.recordSessionEvent(agent.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: PLANNER }, usage: { inputTokens: 50000, outputTokens: 10000 } },
    }, 'planner', PLANNER)
    assert.ok(controller.getSessionUsd(sid) >= 0.01)

    controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check order' }] }, 1)
    const blocked = await controller.executeContract({
      action: 'submit',
      plan: 'Check order',
      writeTargets: ['entry.txt'],
      items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
    }, { agent, callId: 'c-usd', signal: new AbortController().signal })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /budget/i)

    await store.flush()
    await telemetry.flush()
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #8: distinctsame vs distinct, aborted frozen replacement, noresult/unrelated/settle-fail, and infra_recover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-1d463ec-'))
  try {
    // 1. distinctsame (npm run baseline vs npm test with identical output) -> verified; distinct -> repair
    for (const kind of ['distinctsame', 'distinct']) {
      const d = join(dir, kind)
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['before', 'check'] }],
        checks: [
          { id: 'before', when: 'before', command: 'npm run baseline' },
          { id: 'check', when: 'after', command: 'npm test', compareTo: 'before' },
        ],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      const bash = (cmd, text = '1 passed', exitCode = 0) => h.emitTool('bash', { command: cmd, workdir: wd }, { kind: 'foreground', cwd: wd, exitCode, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text, truncated: false }, stderr: { text: '', truncated: false } })
      await bash('npm run baseline', '1 passed')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await bash('npm test', kind === 'distinct' ? 'different result' : '1 passed')
      const res = await h.stop()
      assert.equal(res.action, kind === 'distinctsame' ? 'verified' : 'repair')
    }

    // 2. aborted: frozen tools/result with aborted: true invalidates prior post-execute success -> supplement
    {
      const d = join(dir, 'aborted')
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      const callId = 'call-abort'
      h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { turn: 1, step: 2, callId, name: 'bash', arguments: JSON.stringify({ command: 'npm test', workdir: wd }) } })
      const initialVal = { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } }
      h.controller.onToolPostExecute({ agent: h.agent, callId }, { isError: false, value: initialVal, content: [{ type: 'text', text: '1 passed' }] })
      const abortedVal = { ...initialVal, aborted: true }
      h.controller.onToolResult({ agent: h.agent, callId }, { isError: false, value: abortedVal, content: [{ type: 'text', text: '1 passed' }] })
      h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { turn: 1, step: 2, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: '1 passed' }], isError: false } } })
      const res = await h.stop()
      assert.equal(res.action, 'supplement')
    }

    // 3. noresult, unrelated (npm run lint), and settleAction failure must NOT settle, deduct, or dispatch
    for (const kind of ['noresult', 'unrelated', 'settlefail']) {
      const d = join(dir, kind)
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await h.emitTool('bash', { command: 'npm test 2>&1 | tail -5', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
      const first = await h.stop()
      const pending = first.row.pendingActionId
      assert.equal(first.action, 'supplement')
      assert.ok(pending)

      if (kind === 'unrelated') {
        await h.emitTool('bash', { command: 'npm run lint', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: 'lint ok', truncated: false }, stderr: { text: '', truncated: false } })
      } else if (kind === 'settlefail') {
        await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
        h.contracts.settleAction = async () => ({ ok: false, error: 'simulated_settle_error' })
      }
      const second = await h.stop()
      assert.equal(second.action, 'paused')
      assert.equal(second.row.settledActionIds.filter((s) => s === pending).length, 0)
      assert.equal(second.row.pendingActionId, pending)
      assert.equal(second.row.remainingActions.localFix, 1)
      assert.equal(second.row.remainingActions.supplementBatch, 0)
    }

    // 4. infra_recover: 503 dispatches once, retry pass clears & allows next submit; retry 503 settles & allows next submit; no steer pauses without pending
    {
      const d = join(dir, 'infra-pass')
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      const input = {
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }
      await h.getTool(CONTRACT_TOOL_NAME).execute(input, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '503 Service Unavailable', truncated: false }, stderr: { text: '', truncated: false } })
      const first = await h.stop()
      assert.equal(first.again, true)
      assert.ok(first.row.pendingActionId)
      assert.equal(first.row.remainingActions.infraRecover, 0)
      assert.match(h.notices.at(-1), /infra_recover/)

      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
      const second = await h.stop()
      assert.equal(second.action, 'verified')
      assert.equal(second.row.pendingActionId, null)

      h.claim('Check order', 2)
      const nextSub = await h.getTool(CONTRACT_TOOL_NAME).execute(structuredClone(input), { agent: h.agent, callId: 'c2', signal: new AbortController().signal })
      assert.equal(nextSub.ok, true)
    }

    {
      const d = join(dir, 'infra-double503')
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      const input = {
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }
      await h.getTool(CONTRACT_TOOL_NAME).execute(input, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '503 Service Unavailable', truncated: false }, stderr: { text: '', truncated: false } })
      await h.stop()
      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '503 Service Unavailable', truncated: false }, stderr: { text: '', truncated: false } })
      const second = await h.stop()
      assert.equal(second.action, 'paused')
      assert.equal(second.row.outcome, 'settle_partial')
      assert.equal(second.row.pendingActionId, null)

      h.claim('Check order', 2)
      const nextSub = await h.getTool(CONTRACT_TOOL_NAME).execute(structuredClone(input), { agent: h.agent, callId: 'c2', signal: new AbortController().signal })
      assert.equal(nextSub.ok, true)
    }

    {
      const d = join(dir, 'infra-nosteer')
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.agent.steer = undefined
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '503 Service Unavailable', truncated: false }, stderr: { text: '', truncated: false } })
      const stopped = await h.stop()
      assert.equal(stopped.action, 'paused')
      assert.equal(stopped.row.pendingActionId, null)
      assert.equal(stopped.row.remainingActions.infraRecover, 1)
    }
  } finally {
    await cleanupTempDir(dir)
  }
})

test('v0.9.0-fix #9: adjudication resubmit defers settle until approved & preserves quotas/dedup; unconfirmed/stale/unrelated-check results never settle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v090-8e0fd26-'))
  try {
    // 1. planner_adjudicate resubmit: 2x exit=1 -> adjudicate pending P -> invalid/rejected resubmit leaves P unsettled -> approved resubmit settles P once and keeps quotas/dedup
    {
      const d = join(dir, 'adjudicate-flow')
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      let nextDecision = 'Approve'
      const h = await openHarness(d, {
        mode: 'on',
        approval: true,
        userQuestions: {
          async ask({ questions }) {
            return { answers: [{ id: questions[0].id, selected: [nextDecision] }] }
          },
        },
      })
      h.claim('Check order')
      const validInput = {
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }
      const sub1 = await h.getTool(CONTRACT_TOOL_NAME).execute(validInput, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      assert.equal(sub1.ok, true)
      const wd = join(d, 'tree')
      const failBash = () => h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 failed', truncated: false }, stderr: { text: '', truncated: false } })

      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await failBash()
      const s1 = await h.stop()
      assert.equal(s1.action, 'repair')
      assert.equal(s1.row.remainingActions.localFix, 0)

      await failBash()
      const s2 = await h.stop()
      assert.equal(s2.again, true)
      assert.match(h.notices.at(-1), /contract adjudicate/)
      const adjPending = s2.row.pendingActionId
      assert.ok(adjPending)
      assert.equal(s2.row.remainingActions.adjudicate, 0)

      // Empty items resubmit must fail and NOT settle P
      const badResub = await h.getTool(CONTRACT_TOOL_NAME).execute({ ...validInput, items: [] }, { agent: h.agent, callId: 'c-bad', signal: new AbortController().signal })
      assert.equal(badResub.ok, false)
      await h.flush()
      let disk = await h.readDisk()
      assert.equal(disk.pendingActionId, adjPending)
      assert.equal(disk.settledActionIds.includes(adjPending), false)

      // User Keep planning must fail and NOT settle P
      nextDecision = 'Keep planning'
      const rejResub = await h.getTool(CONTRACT_TOOL_NAME).execute(validInput, { agent: h.agent, callId: 'c-rej', signal: new AbortController().signal })
      assert.equal(rejResub.ok, false)
      await h.flush()
      disk = await h.readDisk()
      assert.equal(disk.pendingActionId, adjPending)
      assert.equal(disk.settledActionIds.includes(adjPending), false)

      // Approved valid resubmit settles P once and preserves localFix=0, adjudicate=0, dedupedFailures, adjudicationDone
      nextDecision = 'Approve'
      const okResub = await h.getTool(CONTRACT_TOOL_NAME).execute({ ...validInput, plan: 'Adjusted plan' }, { agent: h.agent, callId: 'c-ok', signal: new AbortController().signal })
      assert.equal(okResub.ok, true)
      await h.flush()
      disk = await h.readDisk()
      assert.equal(disk.pendingActionId, null)
      assert.equal(disk.settledActionIds.filter((x) => x === adjPending).length, 1)
      assert.equal(disk.remainingActions.localFix, 0)
      assert.equal(disk.remainingActions.adjudicate, 0)
      assert.ok(disk.dedupedFailures.length > 0)
      assert.equal(h.controller._runtimeFor(h.id).contractAdjudicationDone, true)

      // Further failure hits settle_partial cap (no infinite localFix/adjudicate loop)
      await failBash()
      const s3 = await h.stop()
      assert.equal(s3.action, 'paused')
      assert.equal(s3.row.outcome, 'settle_partial')
      assert.equal(s3.row.pendingActionId, null)
      assert.equal(s3.row.remainingActions.localFix, 0)
      assert.equal(s3.row.remainingActions.adjudicate, 0)
    }

    // 2. TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN, and stale results must NOT settle pending action P
    for (const kind of ['TOOL_NOT_STARTED', 'TOOL_OUTCOME_UNKNOWN', 'stale']) {
      const d = join(dir, `unconf-${kind}`)
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['check'] }],
        checks: [{ id: 'check', when: 'after', command: 'npm test' }],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await h.emitTool('bash', { command: 'npm test 2>&1 | tail -5', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
      const first = await h.stop()
      const pending = first.row.pendingActionId
      assert.equal(first.action, 'supplement')
      assert.ok(pending)

      const callId = 'call-unconf'
      h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { turn: 1, step: 9, callId, name: 'bash', arguments: JSON.stringify({ command: 'npm test', workdir: wd }) } })
      if (kind === 'stale') {
        // Edit advances workRev before the earlier bash call returns
        await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
        const val = { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } }
        h.controller.onToolResult({ agent: h.agent, callId }, { isError: false, value: val, content: [{ type: 'text', text: '1 passed' }] })
        h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { turn: 1, step: 9, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: '1 passed' }], isError: false } } })
      } else {
        h.emitHost('session/event', h.agent.session, {
          type: 'tool/result',
          data: {
            turn: 1,
            step: 9,
            error: { code: kind, message: kind },
            message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [], isError: true },
          },
        })
      }
      const second = await h.stop()
      assert.equal(second.action, 'paused')
      assert.equal(second.row.pendingActionId, pending)
      assert.equal(second.row.settledActionIds.includes(pending), false)
      assert.equal(second.row.remainingActions.localFix, 1)
    }

    // 3. Same contract: check A passed, check B missing -> rerunning only A must NOT settle B's pending action
    {
      const d = join(dir, 'a-passed-b-missing')
      await mkdir(join(d, 'tree'), { recursive: true })
      await writeFile(join(d, 'tree/entry.txt'), 'draft', 'utf8')
      const h = await openHarness(d, { mode: 'on' })
      h.claim('Check order')
      await h.getTool(CONTRACT_TOOL_NAME).execute({
        action: 'submit',
        plan: 'Check order',
        writeTargets: ['entry.txt'],
        items: [{ id: 'entry', quote: 'Check order', expect: 'ok', checks: ['checkA', 'checkB'] }],
        checks: [
          { id: 'checkA', when: 'after', command: 'npm test' },
          { id: 'checkB', when: 'after', command: 'npm run build' },
        ],
      }, { agent: h.agent, callId: 'c1', signal: new AbortController().signal })
      const wd = join(d, 'tree')
      await h.emitTool('edit', { filePath: join(d, 'tree/entry.txt') }, { cwd: wd })
      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
      const first = await h.stop()
      const pendingB = first.row.pendingActionId
      assert.equal(first.action, 'supplement')
      assert.ok(pendingB)

      // Rerun only checkA (npm test) without running checkB (npm run build)
      await h.emitTool('bash', { command: 'npm test', workdir: wd }, { kind: 'foreground', cwd: wd, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5000, stdout: { text: '1 passed', truncated: false }, stderr: { text: '', truncated: false } })
      const second = await h.stop()
      assert.equal(second.action, 'paused')
      assert.equal(second.row.pendingActionId, pendingB)
      assert.equal(second.row.settledActionIds.includes(pendingB), false)
    }
  } finally {
    await cleanupTempDir(dir)
  }
})
