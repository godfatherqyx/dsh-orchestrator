import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { TelemetryStore } from '../src/telemetry.js'

const tick = () => new Promise((r) => setTimeout(r, 15))

function createMockLlm() {
  return {
    listProviders: () => ['qwen-token-plan-cn', 'workbuddy'],
    listModels: async () => [],
  }
}

function createMockAgent(id) {
  return {
    id,
    model: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
    session: { id, header: { cwd: '/tmp/dsh04-test' } },
    messages: [],
    ctx: { on: () => () => {} },
    signal: new AbortController().signal,
    setModel(sel) {
      this.model = sel
      return true
    },
    cancel() {},
  }
}

test('DSH 0.4: worker pacing, wrap-up, and hard-stop fallback pass 4th arg { signal } and track pending/accepted/failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-worker-sig-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      planner: { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })

    const calls = []
    let failNext = false
    const subagents = {
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async () => ({ childId: 'w-dsh04-1', name: 'w-dsh04-1', result: new Promise(() => {}) }),
      sendMessage: async (_parent, wid, content, options) => {
        assert.ok(options && options.signal && typeof options.signal.throwIfAborted === 'function', 'sendMessage must receive { signal }')
        options.signal.throwIfAborted()
        calls.push({ wid, text: content?.[0]?.text || '', aborted: options.signal.aborted })
        if (failNext) throw new Error('inbox rejected')
        return `msg-${calls.length}`
      },
    }

    const controller = new OrchestratorController({
      store,
      llm: createMockLlm(),
      getSubagents: () => subagents,
      workerNudgeSteps: 2,
      workerWrapSteps: 4,
      workerMaxSteps: 6,
    })

    const parent = createMockAgent('sess-dsh04')
    controller.onAgentCreated(parent)
    controller.onInboxClaimed(parent, { source: { kind: 'user' } }, 1)

    const child = { id: 'w-dsh04-1', header: { origin: 'subagent', parentSession: 'sess-dsh04' } }
    controller.workers.register('sess-dsh04', {
      workerId: 'w-dsh04-1',
      name: 'w-dsh04-1',
      summary: 'test 4-arg sendMessage',
      executor: 'workbuddy:hy4flash-free',
      workspaceRoot: '/tmp/dsh04-test',
      targetFiles: ['a.js'],
      parentTurnSeq: 1,
    })

    // Step 2 triggers pacing nudge (accepted)
    for (let s = 1; s <= 2; s++) {
      controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: s } }, 'sess-dsh04')
    }
    const w = controller.workers.getWorker('w-dsh04-1')
    assert.equal(w.lastNoticeStatus, 'pending')
    assert.equal(w.pacingNudgesSent, 0)
    await tick()
    assert.equal(calls.length, 1)
    assert.match(calls[0].text, /worker pacing/)
    assert.equal(w.lastNoticeStatus, 'accepted')
    assert.equal(w.lastNoticeMessageId, 'msg-1')
    assert.equal(w.pacingNudgesSent, 1)

    // Step 4 triggers wrap-up nudge (failed -> recorded, no blind resend)
    failNext = true
    for (let s = 3; s <= 4; s++) {
      controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: s } }, 'sess-dsh04')
    }
    await tick()
    assert.equal(calls.length, 2)
    assert.match(calls[1].text, /worker wrap-up/)
    assert.equal(w.lastNoticeStatus, 'failed')
    assert.equal(w.wrapNudgeFailed, true)
    assert.equal(w.pacingNudgesSent, 1)
    assert.match(w.lastNoticeError, /inbox rejected/)

    // Step 5 must NOT blindly resend failed wrap-up nudge
    controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: 5 } }, 'sess-dsh04')
    await tick()
    assert.equal(calls.length, 2)

    // Step 6 triggers hard-stop fallback (no interrupt service) with 4th arg { signal }
    failNext = false
    controller.onChildSessionEvent(child, { type: 'assistant/message', data: { step: 6 } }, 'sess-dsh04')
    await tick()
    assert.equal(calls.length, 3)
    assert.match(calls[2].text, /hard stop/)
    assert.equal(w.hardStopNoticeSent, true)

    const hist = store.getSession('sess-dsh04')?.history || []
    assert.ok(hist.some((h) => h.type === 'worker_notice_failed'), 'failure must be recorded in history')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH 0.4: telemetry extracts finish chunk requestId/traceId and flags conflicts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-tel-'))
  try {
    const tel = new TelemetryStore({ storageDir: dir })
    await tel.load()

    // 1. Failed assistant/attempt with usage chunk + finish.reason.failure.{requestId,traceId}
    const failEntry = tel.recordSessionEvent({ id: 'sess-tel' }, {
      type: 'assistant/attempt',
      seq: 1,
      data: {
        turn: 1,
        step: 1,
        stream: [
          { time: 90, chunk: { type: 'usage', usage: { inputTokens: 20, outputTokens: 10 } } },
          { time: 100, chunk: { type: 'finish', reason: { type: 'error', failure: { requestId: 'req-fail-1', traceId: 'tr-fail-1' } } } },
        ],
      },
    })
    assert.equal(failEntry.providerRequestId, 'req-fail-1')
    assert.equal(failEntry.providerTraceId, 'tr-fail-1')
    assert.equal(failEntry.providerRequestIdConflict, undefined)

    // 2. Successful assistant/message with finish.{requestId,traceId}
    const okEntry = tel.recordSessionEvent({ id: 'sess-tel' }, {
      type: 'assistant/message',
      seq: 2,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 21, outputTokens: 10 },
        stream: [
          { time: 200, chunk: { type: 'finish', reason: { type: 'stop' }, requestId: 'req-ok-2', traceId: 'tr-ok-2' } },
        ],
      },
    })
    assert.equal(okEntry.providerRequestId, 'req-ok-2')
    assert.equal(okEntry.providerTraceId, 'tr-ok-2')
    assert.equal(okEntry.providerRequestIdConflict, undefined)

    // 3. Conflicting direct vs stream finish IDs must be flagged, not silently overwritten
    const conflictEntry = tel.recordSessionEvent({ id: 'sess-tel' }, {
      type: 'assistant/message',
      seq: 3,
      data: {
        turn: 1,
        step: 2,
        failure: { requestId: 'req-direct' },
        usage: { inputTokens: 10, outputTokens: 5 },
        stream: [
          { time: 300, chunk: { type: 'finish', requestId: 'req-stream' } },
        ],
      },
    })
    assert.equal(conflictEntry.providerRequestId, undefined)
    assert.equal(conflictEntry.providerRequestIdConflict, true)
    await tel._writeQueue
    await tel.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH 0.4: subagent/start pairs parentSessionId+id+runId, handles start-before-register, blocks stale end, and tracks unmanaged runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-subrun-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const controller = new OrchestratorController({ store, llm: createMockLlm() })

    // 1. start arrives BEFORE register()
    controller.onSubagentStart({
      runId: 'run-2',
      provider: 'spawn',
      parentSessionId: 'sess-p1',
      id: 'child-1',
      local: true,
    })
    const w = controller.workers.register('sess-p1', {
      workerId: 'child-1',
      name: 'child-1',
      summary: 'paired worker',
      workspaceRoot: '/tmp',
      parentTurnSeq: 1,
    })
    assert.equal(w.boundRunId, 'run-2')
    assert.equal(w.hostProvider, 'spawn')
    assert.equal(w.residencyActive, true)

    // 2. stale end with wrong runId MUST be ignored
    controller.onSubagentEnd({
      runId: 'run-1',
      parentSessionId: 'sess-p1',
      id: 'child-1',
      stopReason: 'aborted',
    })
    assert.equal(w.settled, false)

    // 3. end with mismatched parentSessionId MUST be ignored
    controller.onSubagentEnd({
      runId: 'run-2',
      parentSessionId: 'sess-other',
      id: 'child-1',
      stopReason: 'aborted',
    })
    assert.equal(w.settled, false)

    // 4. matching parentSessionId + id + runId settles cleanly
    controller.onSubagentEnd({
      runId: 'run-2',
      parentSessionId: 'sess-p1',
      id: 'child-1',
      stopReason: 'completed',
    })
    assert.equal(w.settled, true)
    assert.equal(w.status, 'completed')

    // 5. unmanaged child run tracked purely by host events
    controller.onSubagentStart({
      runId: 'unmanaged-1',
      provider: 'external',
      parentSessionId: 'sess-p2',
      id: 'ext-child-1',
      local: false,
    })
    assert.equal(controller._hasUnmanagedRunningSubagent('sess-p2', {}), true)
    controller.onSubagentEnd({
      runId: 'unmanaged-1',
      parentSessionId: 'sess-p2',
      id: 'ext-child-1',
      stopReason: 'completed',
    })
    assert.equal(controller._hasUnmanagedRunningSubagent('sess-p2', {}), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH 0.4: inspectDescendantsAsync separates child and diagnostic rows conservatively', async () => {
  const { inspectDescendantsAsync } = await import('../src/worker-lifecycle.js')
  const res = await inspectDescendantsAsync({
    listDescendants: async () => [
      { kind: 'child', parentId: 'root', id: 'c1', depth: 1, activity: 'inactive' },
      { kind: 'child', parentId: 'root', id: 'c2', depth: 1, activity: 'active' },
      { kind: 'diagnostic', message: 'unreadable child projection' },
    ],
  }, 'root')
  assert.equal(res.available, true)
  assert.equal(res.children.length, 2)
  assert.equal(res.diagnostics.length, 1)
  assert.equal(res.hasActive, true)
  assert.equal(res.hasUnconfirmed, true)

  const threw = await inspectDescendantsAsync({
    listDescendants: async () => { throw new Error('query unavailable') },
  }, 'root')
  assert.equal(threw.hasUnconfirmed, true)
  assert.equal(threw.diagnostics.length, 1)
})

test('DSH 0.4: request-finish and assistant-stream end.outcome correlate in both orders and ignore abandoned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-reqfin-'))
  try {
    const tel = new TelemetryStore({ storageDir: dir })
    await tel.load()

    // Order A: assistant/attempt persisted first, end.outcome arrives, then request-finish backfills route
    tel.recordSessionEvent({ id: 'sess-rf' }, {
      type: 'assistant/attempt',
      seq: 10,
      data: {
        turn: 1,
        step: 1,
        stream: [{ time: 1, chunk: { type: 'usage', usage: { inputTokens: 30, outputTokens: 5 } } }],
      },
    })
    tel.recordAttemptStreamEnd({
      sessionId: 'sess-rf',
      attemptId: 'sess-rf:1',
      outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 10 },
    })
    tel.recordAttemptFinish({
      sessionId: 'sess-rf',
      attemptId: 'sess-rf:1',
      config: { provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' },
      reason: { failure: { requestId: 'rf-req-1', traceId: 'rf-tr-1' } },
    })
    const s10 = tel.data.sessions['sess-rf'].steps.find((s) => s.seq === 10)
    assert.equal(s10.provider, 'openai')
    assert.equal(s10.model, 'gpt-x')
    assert.equal(s10.reasoningEffort, 'high')
    assert.equal(s10.providerRequestId, 'rf-req-1')
    assert.equal(s10.providerTraceId, 'rf-tr-1')
    assert.equal(tel.data.sessions['sess-rf'].steps.length, 1)

    // Order B: request-finish arrives before end.outcome
    tel.recordSessionEvent({ id: 'sess-rf' }, {
      type: 'assistant/message',
      seq: 11,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 31, outputTokens: 6 },
      },
    })
    tel.recordAttemptFinish({
      sessionId: 'sess-rf',
      attemptId: 'sess-rf:2',
      config: { provider: 'anthropic', model: 'claude-x', reasoningEffort: 'medium' },
      reason: { requestId: 'rf-req-2' },
    })
    tel.recordAttemptStreamEnd({
      sessionId: 'sess-rf',
      attemptId: 'sess-rf:2',
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 11 },
    })
    const s11 = tel.data.sessions['sess-rf'].steps.find((s) => s.seq === 11)
    assert.equal(s11.provider, 'anthropic')
    assert.equal(s11.model, 'claude-x')
    assert.equal(s11.providerRequestId, 'rf-req-2')
    assert.equal(tel.data.sessions['sess-rf'].steps.length, 2)

    // Abandoned attempt clears metadata and must not add steps
    tel.recordAttemptStreamEnd({
      sessionId: 'sess-rf',
      attemptId: 'sess-rf:3',
      outcome: { kind: 'abandoned' },
    })
    assert.equal(tel.recordAttemptFinish({
      sessionId: 'sess-rf',
      attemptId: 'sess-rf:3',
      config: { provider: 'openai', model: 'gpt-x' },
    }), null)
    assert.equal(tel.data.sessions['sess-rf'].steps.length, 2)
    await tel._writeQueue
    await tel.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH 0.4: checkPlanDrift detects remote host and cwd change via workingDirectory service', async () => {
  const { checkPlanDrift } = await import('../src/check-plan.js')
  const { realpathSync } = await import('node:fs')
  const dirA = await mkdtemp(join(tmpdir(), 'dsh04-cwd-a-'))
  const dirB = await mkdtemp(join(tmpdir(), 'dsh04-cwd-b-'))
  try {
    const canonA = realpathSync(dirA)
    const plan = { cwd: canonA, sessionId: 's1' }
    const agent = { id: 's1', session: { id: 's1', header: { cwd: canonA } } }

    assert.equal(checkPlanDrift(plan, agent, canonA, undefined, {
      host: () => 'ssh://remote-box',
      get: () => canonA,
    }), 'remote_host')

    assert.equal(checkPlanDrift(plan, agent, canonA, undefined, {
      host: () => undefined,
      get: () => dirB,
    }), 'cwd_changed')
  } finally {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  }
})

test('DSH 0.4: WAL enrich replay avoids snapshot/WAL coexistence conflict and restores metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-wal-enrich-'))
  try {
    const tel1 = new TelemetryStore({ storageDir: dir })
    await tel1.load()
    tel1.recordSessionEvent({ id: 'sess-enr' }, {
      type: 'assistant/message',
      seq: 20,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 22, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 },
      },
    }, 'single', { provider: 'pilot-offline', model: 'work' })
    tel1.recordAttemptStreamEnd({
      sessionId: 'sess-enr',
      attemptId: 'sess-enr:1',
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 20 },
    })
    tel1.recordAttemptFinish({
      sessionId: 'sess-enr',
      attemptId: 'sess-enr:1',
      config: { provider: 'pilot-offline', model: 'work', reasoningEffort: 'medium' },
      reason: { requestId: 'req-enr-20' },
    })
    await tel1._writeQueue
    const { readFile, writeFile, unlink } = await import('node:fs/promises')
    const walBackup = await readFile(tel1.walPath, 'utf8')
    await tel1.flush()

    // Cold read with BOTH WAL and enriched snapshot must have 0 conflicts
    await writeFile(tel1.walPath, walBackup, 'utf8')
    const tel2 = new TelemetryStore({ storageDir: dir })
    await tel2.load()
    assert.equal(tel2.walConflicts.length, 0)
    const rec = tel2.data.sessions['sess-enr']
    assert.equal(rec.cumulativeIncomplete, undefined)
    assert.equal(rec.steps[0].reasoningEffort, 'medium')
    assert.equal(rec.steps[0].providerRequestId, 'req-enr-20')

    // Cold read with WAL ONLY (delete snapshot) must still restore reasoningEffort + requestId
    await unlink(tel1.filePath)
    const tel3 = new TelemetryStore({ storageDir: dir })
    await tel3.load()
    assert.equal(tel3.walConflicts.length, 0)
    const s3 = tel3.data.sessions['sess-enr'].steps[0]
    assert.equal(s3.reasoningEffort, 'medium')
    assert.equal(s3.providerRequestId, 'req-enr-20')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH 0.4: resume keeps early-arrived run-2, rejects stale run-1 end, and keeps unconfirmed locked on unpaired end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-resume-run-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const controller = new OrchestratorController({ store, llm: createMockLlm() })
    const w = controller.workers.register('sess-rp', {
      workerId: 'w-r1',
      name: 'w-r1',
      summary: 'wave 1',
      workspaceRoot: '/tmp',
      runId: 'run-1',
    })
    // Wave 1 settles
    controller.onSubagentEnd({ parentSessionId: 'sess-rp', id: 'w-r1', runId: 'run-1', stopReason: 'completed' })
    assert.equal(w.settled, true)

    // Wave 2 subagent/start arrives BEFORE markResumed receipt
    controller.onSubagentStart({ parentSessionId: 'sess-rp', id: 'w-r1', runId: 'run-2', provider: 'spawn', local: true })
    controller.workers.markResumed('w-r1', { summary: 'wave 2' })
    assert.equal(w.boundRunId, 'run-2')

    // Late run-1 end MUST NOT settle wave 2
    controller.onSubagentEnd({ parentSessionId: 'sess-rp', id: 'w-r1', runId: 'run-1', stopReason: 'error' })
    assert.equal(w.settled, false)
    assert.equal(w.status, 'running')

    // Unconfirmed worker with no boundRunId MUST NOT settle on an unpaired end
    const wu = controller.workers.register('sess-rp', {
      workerId: 'w-unc',
      name: 'w-unc',
      summary: 'unconfirmed after restart',
      workspaceRoot: '/tmp',
    })
    controller.workers.markUnconfirmed('w-unc', {})
    controller.onSubagentEnd({ parentSessionId: 'sess-rp', id: 'w-unc', runId: 'old-unpaired-run', stopReason: 'completed' })
    assert.equal(wu.settled, false)
    assert.equal(wu.status, 'unconfirmed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Beta.1 B2: WAL enrich conflicting values fail closed in BOTH orders, duplicates stay idempotent', async () => {
  const { writeFile } = await import('node:fs/promises')
  const baseLine = JSON.stringify({
    sid: 'sess-ord',
    entry: {
      ts: 1000,
      turn: 1,
      step: 1,
      seq: 14,
      provider: 'pilot-offline',
      model: 'work',
      role: 'single',
      uncachedInput: 22,
      cacheRead: 4,
      cacheWrite: 2,
      billedInput: 28,
      output: 3,
      reasoningTokens: 0,
      total: 31,
      cacheHitRate: 4 / 28,
      durationMs: 0,
    },
  })
  const eMed = JSON.stringify({ type: 'enrich', sid: 'sess-ord', seq: 14, patch: { reasoningEffort: 'medium' } })
  const eHigh = JSON.stringify({ type: 'enrich', sid: 'sess-ord', seq: 14, patch: { reasoningEffort: 'high' } })

  for (const [label, lines] of [
    ['medium-then-high', [baseLine, eMed, eHigh]],
    ['high-then-medium', [baseLine, eHigh, eMed]],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh04-wal-ord-${label}-`))
    try {
      const tel = new TelemetryStore({ storageDir: dir })
      await writeFile(tel.walPath, `${lines.join('\n')}\n`, 'utf8')
      await tel.load()
      assert.ok(tel.walConflicts.length > 0, `${label} must record walConflicts`)
      const rec = tel.data.sessions['sess-ord']
      assert.equal(rec.cumulativeIncomplete, true, `${label} must mark cumulativeIncomplete`)
      assert.equal(rec.steps[0].reasoningEffort, undefined, `${label} must not pick order-dependent value`)
      assert.equal(rec.steps[0].reasoningEffortConflict, true, `${label} must set conflict flag`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Idempotent duplicate same-value enrich must stay clean (0 conflicts)
  const dupDir = await mkdtemp(join(tmpdir(), 'dsh04-wal-dup-'))
  try {
    const tel = new TelemetryStore({ storageDir: dupDir })
    await writeFile(tel.walPath, `${[baseLine, eMed, eMed].join('\n')}\n`, 'utf8')
    await tel.load()
    assert.equal(tel.walConflicts.length, 0)
    assert.equal(tel.data.sessions['sess-ord'].cumulativeIncomplete, undefined)
    assert.equal(tel.data.sessions['sess-ord'].steps[0].reasoningEffort, 'medium')
  } finally {
    await rm(dupDir, { recursive: true, force: true })
  }
})

test('Beta.1 B3: stale run-1 start/end replay blocked, unseen end before wave2 start blocked, persisted across cold restart', async () => {
  const { IsolatedWorkerRegistry } = await import('../src/workers.js')
  const reg = new IsolatedWorkerRegistry()
  const w = reg.register('p1', { workerId: 'w1', name: 'w1', summary: 'wave1', workspaceRoot: '/tmp', runId: 'run-1' })
  reg.markSettled('w1', { status: 'completed', expectedRunId: 'run-1' })
  assert.equal(w.settled, true)

  // Resume wave 2 BEFORE run-2 start arrives
  reg.markResumed('w1', { summary: 'wave2' })
  assert.equal(w.boundRunId, null)

  // Unseen run end BEFORE wave 2 start MUST NOT settle wave 2
  assert.equal(reg.markSettled('w1', { status: 'failed', expectedRunId: 'run-unseen' }), null)
  assert.equal(w.settled, false)

  // Replay of retired run-1 start MUST be rejected
  assert.equal(reg.recordRunStart({ parentSessionId: 'p1', id: 'w1', runId: 'run-1' }), null)
  assert.equal(w.boundRunId, null)

  // Valid run-2 start binds; replay of another start MUST NOT overwrite active binding
  assert.ok(reg.recordRunStart({ parentSessionId: 'p1', id: 'w1', runId: 'run-2' }))
  assert.equal(w.boundRunId, 'run-2')
  assert.equal(reg.recordRunStart({ parentSessionId: 'p1', id: 'w1', runId: 'run-3' }), null)
  assert.equal(w.boundRunId, 'run-2')

  // Cold restart preserves boundRunId and previousRunIds
  const exported = reg.exportRunningForParent('p1')
  assert.equal(exported[0].boundRunId, 'run-2')
  assert.deepEqual(exported[0].previousRunIds, ['run-1'])

  const coldReg = new IsolatedWorkerRegistry()
  coldReg.restorePersisted('p1', exported[0], 'unconfirmed')
  assert.equal(coldReg.recordRunStart({ parentSessionId: 'p1', id: 'w1', runId: 'run-1' }), null)
  assert.equal(coldReg.markSettled('w1', { status: 'completed', expectedRunId: 'run-1' }), null)
  assert.ok(coldReg.markSettled('w1', { status: 'completed', expectedRunId: 'run-2' }))
})

test('Beta.1 B3: full OrchestratorStore save -> load -> reconcileColdRestart preserves runId guards (late start too)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh04-store-cold-'))
  try {
    const store1 = new OrchestratorStore({ storageDir: dir })
    await store1.load()
    const ctrl1 = new OrchestratorController({ store: store1, llm: createMockLlm() })
    const w1 = ctrl1.workers.register('sess-c', {
      workerId: 'w-cold',
      name: 'w-cold',
      summary: 'wave 1',
      workspaceRoot: '/tmp',
      runId: 'run-1',
    })
    ctrl1._syncPersistedWorkers('sess-c')
    ctrl1.onSubagentEnd({ parentSessionId: 'sess-c', id: 'w-cold', runId: 'run-1', stopReason: 'completed' })
    assert.equal(w1.settled, true)

    // Resume wave 2; late subagent/start arrives AFTER register/markResumed
    ctrl1.workers.markResumed('w-cold', { summary: 'wave 2' })
    ctrl1._syncPersistedWorkers('sess-c')
    ctrl1.onSubagentStart({ parentSessionId: 'sess-c', id: 'w-cold', runId: 'run-2', provider: 'spawn', local: true })
    await store1.flush()

    // Full reload through normalizePersistedWorker + reconcileColdRestart
    const store2 = new OrchestratorStore({ storageDir: dir })
    await store2.load()
    const persisted = store2.getSession('sess-c').activeWorkers[0]
    assert.equal(persisted.boundRunId, 'run-2')
    assert.equal(persisted.residencyActive, true)
    assert.deepEqual(persisted.previousRunIds, ['run-1'])

    const ctrl2 = new OrchestratorController({ store: store2, llm: createMockLlm() })
    ctrl2.reconcileColdRestart()

    // Stale run-1 start/end MUST be rejected after full cold reload
    ctrl2.onSubagentStart({ parentSessionId: 'sess-c', id: 'w-cold', runId: 'run-1', provider: 'spawn', local: true })
    ctrl2.onSubagentEnd({ parentSessionId: 'sess-c', id: 'w-cold', runId: 'run-1', stopReason: 'error' })
    const afterStale = ctrl2.workers.getWorker('w-cold')
    assert.equal(afterStale.settled, false)
    assert.equal(afterStale.boundRunId, 'run-2')

  // Matching run-2 end settles cleanly once
  ctrl2.onSubagentEnd({ parentSessionId: 'sess-c', id: 'w-cold', runId: 'run-2', stopReason: 'completed' })
  assert.equal(afterStale.settled, true)
  assert.equal(afterStale.status, 'completed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Beta.1 final defense: WAL identity conflicts fail closed in both orders and Worker rejects missing runId end when bound/unconfirmed', async () => {
  const { writeFile } = await import('node:fs/promises')
  const { IsolatedWorkerRegistry } = await import('../src/workers.js')

  const admA = 'a'.repeat(64)
  const admB = 'b'.repeat(64)
  const baseLine = JSON.stringify({
    sid: 'sess-idconf',
    entry: {
      ts: 1000, turn: 1, step: 1, seq: 7,
      provider: 'pilot-offline', model: 'work', role: 'single',
      uncachedInput: 10, cacheRead: 0, cacheWrite: 0, billedInput: 10, output: 2, reasoningTokens: 0, total: 12, cacheHitRate: 0, durationMs: 0,
    },
  })
  for (const [label, e1, e2] of [
    ['adm-AB', { admissionId: admA }, { admissionId: admB }],
    ['adm-BA', { admissionId: admB }, { admissionId: admA }],
    ['res-AB', { reservationId: 'res-1' }, { reservationId: 'res-2' }],
    ['res-BA', { reservationId: 'res-2' }, { reservationId: 'res-1' }],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), `dsh04-wal-id-${label}-`))
    try {
      const tel = new TelemetryStore({ storageDir: dir })
      const lines = [
        baseLine,
        JSON.stringify({ type: 'enrich', sid: 'sess-idconf', seq: 7, patch: e1 }),
        JSON.stringify({ type: 'enrich', sid: 'sess-idconf', seq: 7, patch: e2 }),
      ]
      await writeFile(tel.walPath, `${lines.join('\n')}\n`, 'utf8')
      await tel.load()
      assert.ok(tel.walConflicts.length > 0, `${label} must record walConflicts`)
      assert.equal(tel.data.sessions['sess-idconf'].cumulativeIncomplete, true, `${label} must mark cumulativeIncomplete`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // Worker missing runId end MUST stay locked when bound residency is active or status is unconfirmed
  const reg = new IsolatedWorkerRegistry()
  const w = reg.register('p1', { workerId: 'w-miss', name: 'w-miss', summary: 'bound worker', workspaceRoot: '/tmp' })
  reg.recordRunStart({ parentSessionId: 'p1', id: 'w-miss', runId: 'run-live', provider: 'spawn', local: true })
  assert.equal(reg.markSettled('w-miss', { status: 'completed', expectedRunId: null }), null)
  assert.equal(w.settled, false)
  reg.markUnconfirmed('w-miss', {})
  assert.equal(reg.markSettled('w-miss', { status: 'completed', expectedRunId: null }), null)
  assert.equal(w.settled, false)
  assert.ok(reg.markSettled('w-miss', { status: 'completed', expectedRunId: 'run-live' }))

  // Resumed wave before run-2 start arrives: external subagent/end omitting runId MUST stay locked
  const dir2 = await mkdtemp(join(tmpdir(), 'dsh04-missrun-ext-'))
  try {
    const store2 = new OrchestratorStore({ storageDir: dir2 })
    await store2.load()
    const ctrl = new OrchestratorController({ store: store2, llm: createMockLlm() })
    const wr = ctrl.workers.register('p2', { workerId: 'w-ext', name: 'w-ext', summary: 'w1', workspaceRoot: '/tmp', runId: 'r1' })
    ctrl.onSubagentEnd({ parentSessionId: 'p2', id: 'w-ext', runId: 'r1', stopReason: 'completed' })
    assert.equal(wr.settled, true)
    ctrl.workers.markResumed('w-ext', { summary: 'w2' })
    ctrl.onSubagentEnd({ parentSessionId: 'p2', id: 'w-ext', stopReason: 'error' })
    ctrl.onSubagentEnd({ parentSessionId: 'p2', id: 'w-ext', runId: '', stopReason: 'error' })
    ctrl.onSubagentEnd({ parentSessionId: 'p2', id: 'w-ext', runId: null, stopReason: 'error' })
    assert.equal(wr.settled, false)
  } finally {
    await rm(dir2, { recursive: true, force: true })
  }
})
