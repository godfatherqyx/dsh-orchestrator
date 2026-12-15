import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveExecutionMode } from '../src/policy.js'
import { matchVerifyCommand } from '../src/protocol.js'
import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'

function createMockLlm() {
  return {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-6.2-sol' }, { id: 'gpt-5' }]
      : [{ id: 'hy4flash-free' }]),
  }
}

function createMockAgent(id, workspaceRoot = '/workspace/app') {
  const agent = {
    id,
    status: 'idle',
    session: { id, header: { cwd: workspaceRoot } },
    model: { provider: 'openai', model: 'gpt-6.2-sol', select(sel) { this.provider = sel.provider; this.model = sel.model } },
    steered: [],
    steer(msg) { this.steered.push(msg) },
    followup() {},
  }
  return agent
}

test('P0-1 Fixture A: explicit Planner mode priority persists even when file/plan thresholds are zeroed', () => {
  const baseline = resolveExecutionMode({
    policyMode: 'auto',
    requestedMode: 'isolated',
    targetFilesCount: 6,
    planLength: 3000,
    lastBilledInput: 0,
  })
  const zeroThresholds = resolveExecutionMode({
    policyMode: 'auto',
    requestedMode: 'isolated',
    targetFilesCount: 0,
    planLength: 0,
    lastBilledInput: 0,
  })
  assert.deepEqual(baseline, { mode: 'isolated', reason: 'planner_isolated' })
  assert.deepEqual(zeroThresholds, { mode: 'isolated', reason: 'planner_isolated' })
})

test('P0-1 Fixture B: legacy piped verify (| tail -5) stays unconfirmed and skips smart final review', async () => {
  assert.deepEqual(
    matchVerifyCommand('pytest -q tests 2>&1 | tail -5', 'pytest -q tests'),
    { matched: true, matchedSubs: ['pytest -q tests'], pipedDisplay: true },
  )

  const dir = await mkdtemp(join(tmpdir(), 'dsh-p01-pipe-'))
  let store
  try {
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const agent = createMockAgent('sess-p01-pipe')
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    await controller.executeHandoff({
      mode: 'inline',
      summary: 'Run tests',
      plan: '- Edit a.py',
      targetFiles: ['src/a.py'],
      verifyCommand: 'pytest -q tests',
    }, { agent, callId: 'h1', signal: new AbortController().signal })

    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ filePath: '/workspace/app/src/a.py' }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'pytest -q tests 2>&1 | tail -5' }) } })
    controller.onToolPostExecute({ agent, callId: 'b1' }, { output: { exitCode: 0, timedOut: false, aborted: false, signal: null }, isError: false })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b1', isError: false } })

    assert.equal(controller._runtimeFor('sess-p01-pipe').verifyEvidence.status, 'unconfirmed')
    assert.equal(Boolean(controller.onTurnStopping({ agent })), false)
    assert.equal(agent.steered.length, 0)
    assert.equal(store.getSession('sess-p01-pipe').firstPassTurns, 1)
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P0-1 Fixture C: equal-length silent file edit changes SHA-256 while preserving byte length', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p01-tamper-'))
  try {
    const file = join(dir, 'index.js')
    const original = 'export const ok = true ;\n'
    const tampered = 'export const ok = false;\n'
    assert.equal(Buffer.byteLength(original), Buffer.byteLength(tampered))

    await writeFile(file, original, 'utf8')
    const h1 = createHash('sha256').update(await readFile(file)).digest('hex')
    await writeFile(file, tampered, 'utf8')
    const h2 = createHash('sha256').update(await readFile(file)).digest('hex')
    assert.notEqual(h1, h2)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P0-1 Fixture D & E: mandatory review triggers even when verify passes, and background/duplicate outcomes do not pass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-p01-rev-'))
  let store
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const a = 1\n', 'utf8')
    store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const agent = createMockAgent('sess-p01-rev', dir)
    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' } }, 1)

    await controller.executeHandoff({
      mode: 'inline',
      summary: 'Check required review',
      plan: '- Edit src/a.js',
      targetFiles: ['src/a.js'],
      verifyCommand: 'npm test',
      review: 'required',
    }, { agent, callId: 'h1', signal: new AbortController().signal })

    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ filePath: join(dir, 'src/a.js') }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    // Duplicate/background outcome without clean exitCode=0 must remain unconfirmed
    controller.onToolPostExecute({ agent, callId: 'b1' }, { output: { background: true }, isError: false })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b1', isError: false } })
    assert.equal(controller._runtimeFor('sess-p01-rev').verifyEvidence.status, 'unconfirmed')

    // Now run clean verify; review: 'required' must still force final review
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'b2', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    controller.onToolPostExecute({ agent, callId: 'b2' }, { output: { exitCode: 0, timedOut: false, aborted: false, signal: null }, isError: false })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b2', isError: false } })
    assert.equal(controller._runtimeFor('sess-p01-rev').verifyEvidence.status, 'passed')

    controller.onTurnStopping({ agent })
    assert.equal(agent.steered.length, 1)
    assert.equal(store.getSession('sess-p01-rev').phase, 'planning')
  } finally {
    if (store) await store.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
