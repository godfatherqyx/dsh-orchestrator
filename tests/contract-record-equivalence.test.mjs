import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildToolDefinitions } from '../src/host-wiring.js'
import { ObservationStore } from '../src/observation-store.js'
import { OrchestratorStore } from '../src/storage.js'
import { OrchestratorController } from '../src/state-machine.js'
import { TelemetryStore } from '../src/telemetry.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { HANDBACK_TOOL, HANDOFF_TOOL } from '../src/protocol.js'

function createMockLlm() {
  return {
    listProviders: () => [{ id: 'openai' }, { id: 'workbuddy' }],
    listModels: async (p) => (p === 'openai'
      ? [{ id: 'gpt-6.2-sol' }]
      : [{ id: 'hy4flash-free', cost: { input: 0, output: 0 } }]),
  }
}

async function runSequence(contractMode, { failObsWrite = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-eq-${contractMode}-`))
  const realDateNow = Date.now
  let clock = 1800001000000
  Date.now = () => ++clock
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/app.js'), 'export const x = 1\n', 'utf8')

    const store = new OrchestratorStore({ storageDir: dir })
    await store.load()
    store.updateGlobal({
      defaultEnabled: true,
      finalReview: 'smart',
      contractMode,
      planner: { provider: 'openai', model: 'gpt-6.2-sol' },
      executor: { provider: 'workbuddy', model: 'hy4flash-free' },
    })
    const telemetry = new TelemetryStore({ storageDir: dir })
    await telemetry.load()
    const observations = new ObservationStore({
      storageDir: dir,
      obsDir: failObsWrite ? join(dir, 'src/app.js') : undefined, // file path as dir forces ENOTDIR write error
      logger: { warn() {} },
    })

    const llm = createMockLlm()
    const controller = new OrchestratorController({ store, llm, observations })
    const remote = createOrchestratorRemote({ store, telemetry, observations, controller, llm })
    const { handoffToolDef, handbackToolDef } = buildToolDefinitions({ controller })

    const sid = 'sess-eq-1'
    const agent = {
      id: sid,
      status: 'idle',
      session: { id: sid, header: { cwd: dir } },
      model: { provider: 'openai', model: 'gpt-6.2-sol', select(sel) { this.provider = sel.provider; this.model = sel.model } },
      steered: [],
      steer(msg) { this.steered.push(msg) },
      followup() {},
    }

    controller.onAgentCreated(agent)
    controller.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update app.js' }] }, 1)

    const promptSection = controller.getPromptSection({ agent })
    const admittedTools = [handoffToolDef, handbackToolDef]
      .filter((t) => controller.isToolAdmitted(t.name, agent))
      .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
    assert.deepEqual(admittedTools.map((t) => t.name), [HANDOFF_TOOL, HANDBACK_TOOL])

    telemetry.recordSessionEvent(agent.session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { source: { provider: 'openai', model: 'gpt-6.2-sol' } }, usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 } },
    }, 'planner', { provider: 'openai', model: 'gpt-6.2-sol' })

    const handoffRes = await controller.executeHandoff({
      mode: 'inline',
      summary: 'Edit app',
      plan: '- Update src/app.js',
      targetFiles: ['src/app.js'],
      verifyCommand: 'npm test',
    }, { agent, callId: 'h1', signal: new AbortController().signal })

    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ filePath: join(dir, 'src/app.js') }) } })
    controller.onSessionEvent(agent.session, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    controller.onToolPostExecute({ agent, callId: 'b1' }, { output: { exitCode: 1, timedOut: false, aborted: false, signal: null }, isError: true })
    controller.onSessionEvent(agent.session, { type: 'tool/result', data: { callId: 'b1', isError: true } })

    const stoppingRes = controller.onTurnStopping({ agent })

    await store.flush()
    await telemetry.flush()
    await observations.flush()

    const telSnap = JSON.parse(await readFile(join(dir, 'telemetry.json'), 'utf8'))
    const obsRead = await observations.readSession(sid)
    const exported = await remote.exportReport('json', sid)

    return {
      promptSection,
      admittedToolsJson: JSON.stringify(admittedTools),
      handoffRes,
      stoppingRes: Boolean(stoppingRes),
      steeredCount: agent.steered.length,
      phase: store.getSession(sid).phase,
      telSnap,
      obsRead,
      obsHealth: observations.getHealth(),
      exportedJson: JSON.parse(exported.content),
    }
  } finally {
    Date.now = realDateNow
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

test('P0-2: contractMode=off and contractMode=record are byte-equivalent in behavior and v1 telemetry', async () => {
  const off = await runSequence('off')
  const rec = await runSequence('record')
  const recFail = await runSequence('record', { failObsWrite: true })

  assert.equal(rec.promptSection, off.promptSection)
  assert.equal(rec.admittedToolsJson, off.admittedToolsJson)
  assert.deepEqual(rec.handoffRes, off.handoffRes)
  assert.equal(rec.stoppingRes, off.stoppingRes)
  assert.equal(rec.steeredCount, off.steeredCount)
  assert.equal(rec.phase, off.phase)

  // v1 telemetry must be strictly unchanged
  assert.equal(off.telSnap.version, 1)
  assert.deepEqual(Object.keys(rec.telSnap.sessions['sess-eq-1'].steps[0]), Object.keys(off.telSnap.sessions['sess-eq-1'].steps[0]))

  // off writes zero observations; record writes dispatch + review attribution
  assert.equal(off.obsRead.missing, true)
  assert.equal(off.obsHealth.recordedCount, 0)
  assert.ok(rec.obsRead.observations.some((o) => o.kind === 'dispatch_attribution' && o.modeSource === 'planner_explicit'))
  assert.ok(rec.obsRead.observations.some((o) => o.kind === 'review_attribution' && o.willReview === true && o.triggerReasons.includes('verify_failed')))
  assert.ok(Array.isArray(rec.exportedJson.session.observations))

  // Observation write failure never alters behavior
  assert.ok(recFail.obsHealth.droppedCount > 0)
  assert.deepEqual(recFail.handoffRes, off.handoffRes)
  assert.equal(recFail.steeredCount, off.steeredCount)
  assert.equal(recFail.phase, off.phase)
})
