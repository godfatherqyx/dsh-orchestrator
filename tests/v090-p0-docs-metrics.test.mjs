import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { handleOrchestratorCommand } from '../src/commands.js'
import { ContractStore } from '../src/contract-store.js'
import { exportTelemetryReport } from '../src/export.js'
import { buildToolDefinitions, createSessionUsdReader, wireOrchestratorHost } from '../src/host-wiring.js'
import { buildContractProtocolSection } from '../src/protocol.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { OrchestratorController } from '../src/state-machine.js'
import { OrchestratorStore } from '../src/storage.js'
import { TelemetryStore } from '../src/telemetry.js'

const PLANNER = { provider: 'openai', model: 'gpt-6.2-sol' }
const EXECUTOR = { provider: 'workbuddy', model: 'hy4flash-free' }

async function createMetricsHarness(dir, { contractMode = 'on' } = {}) {
  const store = new OrchestratorStore({ storageDir: dir })
  const telemetry = new TelemetryStore({ storageDir: dir })
  const contracts = new ContractStore({ storageDir: dir })
  await store.load()
  await telemetry.load()

  store.updateGlobal({
    defaultEnabled: true,
    contractMode,
    executionMode: 'auto',
    planner: PLANNER,
    executor: EXECUTOR,
    finalReview: 'off',
  })

  const llm = {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai' ? [{ id: 'gpt-6.2-sol' }] : [{ id: 'hy4flash-free' }]),
  }
  const getSessionUsd = createSessionUsdReader({ telemetry, store })
  const controller = new OrchestratorController({ store, llm, contracts, getSessionUsd })

  const listeners = new Map()
  const aListeners = new Map()
  const agent = {
    id: 'sess-p0-metrics',
    status: 'idle',
    session: { id: 'sess-p0-metrics', header: { cwd: dir } },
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
      tools: { get: (name, scope) => name === 'bash' && scope === agent ? { name } : undefined },
      on: (ev, fn) => { const l = aListeners.get(ev) || []; l.push(fn); aListeners.set(ev, l); return () => {} },
      emitTurnStopping: async (p) => {
        let r
        for (const fn of aListeners.get('agent/turn-stopping') || []) r = await fn(p)
        return r
      },
    },
  }
  const agentsById = new Map([[agent.id, agent]])
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    llm,
    agents: {
      list: () => [...agentsById.values()],
      get: (id) => agentsById.get(id),
    },
    tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
    systemPrompt: { getSectionOrder: () => 10200, section: () => () => {} },
    get: () => undefined,
    inject: () => {},
    on: (ev, fn) => { const l = listeners.get(ev) || []; l.push(fn); listeners.set(ev, l); return () => {} },
    effect: (fn) => { fn() },
  }

  wireOrchestratorHost({ ctx, controller, store, telemetry, contracts, defineTool: (d) => d })
  for (const fn of listeners.get('agent/created') || []) fn({ agent })
  controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Polish a.js' }] }, 1)

  const emitHost = (ev, ...args) => {
    for (const fn of listeners.get(ev) || []) fn(...args)
  }
  const emitBash = (callId, command, exitCode, stdoutText = 'ok') => {
    emitHost('session/event', agent.session, { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } })
    emitHost('tools/result', { agent, callId }, {
      output: { kind: 'foreground', cwd: dir, exitCode, stdout: { text: stdoutText, truncated: false }, stderr: { text: '', truncated: false } },
      isError: exitCode !== 0,
    })
    emitHost('session/event', agent.session, { type: 'tool/result', data: { callId, isError: exitCode !== 0 } })
  }

  return { store, telemetry, contracts, controller, llm, agent, agentsById, emitHost, emitBash }
}

test('P0 metrics #1: pure zero-handoff self stays (0,0,0) consistently in both legacy and contract paths', async () => {
  const dir1 = await mkdtemp(join(tmpdir(), 'dsh-p0-self-leg-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'dsh-p0-self-con-'))
  let h1
  let h2
  try {
    // 1. Legacy mode: "self"
    await writeFile(join(dir1, 'a.js'), 'export const a = 1\n', 'utf8')
    h1 = await createMetricsHarness(dir1, { contractMode: 'off' })
    const legRes = await h1.controller.executeHandoff({
      mode: 'self',
      plan: 'Polish UI copy in a.js',
      targetFiles: ['a.js'],
    }, { agent: h1.agent })
    assert.equal(legRes.handedOff, true)
    assert.equal(legRes.mode, 'self')
    await h1.agent.ctx.emitTurnStopping({ agent: h1.agent })
    const s1 = h1.store.getSession(h1.agent.id)
    assert.equal(s1.totalHandoffs, 0)
    assert.equal(s1.completedTurns || 0, 0)
    assert.equal(s1.firstPassTurns || 0, 0)
    assert.equal(s1.reworkTurns || 0, 0)

    // 2. Contract owner: "self" with clean deliver_done -> also (0, 0, 0)
    await writeFile(join(dir2, 'a.js'), 'export const a = 1\n', 'utf8')
    h2 = await createMetricsHarness(dir2, { contractMode: 'on' })
    h2.emitHost('session/event', h2.agent.session, { type: 'tool/call', data: { callId: 'read-self-1', name: 'read_file', arguments: JSON.stringify({ path: 'a.js' }) } })
    h2.emitHost('session/event', h2.agent.session, { type: 'tool/result', data: { callId: 'read-self-1', isError: false } })
    const conRes = await h2.controller.executeContract({
      action: 'submit',
      summary: 'Polish UI copy in a.js',
      plan: '1. Polish a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Polish a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h2.agent })
    assert.equal(conRes.ok, true)
    assert.equal(conRes.owner, 'self')
    h2.emitBash('self-chk-1', 'node -e "process.exit(0)"', 0, 'ok')
    assert.equal(await h2.agent.ctx.emitTurnStopping({ agent: h2.agent }), false)
    const s2 = h2.store.getSession(h2.agent.id)
    assert.equal(s2.totalHandoffs, 0)
    assert.equal(s2.completedTurns || 0, 0)
    assert.equal(s2.firstPassTurns || 0, 0)
    assert.equal(s2.reworkTurns || 0, 0)
  } finally {
    await h1?.store?.flush?.()
    await h1?.telemetry?.flush?.()
    await h1?.contracts?.flush?.()
    await h2?.store?.flush?.()
    await h2?.telemetry?.flush?.()
    await h2?.contracts?.flush?.()
    await rm(dir1, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P0 metrics #2: contract pause excludes from denominator (0,0,0); local_fix->verified=(1,0,1); supplement_checks->verified=(1,1,0)', async () => {
  const dir1 = await mkdtemp(join(tmpdir(), 'dsh-p0-pause-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'dsh-p0-fix-'))
  const dir3 = await mkdtemp(join(tmpdir(), 'dsh-p0-supp-'))
  let h1
  let h2
  let h3
  try {
    // 1. Paused / partial contract -> (0, 0, 0)
    await writeFile(join(dir1, 'a.js'), 'export const a = 1\n', 'utf8')
    h1 = await createMetricsHarness(dir1, { contractMode: 'on' })
    h1.controller.onInboxClaimed(h1.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Implement feature in a.js' }] }, 1)
    const sub1 = await h1.controller.executeContract({
      action: 'submit',
      summary: 'Implement feature in a.js',
      plan: '1. Edit a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Implement feature in a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h1.agent })
    assert.equal(sub1.owner, 'inline')
    h1.emitHost('session/event', h1.agent.session, { type: 'tool/call', data: { callId: 'cur-denied', name: 'bash', arguments: JSON.stringify({ command: 'ls' }) } })
    h1.emitHost('tools/result', { agent: h1.agent, callId: 'cur-denied' }, { isError: true, output: { sandboxDenied: true, stderr: { text: 'permission denied' } } })
    h1.emitHost('session/event', h1.agent.session, { type: 'tool/result', data: { callId: 'cur-denied', isError: true, error: 'permission denied' } })
    assert.equal(await h1.agent.ctx.emitTurnStopping({ agent: h1.agent }), false)
    const s1 = h1.store.getSession(h1.agent.id)
    assert.equal(s1.completedTurns || 0, 0)
    assert.equal(s1.firstPassTurns || 0, 0)
    assert.equal(s1.reworkTurns || 0, 0)

    // 2. Real executor_local_fix before deliver_done -> (1, 0, 1)
    await writeFile(join(dir2, 'a.js'), 'export const a = 1\n', 'utf8')
    h2 = await createMetricsHarness(dir2, { contractMode: 'on' })
    h2.controller.onInboxClaimed(h2.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Implement feature in a.js' }] }, 1)
    const sub2 = await h2.controller.executeContract({
      action: 'submit',
      summary: 'Implement feature in a.js',
      plan: '1. Edit a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Implement feature in a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h2.agent })
    assert.equal(sub2.owner, 'inline')
    h2.emitBash('fail-1', 'node -e "process.exit(0)"', 1, 'fail')
    assert.equal(await h2.agent.ctx.emitTurnStopping({ agent: h2.agent }), true) // triggers executor_local_fix
    h2.emitBash('pass-2', 'node -e "process.exit(0)"', 0, 'pass')
    assert.equal(await h2.agent.ctx.emitTurnStopping({ agent: h2.agent }), false) // deliver_done
    const s2 = h2.store.getSession(h2.agent.id)
    assert.equal(s2.completedTurns, 1)
    assert.equal(s2.firstPassTurns || 0, 0)
    assert.equal(s2.reworkTurns, 1)

    // 3. Supplement-check-only (missing check without code rework) -> deliver_done = (1, 1, 0)
    await writeFile(join(dir3, 'a.js'), 'export const a = 1\n', 'utf8')
    h3 = await createMetricsHarness(dir3, { contractMode: 'on' })
    h3.controller.onInboxClaimed(h3.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Implement feature in a.js' }] }, 1)
    const sub3 = await h3.controller.executeContract({
      action: 'submit',
      summary: 'Implement feature in a.js',
      plan: '1. Edit a.js',
      writeTargets: ['a.js'],
      items: [{ id: 'it-1', quote: 'Implement feature in a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h3.agent })
    assert.equal(sub3.owner, 'inline')
    assert.equal(await h3.agent.ctx.emitTurnStopping({ agent: h3.agent }), true) // executor_supplement_checks
    h3.emitBash('pass-3', 'node -e "process.exit(0)"', 0, 'pass')
    assert.equal(await h3.agent.ctx.emitTurnStopping({ agent: h3.agent }), false) // deliver_done
    const s3 = h3.store.getSession(h3.agent.id)
    assert.equal(s3.completedTurns, 1)
    assert.equal(s3.firstPassTurns, 1)
    assert.equal(s3.reworkTurns || 0, 0)
  } finally {
    await h1?.store?.flush?.()
    await h1?.telemetry?.flush?.()
    await h1?.contracts?.flush?.()
    await h2?.store?.flush?.()
    await h2?.telemetry?.flush?.()
    await h2?.contracts?.flush?.()
    await h3?.store?.flush?.()
    await h3?.telemetry?.flush?.()
    await h3?.contracts?.flush?.()
    await rm(dir1, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dir3, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P0 usage & export: /orchestrator usage displays 0-step failed child attempts, reconciles totals, discloses unpriced, and preserves RPC/CSV keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p0-usage-'))
  let h
  try {
    await writeFile(join(dir, 'a.js'), 'export const a = 1\n', 'utf8')
    h = await createMetricsHarness(dir, { contractMode: 'off' })
    const sid = h.agent.id

    // Failed child subagent attempt (0 success steps, 1 attempt, priced at $0.1000)
    const childId = 'worker-fail-attempt-1'
    const childAgent = {
      id: childId,
      session: { id: childId, header: { cwd: dir, origin: 'subagent', parentSession: sid } },
      model: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      ctx: { on: () => () => {} },
    }
    h.agentsById.set(childId, childAgent)
    h.emitHost('agent/created', { agent: childAgent })
    h.emitHost('session/event', childAgent.session, {
      type: 'assistant/attempt',
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'usage', usage: { inputTokens: 12500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }],
      },
    })

    // Unpriced failed attempt (no route, positive usage)
    h.emitHost('session/event', { id: 'worker-fail-unknown', header: { cwd: dir, origin: 'subagent', parentSession: sid } }, {
      type: 'assistant/attempt',
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'usage', usage: { inputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }],
      },
    })

    const usageCmd = await handleOrchestratorCommand({
      agent: h.agent,
      rawInput: 'usage',
      controller: h.controller,
      store: h.store,
      llm: h.llm,
      telemetry: h.telemetry,
    })
    assert.equal(usageCmd.kind, 'success')
    assert.match(usageCmd.text, /0 step\(s\) \(includes 2 child worker\(s\)\), \+2 failed\/retry attempt\(s\).*\$0\.1000/)
    assert.match(usageCmd.text, /\[Single\] 0 step\(s\) \(\+2 attempt\(s\)\).*\$0\.1000/)
    assert.match(usageCmd.text, /openai-codex\/gpt-6\.3-astra: 0s\+1a .* \$0\.1000/)
    assert.match(usageCmd.text, /unknown: 0s\+1a .* \$0\.0000/)
    assert.match(usageCmd.text, /Unpriced models.*unknown/i)

    // Verify RPC & CSV export keep legacy keys and align completedTurns
    h.telemetry.recordSessionEvent(h.agent.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: PLANNER }, usage: { inputTokens: 10000, outputTokens: 1000 } },
    }, 'planner', PLANNER)
    h.store.ensureSession(sid).completedTurns = 2
    h.store.ensureSession(sid).firstPassTurns = 1

    const remote = createOrchestratorRemote({
      store: h.store,
      telemetry: h.telemetry,
      controller: h.controller,
      llm: h.llm,
      getAgents: () => [h.agent],
      getAgent: (id) => (id === sid ? h.agent : undefined),
    })
    const st = await remote.getState()
    assert.equal(st.impact.completedTurns, 2)
    assert.equal(st.impact.costPerPassedTurn, st.impact.costPerCompletedTurn)

    const csv = exportTelemetryReport({ format: 'csv', scope: 'all', impact: st.impact, sessions: st.sessions })
    assert.equal(csv.ok, true)
    assert.match(csv.content, /completedTurns,firstPassRate,actualUsd,plannerOnlyUsd,switchTaxUsd,orchestrationTaxUsd,savedUsd,costPerPassedTurn/)
  } finally {
    await h?.store?.flush?.()
    await h?.telemetry?.flush?.()
    await h?.contracts?.flush?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P0 metrics #3: same-turn same-task resubmit across owner switch preserves hadContractLocalFixInTurn and resets at turn boundary', async () => {
  const cases = [
    { name: 'self->inline', firstOwner: 'self', secondOwner: 'inline', expected: [1, 0, 1], verifyNextTurnReset: true },
    { name: 'inline->self', firstOwner: 'inline', secondOwner: 'self', expected: [1, 0, 1], verifyNextTurnReset: false },
    { name: 'self->self', firstOwner: 'self', secondOwner: 'self', expected: [0, 0, 0], verifyNextTurnReset: false },
    { name: 'inline->inline', firstOwner: 'inline', secondOwner: 'inline', expected: [1, 0, 1], verifyNextTurnReset: false },
  ]

  for (const tc of cases) {
    const dir = await mkdtemp(join(tmpdir(), `dsh-p0-owner-${tc.name.replace(/[^a-z]/g, '')}-`))
    let h
    try {
      const dataPath = join(dir, 'data.js')
      await writeFile(dataPath, 'export const v = 0\n', 'utf8')
      h = await createMetricsHarness(dir, { contractMode: 'on' })
      h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update data.js' }] }, 1)

      let editSeq = 0
      const editDataFile = async (content) => {
        editSeq += 1
        const callId = `edit-${editSeq}`
        await writeFile(dataPath, content, 'utf8')
        h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { callId, name: 'edit', arguments: JSON.stringify({ filePath: dataPath }) } })
        h.emitHost('tools/result', { agent: h.agent, callId }, { output: { cwd: dir }, isError: false })
        h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId, isError: false } })
      }

      // Ground data.js so owner === 'self' is eligible whenever replanIf is empty.
      h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { callId: 'read-data-1', name: 'read_file', arguments: JSON.stringify({ path: 'data.js' }) } })
      h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId: 'read-data-1', isError: false } })

      const buildPayload = (ownerMode) => ({
        action: 'submit',
        summary: 'Update data.js',
        plan: '1. Update data.js and pass check',
        writeTargets: ['data.js'],
        ...(ownerMode === 'inline' ? { replanIf: ['If check fails after adjudication, adjust plan'] } : {}),
        items: [{ id: 'it-1', quote: 'Update data.js', expect: 'passes', checks: ['chk-1'] }],
        checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
      })

      const sub1 = await h.controller.executeContract(buildPayload(tc.firstOwner), { agent: h.agent })
      assert.equal(sub1.ok, true, tc.name)
      assert.equal(sub1.owner, tc.firstOwner, tc.name)

      // 1st attempt fails -> executor_local_fix
      await editDataFile('export const v = 1\n')
      h.emitBash('chk-fail-1', 'node -e "process.exit(0)"', 1, 'fail 1')
      assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), true, tc.name)

      // 2nd attempt fails -> planner_adjudicate
      await editDataFile('export const v = 2\n')
      h.emitBash('chk-fail-2', 'node -e "process.exit(0)"', 1, 'fail 2')
      assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), true, tc.name)

      // Planner re-reads modified data.js during adjudication before re-submitting as self
      if (tc.secondOwner === 'self') {
        h.emitHost('session/event', h.agent.session, { type: 'tool/call', data: { callId: 'read-data-2', name: 'read_file', arguments: JSON.stringify({ path: 'data.js' }) } })
        h.emitHost('session/event', h.agent.session, { type: 'tool/result', data: { callId: 'read-data-2', isError: false } })
      }

      // Same-turn same-task resubmit, potentially switching owner
      const sub2 = await h.controller.executeContract(buildPayload(tc.secondOwner), { agent: h.agent })
      assert.equal(sub2.ok, true, tc.name)
      assert.equal(sub2.owner, tc.secondOwner, tc.name)

      // Passing check -> deliver_done
      await editDataFile('export const v = 3\n')
      h.emitBash('chk-pass-3', 'node -e "process.exit(0)"', 0, 'pass 3')
      assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), false, tc.name)

      const s = h.store.getSession(h.agent.id)
      assert.deepEqual(
        [s.completedTurns || 0, s.firstPassTurns || 0, s.reworkTurns || 0],
        tc.expected,
        `${tc.name} turn outcome mismatch`,
      )

      if (tc.verifyNextTurnReset) {
        h.controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Clean follow-up: Update data.js' }] }, 2)
        const subNext = await h.controller.executeContract(buildPayload('inline'), { agent: h.agent })
        assert.equal(subNext.ok, true)
        assert.equal(subNext.owner, 'inline')
        await editDataFile('export const v = 4\n')
        h.emitBash('chk-pass-4', 'node -e "process.exit(0)"', 0, 'pass 4')
        assert.equal(await h.agent.ctx.emitTurnStopping({ agent: h.agent }), false)
        const sAfter = h.store.getSession(h.agent.id)
        assert.deepEqual(
          [sAfter.completedTurns || 0, sAfter.firstPassTurns || 0, sAfter.reworkTurns || 0],
          [2, 1, 1],
          'true turn boundary must reset hadContractLocalFixInTurn',
        )
      }
    } finally {
      await h?.store?.flush?.()
      await h?.telemetry?.flush?.()
      await h?.contracts?.flush?.()
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
})

test('Contract UX: idempotent same-command bind succeeds without resetting evidence, rebind to different command fails closed, submit guidance & review role error are clear', async () => {
  const dir1 = await mkdtemp(join(tmpdir(), 'dsh-ux-bound-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'dsh-ux-unbound-'))
  let h1
  let h2
  try {
    // 1. Pre-bound check: submit guidance warns not to call bind/review; same-command bind is idempotent & preserves evidence; different-command rebind & executor review fail closed.
    await writeFile(join(dir1, 'a.js'), 'export const a = 1\n', 'utf8')
    h1 = await createMetricsHarness(dir1, { contractMode: 'on' })
    h1.controller.onInboxClaimed(h1.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update a.js and verify' }] }, 1)

    const subBound = await h1.controller.executeContract({
      action: 'submit',
      summary: 'Update a.js',
      plan: '1. Edit a.js and run verify',
      writeTargets: ['a.js'],
      replanIf: ['If verify fails'],
      items: [{ id: 'it-1', quote: 'Update a.js', expect: 'passes', checks: ['chk-1'] }],
      checks: [{ id: 'chk-1', when: 'after', command: 'node -e "process.exit(0)"', timeoutSec: 10 }],
    }, { agent: h1.agent })
    assert.equal(subBound.ok, true)
    assert.match(subBound.summary, /All checks already bound.*do NOT call bind or review/)

    // Run passing check first
    h1.emitBash('chk-pass-1', 'node -e "process.exit(0)"', 0, 'ok')

    // Executor redundantly calls bind with same command (using checkId inside bindings[]) -> idempotent ok, evidence preserved!
    const idemBind = await h1.controller.executeContract({
      action: 'bind',
      taskId: subBound.taskId,
      contractRev: subBound.contractRev,
      bindings: [{ checkId: 'chk-1', command: 'node -e "process.exit(0)"' }],
    }, { agent: h1.agent })
    assert.equal(idemBind.ok, true)
    assert.match(idemBind.summary, /already bound.*no bind needed/)

    // Trying to rebind to a different command must still fail closed
    const rebindDiff = await h1.controller.executeContract({
      action: 'bind',
      taskId: subBound.taskId,
      contractRev: subBound.contractRev,
      bindings: [{ id: 'chk-1', command: 'echo tampered' }],
    }, { agent: h1.agent })
    assert.equal(rebindDiff.ok, false)
    assert.match(rebindDiff.error, /cannot rebind mid-task/)

    // Malformed bind with empty bindings on all-bound contract returns clear guidance
    const emptyBind = await h1.controller.executeContract({
      action: 'bind',
      taskId: subBound.taskId,
      contractRev: subBound.contractRev,
    }, { agent: h1.agent })
    assert.equal(emptyBind.ok, false)
    assert.match(emptyBind.error, /All checks are already bound/)

    // Executor calling review must fail closed with clear Executor guidance
    const execRev = await h1.controller.executeContract({
      action: 'review',
      taskId: subBound.taskId,
      contractRev: subBound.contractRev,
      workRev: subBound.workRev,
      verdict: 'approved',
    }, { agent: h1.agent })
    assert.equal(execRev.ok, false)
    assert.match(execRev.error, /do NOT call review/)

    // Evidence from before idempotent bind was NOT wiped -> turn completes cleanly!
    assert.equal(await h1.agent.ctx.emitTurnStopping({ agent: h1.agent }), false)

    // 2. Unbound check: submit guidance includes bind example; top-level { id, command } shorthand works cleanly.
    await writeFile(join(dir2, 'b.js'), 'export const b = 1\n', 'utf8')
    h2 = await createMetricsHarness(dir2, { contractMode: 'on' })
    h2.controller.onInboxClaimed(h2.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update b.js and verify' }] }, 1)

    const subUnbound = await h2.controller.executeContract({
      action: 'submit',
      summary: 'Update b.js',
      plan: '1. Bind and verify b.js',
      writeTargets: ['b.js'],
      replanIf: ['If verify fails'],
      items: [{ id: 'it-1', quote: 'Update b.js', expect: 'passes', checks: ['chk-u'] }],
      checks: [{ id: 'chk-u', when: 'after', assertions: ['exits 0'] }],
    }, { agent: h2.agent })
    assert.equal(subUnbound.ok, true)
    assert.match(subUnbound.summary, /Unbound check\(s\) \(chk-u\):/)
    assert.match(subUnbound.summary, /Do NOT call review/)

    const badBind = await h2.controller.executeContract({
      action: 'bind',
      taskId: subUnbound.taskId,
      contractRev: subUnbound.contractRev,
    }, { agent: h2.agent })
    assert.equal(badBind.ok, false)
    assert.match(badBind.error, /Unbound check\(s\): chk-u/)

    const shortBind = await h2.controller.executeContract({
      action: 'bind',
      taskId: subUnbound.taskId,
      contractRev: subUnbound.contractRev,
      id: 'chk-u',
      command: 'node -e "process.exit(0)"',
    }, { agent: h2.agent })
    assert.equal(shortBind.ok, true)
    assert.match(shortBind.summary, /Bound check\(s\): chk-u/)

    // 3. Protocol section & tool schema clearly state items[].checks vs judgment: true rule.
    const contractPrompt = buildContractProtocolSection({
      effective: {
        enabled: true,
        enforceReadOnlyInPlan: true,
        planner: { provider: 'p', model: 'm1' },
        executor: { provider: 'p', model: 'm2' },
      },
    })
    assert.match(contractPrompt, /EVERY item MUST set either non-empty `checks: \[id\]` or `judgment: true`/)
    assert.ok(contractPrompt.length < 1600, `contractPrompt length=${contractPrompt.length}`)

    const { contractToolDef } = buildToolDefinitions({ controller: h2.controller })
    assert.match(contractToolDef.parameters.items.description, /checks: \[checkId\]/i)
    assert.match(contractToolDef.parameters.items.description, /judgment: true/i)
  } finally {
    await h1?.store?.flush?.()
    await h1?.telemetry?.flush?.()
    await h1?.contracts?.flush?.()
    await h2?.store?.flush?.()
    await h2?.telemetry?.flush?.()
    await h2?.contracts?.flush?.()
    await rm(dir1, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    await rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
