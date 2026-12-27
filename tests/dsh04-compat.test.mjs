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
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
