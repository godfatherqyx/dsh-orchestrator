/**
 * Host contract & end-to-end smoke check for DSH-Orchestrator.
 *
 * Verifies:
 *   1. index.js Cordis `static inject.optional` includes compaction/subagents/remoteAccess/userQuestions.
 *   2. All 9 Typert REMOTE_METHODS exist on OrchestratorService with gateway-safe signatures.
 *   3. Full Isolated Worker lifecycle (spawn -> child events -> sendMessage resume -> stopWorker)
 *      plus parent-child telemetry merging and compaction capability reporting.
 *
 * Usage: node scripts/smoke-host.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { TelemetryStore } from '../src/telemetry.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { buildProtocolSection } from '../src/protocol.js'

async function main() {
  const idx = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

  assert.match(idx, /static\s+inject\s*=\s*\[/, 'index.js must use Cordis v4 array static inject')
  assert.doesNotMatch(idx, /static\s+inject\s*=\s*\{\s*required\s*:/, 'index.js must NOT use { required, optional } in Cordis v4 static inject')
  for (const opt of ['compaction', 'subagents', 'remoteAccess', 'userQuestions']) {
    assert.ok(idx.includes(`ctx.get('${opt}')`), `index.js must access optional service ${opt} via ctx.get(...)`)
  }

  const expectedRpcs = [
    'getCatalog',
    'getState',
    'updateGlobal',
    'updateSession',
    'resetSession',
    'forceHandback',
    'getTelemetry',
    'updatePricingOverride',
    'stopWorker',
  ]
  for (const m of expectedRpcs) {
    assert.ok(idx.includes(`direct('${m}')`), `REMOTE_METHODS missing ${m}`)
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-smoke-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()

    const llm = {
      listProviders: () => [{ id: 'google' }, { id: 'workbuddy' }],
      listModels: async () => [],
    }

    const spawned = []
    const sent = []
    const stopped = []
    let resolveWorker
    const mockSubagents = {
      getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async (spec) => {
        spawned.push(spec)
        return {
          childId: 'worker-smoke-1',
          name: 'worker-smoke-1',
          result: new Promise((res) => { resolveWorker = res }),
        }
      },
      sendMessage: async (_sender, targetId, content) => {
        sent.push({ targetId, content })
        return { messageId: 'msg-1' }
      },
      interruptByUser: async (childId) => {
        stopped.push(childId)
        return { accepted: true }
      },
    }
    const mockCompaction = {
      compactNow: async () => ({ shadowedTokenCount: 95000 }),
    }

    const controller = new OrchestratorController({
      store,
      llm,
      getCompaction: () => mockCompaction,
      getSubagents: () => mockSubagents,
    })
    const remote = createOrchestratorRemote({
      store,
      telemetry,
      controller,
      llm,
      canAccessSession: () => true,
    })

    await remote.updateGlobal({
      defaultEnabled: true,
      executionMode: 'auto',
      planner: { provider: 'google', model: 'gemini-4-hydrogen' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
      confirmPlannerCustom: true,
      confirmExecutorCustom: true,
    })

    const parentAgent = {
      id: 'parent-smoke',
      status: 'idle',
      model: { select() {} },
      steer() {},
      followup() {},
    }
    controller.onAgentCreated(parentAgent)

    const caps = controller.getHostCapabilities()
    assert.deepEqual(caps, { compaction: true, subagents: true, spawnProvider: true })

    // 1. Isolated handoff keeps parent in planning (0 model switches)
    const hRes = await controller.executeHandoff({
      summary: 'Wave 1 UI refactor',
      plan: '- Update app.js',
      targetFiles: ['src/app.js'],
      verifyCommand: 'npm test',
      mode: 'isolated',
    }, { agent: parentAgent, callId: 'c1', signal: new AbortController().signal })
    assert.equal(hRes.handedOff, true)
    assert.equal(hRes.mode, 'isolated')
    assert.equal(hRes.workerId, 'worker-smoke-1')
    assert.equal(store.getSession('parent-smoke').phase, 'planning')
    assert.equal(spawned.length, 1)

    // 2. Child events & parent-child telemetry merge
    const childSess = { id: 'worker-smoke-1', header: { parentSession: 'parent-smoke' } }
    assert.equal(controller.resolveParentSessionId(childSess), 'parent-smoke')
    controller.onChildSessionEvent(childSess, {
      type: 'tool/call',
      data: { callId: 'tc1', name: 'edit', arguments: JSON.stringify({ file_path: 'src/app.js' }) },
    }, 'parent-smoke')
    controller.onChildSessionEvent(childSess, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'workbuddy', model: 'hy4flash-free' } }, usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200 } },
    }, 'parent-smoke')
    telemetry.recordSessionEvent(childSess, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'workbuddy', model: 'hy4flash-free' } }, usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200 } },
    }, 'executor', { provider: 'workbuddy', model: 'hy4flash-free' }, { parentSessionId: 'parent-smoke', workerKind: 'isolated_worker' })

    // 3. Stop worker via RPC
    const stopRes = await remote.stopWorker('parent-smoke', 'worker-smoke-1')
    assert.equal(stopRes.ok, true)
    assert.deepEqual(stopped, ['worker-smoke-1'])

    // 4. Resume worker via sendMessage
    const rRes = await controller.executeHandoff({
      summary: 'Fix edge case',
      plan: '- Fix null check',
      resumeWorkerId: 'worker-smoke-1',
    }, { agent: parentAgent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(rRes.handedOff, true)
    assert.equal(rRes.resumed, true)
    assert.equal(sent.length, 1)

    resolveWorker?.()
    await new Promise((r) => setTimeout(r, 10))

    const mergedTel = await remote.getTelemetry('parent-smoke')
    assert.equal(mergedTel.session.summary.stepCount, 1)
    assert.equal(mergedTel.session.childSessions.length, 1)

    const proto = buildProtocolSection({ effective: store.getEffective('parent-smoke') })
    assert.ok(proto.length < 1800, `protocol length ${proto.length} >= 1800`)

    await store.flush()
    await telemetry.flush()
    console.log(`smoke-host: OK (v${pkg.version}, 9 RPCs, optional inject, isolated spawn/resume/stop, merged telemetry)`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('smoke-host failed:', err)
  process.exit(1)
})
