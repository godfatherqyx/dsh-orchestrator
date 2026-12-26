/**
 * Host contract & end-to-end smoke check for DSH-Orchestrator.
 *
 * Verifies:
 *   1. index.js keeps Cordis v4 array `static inject` and accesses optional services via `ctx.get(...)`.
 *   2. All 9 Typert REMOTE_METHODS exist on OrchestratorService with gateway-safe signatures.
 *   3. Real DSH 0.2.2 subagent contract (`spec.prompt` iterable, NOT `spec.content`), `origin: 'subagent'`
 *      vs ordinary fork isolation, `stopReason: 'error'`, and `tools/post-execute` foreground bash `exitCode: 9`.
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
  const wire = await readFile(new URL('../src/host-wiring.js', import.meta.url), 'utf8')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

  assert.match(idx, /static\s+inject\s*=\s*\[/, 'index.js must use Cordis v4 array static inject')
  assert.doesNotMatch(idx, /static\s+inject\s*=\s*\{\s*required\s*:/, 'index.js must NOT use { required, optional } in Cordis v4 static inject')
  for (const opt of ['compaction', 'subagents', 'remoteAccess', 'userQuestions']) {
    assert.ok((idx + '\n' + wire).includes(`ctx.get('${opt}')`), `index.js / host-wiring.js must access optional service ${opt} via ctx.get(...)`)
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
    'compactSession',
    'generateBrief',
    'exportReport',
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
        if ('content' in spec) throw new TypeError('DSH startActivation rejects spec.content; use spec.prompt')
        if (!Array.isArray(spec.prompt) || spec.prompt.length === 0) throw new TypeError('prompt is not iterable')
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

    // Subagent with origin: 'subagent' must NOT be guarded or offered handoff tools
    const childAgent = {
      id: 'worker-smoke-1',
      session: { id: 'worker-smoke-1', header: { parentSession: 'parent-smoke', origin: 'subagent' } },
      model: { select() {} },
    }
    assert.equal(controller.checkGuard({ agent: childAgent, name: 'write', arguments: {} }), undefined)
    assert.equal(controller.isToolAdmitted('orchestrator_handoff_to_executor', childAgent), false)

    // Ordinary historical fork (no origin: 'subagent') IS still orchestrable
    const forkAgent = {
      id: 'fork-smoke-1',
      session: { id: 'fork-smoke-1', header: { parentSession: 'parent-smoke' } },
      model: { select() {} },
    }
    assert.equal(controller.isSubagentSession(forkAgent), false)

    const caps = controller.getHostCapabilities()
    assert.deepEqual(caps, { compaction: true, subagents: true, spawnProvider: true, contractReady: true })

    // 1. Isolated handoff sends spec.prompt and keeps parent in planning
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
    assert.match(spawned[0].prompt[0].text, /Update app\.js/)

    // 2. Child events & parent-child telemetry merge
    const childSess = { id: 'worker-smoke-1', header: { parentSession: 'parent-smoke', origin: 'subagent' } }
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

    // 3. Stop worker via RPC (acknowledgement leaves worker stopRequested until terminal event)
    const stopRes = await remote.stopWorker('parent-smoke', 'worker-smoke-1')
    assert.equal(stopRes.ok, true)
    assert.equal(stopRes.stopRequested, true)
    assert.deepEqual(stopped, ['worker-smoke-1'])
    assert.equal(controller.workers.getWorker('worker-smoke-1').status, 'stopRequested')
    controller.onSubagentEnd({ childId: 'worker-smoke-1', stopReason: 'aborted' })
    assert.equal(controller.workers.getWorker('worker-smoke-1').status, 'stopped')

    // 4. Resume worker via sendMessage, then settle with stopReason: 'error'
    const rRes = await controller.executeHandoff({
      summary: 'Fix edge case',
      plan: '- Fix null check',
      resumeWorkerId: 'worker-smoke-1',
    }, { agent: parentAgent, callId: 'c2', signal: new AbortController().signal })
    assert.equal(rRes.handedOff, true)
    assert.equal(rRes.resumed, true)
    assert.equal(sent.length, 1)

    // Late wave-1 receipt must not settle resumed wave-2 worker
    resolveWorker?.({ stopReason: 'error' })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(controller.getSnapshot('parent-smoke').session.workers.find((w) => w.workerId === 'worker-smoke-1').status, 'running')
    controller.onSubagentEnd({ childId: 'worker-smoke-1', stopReason: 'error' })
    const wView = controller.getSnapshot('parent-smoke').session.workers.find((w) => w.workerId === 'worker-smoke-1')
    assert.equal(wView.status, 'failed')

    // 5. Structured bash exitCode: 9 with isError: false marks verify failed
    await controller.executeHandoff({
      summary: 'Inline check',
      plan: '- Run test',
      verifyCommand: 'npm test',
      mode: 'inline',
    }, { agent: parentAgent, callId: 'c3', signal: new AbortController().signal })
    controller.onSessionEvent(parentAgent.session || { id: 'parent-smoke' }, {
      type: 'tool/call',
      data: { callId: 'b9', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) },
    })
    controller.onToolPostExecute({ agent: parentAgent, callId: 'b9' }, { isError: false, output: { kind: 'foreground', exitCode: 9 } })
    controller.onSessionEvent(parentAgent.session || { id: 'parent-smoke' }, {
      type: 'tool/result',
      data: { callId: 'b9', isError: false, message: { toolCallId: 'b9', content: [{ type: 'text', text: '[exit code: 9]' }] } },
    })
    assert.equal(controller._runtimeFor('parent-smoke').verifyEvidence.status, 'failed')

    const mergedTel = await remote.getTelemetry('parent-smoke')
    assert.equal(mergedTel.session.summary.stepCount, 1)
    assert.equal(mergedTel.session.childSessions.length, 1)
    assert.ok(mergedTel.session.summary.cacheMetrics)

    const proto = buildProtocolSection({ effective: store.getEffective('parent-smoke') })
    assert.ok(proto.length < 1800, `protocol length ${proto.length} >= 1800`)

    const cmpSmoke = await remote.compactSession('parent-smoke')
    assert.equal(cmpSmoke.ok, false) // no live agent attached to parent-smoke in smoke harness

    const briefSmoke = await remote.generateBrief('parent-smoke')
    assert.equal(briefSmoke.ok, true)
    assert.match(briefSmoke.brief, /Clean-Slate Handoff Brief/)

    const exportSmoke = await remote.exportReport('csv', 'parent-smoke')
    assert.equal(exportSmoke.ok, true)
    assert.match(exportSmoke.content, /ts,turn,step,role/)

    await store.flush()
    await telemetry.flush()
    console.log(`smoke-host: OK (v${pkg.version}, 12 RPCs, prompt contract, subagent isolation, exitCode 9, merged telemetry, brief & export)`)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
}

main().catch((err) => {
  console.error('smoke-host failed:', err)
  process.exit(1)
})
