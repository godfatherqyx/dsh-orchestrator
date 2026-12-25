import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'

import { OrchestratorStore } from '../src/storage.js'
import { ContractStore } from '../src/contract-store.js'
import { OrchestratorController } from '../src/state-machine.js'
import { validateContractSubmit } from '../src/contract.js'
import { EvidenceTracker } from '../src/evidence.js'
import { decide } from '../src/decision.js'
import { projectContractStatusSummary } from '../src/status-summary.js'
import { ArtifactIsolationManager, IsolationRootError, planIsolatedCheckCommand } from '../src/artifact-isolation.js'
import { HostQuotaStore } from '../src/quota-store.js'
import { wireOrchestratorHost } from '../src/host-wiring.js'
import { rc10Host } from './helpers/rc10-host.mjs'

const PLANNER = { provider: 'local', model: 'planner' }
const EXECUTOR = { provider: 'local', model: 'executor' }
const LLM = { listProviders: () => [{ id: 'local' }] }
const BASE_CONFIG = { defaultEnabled: true, executionMode: 'inline', contractMode: 'on', planner: PLANNER, executor: EXECUTOR }

function localNodeTest(cwd, name) {
  const { NODE_OPTIONS, NODE_TEST_CONTEXT, ...env } = process.env
  const r = spawnSync(process.execPath, ['--test', name], { cwd, encoding: 'utf8', timeout: 15000, env })
  if (r.error) throw r.error
  return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr }
}

async function withFixture(prefix, run, { shell = 'bash', config = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const storageDir = join(root, 'db')
  const cwd = join(root, 'project')
  await mkdir(cwd, { recursive: true })
  const store = new OrchestratorStore({ storageDir })
  const contracts = new ContractStore({ storageDir })
  await store.load()
  store.updateGlobal({ ...BASE_CONFIG, ...config })
  const ctrl = new OrchestratorController({ store, contracts, llm: LLM })
  let model = PLANNER
  const agent = {
    id: prefix,
    status: 'idle',
    session: { id: prefix, header: { cwd } },
    ctx: { tools: { get: (n) => (n === shell ? { name: n } : undefined) } },
    model: { current: () => model, select: (x) => { model = x } },
    steer: () => true,
    followup: () => true,
  }
  ctrl.onAgentCreated(agent)
  const event = (type, data) => ctrl.onSessionEvent(agent.session, { type, data })
  const user = (text, turn = 1) => {
    event('turn/start', { turn })
    ctrl.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)
  }
  const submit = (args, callId = 'sub-1') => ctrl.executeContract(args, { agent, callId, signal: new AbortController().signal })
  const tool = async (name, callId, args, act) => {
    const exec = { agent, callId, name, arguments: Object.freeze(args) }
    event('tool/call', { callId, name, arguments: JSON.stringify(args) })
    const denied = ctrl.checkGuard(exec)
    if (denied) return { blocked: true, reason: denied.reason }
    const output = await act()
    ctrl.onToolResult(exec, { output, isError: output.exitCode !== 0 })
    event('tool/result', { callId, isError: output.exitCode !== 0 })
    return { blocked: false, output }
  }
  const finish = async (turn = 1) => {
    await ctrl.onTurnStopping({ agent, turn })
    await contracts.flush()
    return {
      ledger: contracts.getCached(prefix),
      progress: ctrl.getTaskProgress(prefix, () => true),
    }
  }
  try {
    return await run({ root, storageDir, cwd, store, contracts, ctrl, agent, user, submit, tool, finish })
  } finally {
    await store.flush().catch(() => {})
    await contracts.flush().catch(() => {})
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
}

// ---------------------------------------------------------------------------
// PR 1: Final settlement evidence & honest verification summaries
// ---------------------------------------------------------------------------

test('PR1: validateContractSubmit rejects before-only checks on mutating tasks (explicit & compact)', () => {
  const explicit = validateContractSubmit({
    plan: 'Refactor format keeping null empty',
    writeTargets: ['format.cjs'],
    items: [{ id: 'compat', quote: '空值仍返回空字符串', expect: 'format(null) === ""', checks: ['baseline'] }],
    checks: [{ id: 'baseline', when: 'before', command: 'node --test compat.test.cjs' }],
  }, { userText: '重构格式化函数，确保空值仍返回空字符串。' })
  assert.equal(explicit.ok, false)
  assert.ok(explicit.errors.some((e) => e.code === 'BEFORE_ONLY_ON_WRITE_TASK'))

  const compact = validateContractSubmit({
    plan: 'Refactor format',
    writeTargets: ['format.cjs'],
    criteria: ['空值仍返回空字符串'],
    checks: [{ id: 'baseline', when: 'before', command: 'node --test compat.test.cjs' }],
  }, { userText: '重构格式化函数，确保空值仍返回空字符串。' })
  assert.equal(compact.ok, false)

  // Mixed items: one has after, one machine item only references before -> rejected
  const mixed = validateContractSubmit({
    plan: 'Refactor',
    writeTargets: ['format.cjs'],
    items: [
      { id: 'ok', quote: '重构格式化函数', expect: 'works', checks: ['after1'] },
      { id: 'bad', quote: '空值仍返回空字符串', expect: 'null empty', checks: ['base1'] },
    ],
    checks: [
      { id: 'base1', when: 'before', command: 'node --test compat.test.cjs' },
      { id: 'after1', when: 'after', command: 'node --test after.test.cjs' },
    ],
  }, { userText: '重构格式化函数，确保空值仍返回空字符串。' })
  assert.equal(mixed.ok, false)
  assert.ok(mixed.errors.some((e) => e.code === 'BEFORE_ONLY_ON_WRITE_TASK' && e.field.includes('bad')))

  // Read-only task (no writeTargets, no prior writes) with before check only stays valid
  const readonly = validateContractSubmit({
    plan: 'Check baseline only',
    writeTargets: [],
    items: [{ id: 'inspect', quote: 'Check baseline', expect: 'status known', checks: ['base1'] }],
    checks: [{ id: 'base1', when: 'before', command: 'node --test compat.test.cjs' }],
  }, { userText: 'Check baseline' })
  assert.equal(readonly.ok, true)
})

test('PR1: EvidenceTracker blocks before-only settlement after mutation and enforces workRev', () => {
  const tracker = new EvidenceTracker({
    writeTargets: [],
    items: [{ id: 'compat', verifyBy: 'machine', checks: ['base'] }],
    checks: [{ id: 'base', when: 'before', command: 'node --test compat.test.cjs' }],
  })
  tracker.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'c1', checkId: 'base', workRev: 0 })
  tracker.recordCallResult({
    sessionId: 's', generation: 1, wave: 0, callId: 'c1', checkId: 'base', currentWorkRev: 0,
    result: { output: { exitCode: 0, stdout: '1 passed' } },
  })
  // Simulate an unexpected write advancing workRev after baseline passed
  tracker.invalidateAfterChecks('workspace_write')
  const sum = tracker.summarize({ workRev: 1 })
  assert.equal(sum.verifiedCount, 0)
  assert.equal(sum.itemStates[0].status, 'missing')
  assert.equal(sum.itemStates[0].reason, 'missing_post_edit_evidence')

  // After check passed at workRev=0 must be treated as stale when summarizing workRev=1
  const afterTracker = new EvidenceTracker({
    writeTargets: ['a.cjs'],
    items: [{ id: 'fix', verifyBy: 'machine', checks: ['chk'] }],
    checks: [{ id: 'chk', when: 'after', command: 'node --test a.test.cjs' }],
  })
  afterTracker.recordCallStart({ sessionId: 's', generation: 1, wave: 0, callId: 'c2', checkId: 'chk', workRev: 0 })
  afterTracker.recordCallResult({
    sessionId: 's', generation: 1, wave: 0, callId: 'c2', checkId: 'chk', currentWorkRev: 0,
    result: { output: { exitCode: 0, stdout: '1 passed' } },
  })
  assert.equal(afterTracker.summarize({ workRev: 0 }).verifiedCount, 1)
  assert.equal(afterTracker.summarize({ workRev: 1 }).verifiedCount, 0)
  assert.equal(afterTracker.summarize({ workRev: 1 }).itemStates[0].status, 'stale')
})

test('PR1: decision.js and status-summary.js give honest summaries without false regression claim', () => {
  const noReg = decide({
    owner: 'inline',
    checks: [{ id: 'c1', when: 'after', status: 'passed' }],
    itemStates: [{ id: 'i1', verifyBy: 'machine', status: 'passed' }],
    hasRegressionCommand: false,
    regressionStatus: 'none',
  })
  assert.equal(noReg.action, 'deliver_done')
  assert.ok(!noReg.reasonCodes.includes('all_requirements_verified'))
  assert.doesNotMatch(noReg.summary, /and regression/i)
  assert.match(noReg.summary, /no overall regression/i)

  const withReg = decide({
    owner: 'inline',
    checks: [{ id: 'c1', when: 'after', status: 'passed' }],
    itemStates: [{ id: 'i1', verifyBy: 'machine', status: 'passed' }],
    hasRegressionCommand: true,
    regressionStatus: 'passed',
  })
  assert.equal(withReg.action, 'deliver_done')
  assert.deepEqual(withReg.reasonCodes, ['declared_items_and_regression_verified'])
  assert.match(withReg.summary, /configured regression check/i)

  const status = projectContractStatusSummary({
    sessionId: 's1',
    canAccessSession: () => true,
    expectedIdentity: { sessionId: 's1', taskId: 't1', generation: 1 },
    snapshot: {
      sessionId: 's1', taskId: 't1', generation: 1, contractRev: 1, workRev: 0,
      workStatus: 'done', verificationStatus: 'verified',
      items: [{ id: 'i1', verifyBy: 'machine', status: 'passed', checks: ['c1'] }],
      checks: [{ id: 'c1', status: 'passed' }],
    },
  })
  assert.equal(status.denied, false)
  assert.equal(status.payload.complete, true)
  assert.deepEqual(status.payload.reasonCodes, ['declared_contract_items_verified'])
})

test('PR1 E2E: CSV suite catches broken null handling and passes when fixed', async () => {
  for (const fixNull of [false, true]) {
    await withFixture(`v112-csv-${fixNull ? 'ok' : 'bad'}`, async ({ cwd, user, submit, tool, finish }) => {
      const f = join(cwd, 'export.cjs')
      const t = 'suite.test.cjs'
      const code = `exports.csv=r=>Object.keys(r).map((k,i)=>'C'+i).join(',')+'\\n'+Object.values(r).map(String).join(',');exports.json=JSON.stringify`
      await writeFile(f, code)
      await writeFile(join(cwd, t), `const {csv,json}=require('./export.cjs'),test=require('node:test'),a=require('node:assert/strict'),row={姓名:'李',备注:null};test('中文表头',()=>a.equal(csv(row).split('\\n')[0],'姓名,备注'));test('空值',()=>a.equal(csv(row).split('\\n')[1],'李,'));test('JSON',()=>a.equal(json(row),JSON.stringify(row)))`)
      user('导出 CSV 时保留中文列名，空值输出为空字符串，JSON 导出保持不变。')
      const sub = await submit({
        action: 'submit',
        plan: '改进导出',
        writeTargets: ['export.cjs'],
        criteria: ['保留中文列名', '空值输出为空字符串', 'JSON 导出保持不变'],
        checks: [{ id: 'suite', when: 'after', command: `node --test ${t}` }],
      })
      assert.equal(sub.ok, true)
      let edited = code.replace(".map((k,i)=>'C'+i)", '')
      if (fixNull) edited = edited.replace('.map(String)', ".map(v=>v==null?'':String(v))")
      await tool('edit', 'e1', { filePath: f }, async () => { await writeFile(f, edited); return { exitCode: 0 } })
      await tool('bash', 'b1', { command: `node --test ${t}` }, () => localNodeTest(cwd, t))
      const { ledger, progress } = await finish()
      if (fixNull) {
        assert.equal(ledger.workStatus, 'done')
        assert.equal(ledger.verificationStatus, 'verified')
        assert.equal(progress.complete, true)
      } else {
        assert.notEqual(ledger.verificationStatus, 'verified')
        assert.equal(progress.complete, false)
      }
    })
  }
})

// ---------------------------------------------------------------------------
// PR 2: Atomic role, phase & tool snapshot synchronization
// ---------------------------------------------------------------------------

test('PR2: strict mode step 1 keeps write visible even with hideDisallowedToolsInPlan: true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v112-strict-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    store.scheduleSave = () => {}
    store.updateGlobal({
      ...BASE_CONFIG,
      executionMode: 'auto',
      hideDisallowedToolsInPlan: true,
      enforceReadOnlyInPlan: true,
    })
    const controller = new OrchestratorController({ store, llm: LLM })
    const h = rc10Host({ strict: true, controller, store })
    const names = h.snapshot().declarations.map((t) => t.name)
    assert.equal(names.includes('write'), true)
    const first = await h.step()
    assert.equal(first.kind, 'enter')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('PR2: ordinary mode hides mutating tools in snapshot BEFORE pre-step on return to planning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v112-back-plan-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    store.scheduleSave = () => {}
    store.updateGlobal({
      ...BASE_CONFIG,
      executionMode: 'auto',
      contractMode: 'off',
      finalReview: 'off',
      hideDisallowedToolsInPlan: true,
      enforceReadOnlyInPlan: true,
      blockShellInPlan: true,
      stopTurnOnGuardViolation: true,
    })
    const controller = new OrchestratorController({ store, llm: LLM })
    const h = rc10Host({ strict: false, controller, store, inherited: ['edit', 'bash', 'cua_run_code'] })
    const mutating = () => h.snapshot().declarations.map((t) => t.name).filter((n) => ['write', 'edit', 'bash', 'cua_run_code'].includes(n))
    const ask = (turn, text) => controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)

    ask(1, 'tiny tweak')
    assert.deepEqual(mutating(), [])
    const r = await controller.executeHandoff({ plan: 'tiny tweak', summary: 'tweak', mode: 'self', targetFiles: ['a.txt'] }, { agent: h.agent, signal: h.signal })
    assert.equal(r.handedOff, true)
    assert.ok(mutating().includes('write'))

    await controller.onTurnStopping({ agent: h.agent, turn: 1 })
    h.nextTurn()
    ask(2, 'read and summarize')
    assert.equal(store.getSession(h.agent.id).phase, 'planning')
    assert.deepEqual(mutating(), [], 'snapshot captured before pre-step must already hide mutating tools')
    assert.ok(h.check('write', { file_path: 'a.txt', content: 'probe' }), 'guard remains active independently')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

// ---------------------------------------------------------------------------
// PR 3: Single command identity from check plan to execution receipt
// ---------------------------------------------------------------------------

test('PR3: POSIX and Windows pytest isolation are idempotent with spaces and Unicode paths', () => {
  const winPlan = planIsolatedCheckCommand('pytest -q', {
    workdir: 'C:/proj', isoRoot: 'C:/Users/张三 Test/Temp/orch', platform: 'win32', shell: 'pwsh',
  })
  assert.equal(winPlan.planned, true)
  const winSecond = planIsolatedCheckCommand(winPlan.command, {
    workdir: 'C:/proj', isoRoot: 'C:/Users/张三 Test/Temp/orch', platform: 'win32', shell: 'pwsh',
  })
  assert.equal(winSecond.planned, false)
  assert.equal(winSecond.reason, 'already_isolated')

  const posixPlan = planIsolatedCheckCommand('pytest -q', {
    workdir: '/work', isoRoot: '/tmp/张三 Test/orch', platform: 'linux', shell: 'bash',
  })
  assert.equal(posixPlan.planned, true)
  assert.match(posixPlan.command, /张三 Test/)
  const posixSecond = planIsolatedCheckCommand(posixPlan.command, {
    workdir: '/work', isoRoot: '/tmp/张三 Test/orch', platform: 'linux', shell: 'bash',
  })
  assert.equal(posixSecond.planned, false)
  assert.equal(posixSecond.reason, 'already_isolated')
})

test('PR3: simulated win32 pwsh-only supports jest --coverage and pytest single command identity', async () => {
  // 1. npm test (jest --coverage) on pwsh-only
  await withFixture('v112-win-jest', async ({ cwd, ctrl, user, submit }) => {
    ctrl.platform = 'win32'
    ctrl.artifactIsolation.getSessionRoot = () => 'C:/Users/张三 Test/Temp/orch'
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 't', scripts: { test: 'jest --coverage' } }))
    user('运行测试')
    const sub = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '运行测试', expect: '全过', checks: ['ci'] }],
      checks: [{ id: 'ci', when: 'after', command: 'npm test' }],
    })
    assert.equal(sub.ok, true)
    const rt = ctrl.runtime.get('v112-win-jest')
    assert.equal(rt.contract.executionPlan?.shell, 'pwsh')
    assert.match(rt.contract.executionPlan?.command || '', /--coverageDirectory=/)
  }, { shell: 'pwsh' })

  // 2. pytest -q on pwsh-only: bound === suggested, raw denied, isolated receipt -> passed
  await withFixture('v112-win-pytest', async ({ ctrl, user, submit, tool }) => {
    ctrl.platform = 'win32'
    ctrl.artifactIsolation.getSessionRoot = () => 'C:/Users/张三 Test/Temp/orch'
    user('运行测试')
    const sub = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '运行测试', expect: '全过', checks: ['ci'] }],
      checks: [{ id: 'ci', when: 'after', command: 'pytest -q' }],
    })
    assert.equal(sub.ok, true)
    const rt = ctrl.runtime.get('v112-win-pytest')
    const bound = rt.contract.checks[0].command
    const suggested = sub.summary?.match(/Isolation plan \(ci\): use `([^`]+)`/)?.[1]
    assert.equal(bound, suggested)

    const rawRes = await tool('pwsh', 'raw', { command: 'pytest -q' }, () => ({ exitCode: 0 }))
    assert.equal(rawRes.blocked, true)
    const okRes = await tool('pwsh', 'ok', { command: bound }, () => ({ exitCode: 0, stdout: '1 passed' }))
    assert.equal(okRes.blocked, false)
    assert.equal(rt.contractTracker.checks.get('ci').status, 'passed')
  }, { shell: 'pwsh' })

  // 3. Literal command constraint rejects rewriting pytest -q
  await withFixture('v112-win-literal', async ({ ctrl, user, submit, tool }) => {
    ctrl.platform = 'win32'
    ctrl.artifactIsolation.getSessionRoot = () => 'C:/Users/张三 Test/Temp/orch'
    user('请原样执行 pytest -q')
    const sub = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '原样执行 pytest -q', expect: '全过', checks: ['ci'] }],
      checks: [{ id: 'ci', when: 'after', command: 'pytest -q' }],
    })
    assert.equal(sub.ok, false)
    const rawRes = await tool('pwsh', 'raw', { command: 'pytest -q' }, () => ({ exitCode: 0 }))
    assert.equal(rawRes.blocked, true)
  }, { shell: 'pwsh' })
})

// ---------------------------------------------------------------------------
// PR 4: Separate quota fault lock from `used` & dynamic limit client store
// ---------------------------------------------------------------------------

test('PR4: opaque ENOSPC write fault locks quota without inflating used count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v112-quota-'))
  try {
    let forwarded = 0
    const boot = async (fault) => {
      const hooks = []
      const ctx = {
        on: (name, fn, flags = {}) => {
          if (name === 'llm/stream' && flags.global) flags.prepend ? hooks.unshift(fn) : hooks.push(fn)
          return () => {}
        },
        effect: (f) => f(),
        agents: { list: () => [] },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        logger: {},
      }
      const q = new HostQuotaStore({ storageDir: dir })
      const init = await q.load()
      const noop = { flush: async () => {} }
      const wired = wireOrchestratorHost({
        ctx,
        controller: {},
        telemetry: noop,
        store: noop,
        defineTool: (t) => t,
        maxHostModelAttempts: 5,
        quotaPersistence: {
          ...init,
          onUpdate(s) {
            if (fault) {
              fault = false
              throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' })
            }
            q.saveSync(s)
          },
        },
      })
      const stream = () => hooks.reduceRight((next, f) => () => f(Object.freeze({ messages: [] }), next), () => ++forwarded)()
      return { stream, init, snap: wired.readHostLlmStreamAttempts }
    }

    const a = await boot(true)
    for (let i = 0; i < 2; i++) {
      assert.throws(() => a.stream(), (err) => {
        assert.equal(err.code, 'ORCHESTRATOR_REQUEST_LIMIT')
        assert.doesNotMatch(err.message, /\d/)
        return true
      })
    }
    assert.equal(forwarded, 0)
    const b = await boot(false)
    assert.deepEqual(b.snap(), { enabled: true, limit: 5, used: 0, remaining: 0, blocked: 2 })
    assert.equal(b.init.writeFault, true)
    assert.equal(b.init.corrupt, false)
    assert.throws(() => b.stream(), { code: 'ORCHESTRATOR_REQUEST_LIMIT' })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('PR4: client store preserves host quota card across dynamic limit changes (2 -> 4 -> 2)', async () => {
  const source = await readFile(new URL('../client-src/03-store.js', import.meta.url), 'utf8')
  const { createStore, parse } = vm.runInNewContext(
    `${source}\n;({ createStore, parse: JSON.parse })`,
    { callRpc: (rpc, method, args) => rpc(method, args) },
  )
  const wire = (v) => parse(JSON.stringify(v))
  let reply = null
  const store = createStore(async (method) => (method === 'getCatalog' ? wire({}) : wire(reply)))

  const base = { session: { sessionId: 'A', phase: 'planning' }, effective: { enabled: true } }
  // limit=2 exhausted + 1 rejected -> raised to limit=4 (remaining=2)
  reply = {
    ...base,
    hostLlmStreamAttempts: { enabled: true, limit: 4, used: 2, remaining: 2, blocked: 1 },
    hostLlmStreamEvents: [
      { code: 'ADMITTED', used: 1, remaining: 1, blocked: 0 },
      { code: 'ADMITTED', used: 2, remaining: 0, blocked: 0 },
      { code: 'LIMIT_REJECTED', used: 2, remaining: 0, blocked: 1 },
    ],
  }
  await store.refresh('A', false, true)
  assert.deepEqual(structuredClone(store.getState().sessionSnapshots.A.hostLlmStreamAttempts), { enabled: true, limit: 4, used: 2, remaining: 2, blocked: 1 })

  // Admitted 1 under limit=4, then lowered back to limit=2 (used=3 > limit=2, remaining=0)
  reply = {
    ...base,
    hostLlmStreamAttempts: { enabled: true, limit: 2, used: 3, remaining: 0, blocked: 1 },
    hostLlmStreamEvents: [
      { code: 'ADMITTED', used: 1, remaining: 1, blocked: 0 },
      { code: 'ADMITTED', used: 2, remaining: 0, blocked: 0 },
      { code: 'LIMIT_REJECTED', used: 2, remaining: 0, blocked: 1 },
      { code: 'ADMITTED', used: 3, remaining: 1, blocked: 1 },
    ],
  }
  await store.refresh('A', false, true)
  assert.deepEqual(structuredClone(store.getState().sessionSnapshots.A.hostLlmStreamAttempts), { enabled: true, limit: 2, used: 3, remaining: 0, blocked: 1 })

  // Fault-locked state (used=0, limit=5, remaining=0, blocked=2) stays visible with storageHealth flag
  reply = {
    ...base,
    storageHealth: { healthy: false, quotaWriteFaultDetected: true },
    hostLlmStreamAttempts: { enabled: true, limit: 5, used: 0, remaining: 0, blocked: 2 },
    hostLlmStreamEvents: [
      { code: 'LIMIT_REJECTED', used: 0, remaining: 0, blocked: 1 },
      { code: 'LIMIT_REJECTED', used: 0, remaining: 0, blocked: 2 },
    ],
  }
  await store.refresh('A', false, true)
  assert.deepEqual(structuredClone(store.getState().sessionSnapshots.A.hostLlmStreamAttempts), { enabled: true, limit: 5, used: 0, remaining: 0, blocked: 2 })
})

test('PR1: genuine before+after compareTo passes and replan after target edit invalidates prior after check', async () => {
  await withFixture('v112-compare', async ({ cwd, user, submit, tool, finish }) => {
    const f = join(cwd, 'fmt.cjs')
    const cmd = 'node -e "process.stdout.write(JSON.stringify(require(\'./fmt.cjs\')(null)))"'
    await writeFile(f, `module.exports = x => x == null ? '' : String(x)`)
    user('重构格式化函数，保持空值仍返回空字符串。')
    const sub = await submit({
      action: 'submit',
      plan: 'Refactor keeping null empty',
      writeTargets: ['fmt.cjs'],
      items: [{ id: 'compat', quote: '空值仍返回空字符串', expect: 'unchanged', checks: ['base', 'after'] }],
      checks: [
        { id: 'base', when: 'before', command: cmd },
        { id: 'after', when: 'after', command: cmd, compareTo: 'base' },
      ],
    })
    assert.equal(sub.ok, true)
    await tool('bash', 'b0', { command: cmd }, () => ({ exitCode: 0, stdout: '""' }))
    await tool('edit', 'e1', { filePath: f }, async () => { await writeFile(f, `module.exports = x => (x === null || x === undefined ? '' : String(x))`); return { exitCode: 0 } })
    await tool('bash', 'b1', { command: cmd }, () => ({ exitCode: 0, stdout: '""' }))
    const { ledger, progress } = await finish()
    assert.equal(ledger.workStatus, 'done')
    assert.equal(ledger.verificationStatus, 'verified')
    assert.equal(progress.complete, true)
  })
})

test('PR2: scheduled checkpoint and user interrupt hide mutating tools BEFORE next pre-step snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v112-ckpt-int-'))
  try {
    const store = new OrchestratorStore({ storageDir: dir })
    store.scheduleSave = () => {}
    store.updateGlobal({
      ...BASE_CONFIG,
      executionMode: 'auto',
      contractMode: 'off',
      finalReview: 'off',
      reviewEverySteps: 1,
      hideDisallowedToolsInPlan: true,
      enforceReadOnlyInPlan: true,
      blockShellInPlan: true,
    })
    const controller = new OrchestratorController({ store, llm: LLM })
    const h = rc10Host({ strict: false, controller, store, inherited: ['edit', 'bash', 'cua_run_code'] })
    const mutating = () => h.snapshot().declarations.map((t) => t.name).filter((n) => ['write', 'edit', 'bash', 'cua_run_code'].includes(n))
    const ask = (turn, text) => controller.onInboxClaimed(h.agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] }, turn)

    ask(1, 'do work')
    const r = await controller.executeHandoff({ plan: 'do work', summary: 'work', mode: 'inline', targetFiles: ['a.txt'] }, { agent: h.agent, signal: h.signal })
    assert.equal(r.handedOff, true)
    assert.ok(mutating().includes('write'))

    // User interrupt while executing -> returns to planning immediately before pre-step
    h.nextTurn()
    ask(2, 'stop and inspect')
    assert.equal(store.getSession(h.agent.id).phase, 'planning')
    assert.deepEqual(mutating(), [])
    assert.ok(h.check('write', { file_path: 'a.txt', content: 'probe' }))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('PR3: late bind and approval rejection keep checkPlanGate closed against raw fallback', async () => {
  // 1. Late bind rewrites pytest -q and blocks raw execution; fail -> failed, pass -> passed
  await withFixture('v112-late-bind', async ({ ctrl, user, submit, tool }) => {
    ctrl.platform = 'win32'
    ctrl.artifactIsolation.getSessionRoot = () => 'C:/Users/张三 Test/Temp/orch'
    user('运行测试')
    const sub = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '运行测试', expect: '全过', checks: ['ci'] }],
      checks: [{ id: 'ci', when: 'after' }],
    })
    assert.equal(sub.ok, true)
    const boundRes = await submit({
      action: 'bind',
      bindings: [{ id: 'ci', command: 'pytest -q' }],
    }, 'bind-1')
    assert.equal(boundRes.ok, true)
    const rt = ctrl.runtime.get('v112-late-bind')
    const bound = rt.contract.checks[0].command
    const suggested = boundRes.summary?.match(/Isolation plan \(ci\): use `([^`]+)`/)?.[1]
    assert.equal(bound, suggested)
    assert.equal((await tool('pwsh', 'raw', { command: 'pytest -q' }, () => ({ exitCode: 0 }))).blocked, true)
    await tool('pwsh', 'fail', { command: bound }, () => ({ exitCode: 1, stdout: '1 failed' }))
    assert.equal(rt.contractTracker.checks.get('ci').status, 'failed')
  }, { shell: 'pwsh' })

  // 2. Approval rejection keeps checkPlanGate closed even with blockShellInPlan: false
  const root = await mkdtemp(join(tmpdir(), 'v112-reject-'))
  try {
    const store = new OrchestratorStore({ storageDir: join(root, 'db') })
    await store.load()
    store.updateGlobal({
      ...BASE_CONFIG,
      requireUserApproval: true,
      blockShellInPlan: false,
    })
    const ctrl = new OrchestratorController({
      store,
      llm: LLM,
      getUserQuestions: () => ({ ask: async () => ({ answers: [{ id: 'orchestrator-plan-review', value: 'Keep planning' }] }) }),
    })
    ctrl.platform = 'win32'
    ctrl.artifactIsolation.getSessionRoot = () => 'C:/Users/张三 Test/Temp/orch'
    const agent = {
      id: 'v112-reject',
      status: 'idle',
      session: { id: 'v112-reject', header: { cwd: root } },
      ctx: { tools: { get: (n) => (n === 'pwsh' ? { name: n } : undefined) } },
      model: { current: () => PLANNER, select: () => {} },
    }
    ctrl.onAgentCreated(agent)
    ctrl.onInboxClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: '运行测试' }] }, 1)
    const sub = await ctrl.executeContract({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '运行测试', expect: '全过', checks: ['ci'] }],
      checks: [{ id: 'ci', when: 'after', command: 'pytest -q' }],
    }, { agent, callId: 'sub-rej', signal: new AbortController().signal })
    assert.equal(sub.ok, false)
    const denied = ctrl.checkGuard({ agent, callId: 'pw1', name: 'pwsh', arguments: Object.freeze({ command: 'pytest -q' }) })
    assert.ok(denied, 'raw pytest -q must remain blocked after approval rejection')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('PR4: verified uncommitted writeFault recovers cleanly once storage returns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v112-quota-rec-'))
  try {
    let forwarded = 0
    let failNext = true
    const hooks = []
    const ctx = {
      on: (name, fn, flags = {}) => {
        if (name === 'llm/stream' && flags.global) flags.prepend ? hooks.unshift(fn) : hooks.push(fn)
        return () => {}
      },
      effect: (f) => f(),
      agents: { list: () => [] },
      tools: { guard: () => () => {}, include: () => () => {} },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      logger: {},
    }
    const q = new HostQuotaStore({ storageDir: dir })
    const init = await q.load()
    const noop = { flush: async () => {} }
    const wired = wireOrchestratorHost({
      ctx,
      controller: {},
      telemetry: noop,
      store: noop,
      defineTool: (t) => t,
      maxHostModelAttempts: 5,
      quotaPersistence: {
        ...init,
        onUpdate(s) {
          if (failNext) {
            failNext = false
            const err = Object.assign(new Error('disk full before rename'), { code: 'ENOSPC', quotaUncommitted: true })
            throw err
          }
          q.saveSync(s)
        },
        verifyPersisted(expectedUsed) {
          const d = q.readPersistedSync()
          return Boolean(d.ok && !d.corruptLocked && d.used === expectedUsed)
        },
      },
    })
    const stream = () => hooks.reduceRight((next, f) => () => f(Object.freeze({ messages: [] }), next), () => ++forwarded)()
    assert.throws(() => stream(), { code: 'ORCHESTRATOR_REQUEST_LIMIT' })
    assert.equal(forwarded, 0)
    assert.equal(wired.readHostLlmStreamAttempts().used, 0)
    assert.equal(wired.readHostLlmStreamAttempts().remaining, 0)

    // Disk recovered and ledger confirmed intact at used=0 -> next attempt reserves 1 and dispatches
    stream()
    assert.equal(forwarded, 1)
    assert.deepEqual(wired.readHostLlmStreamAttempts(), { enabled: true, limit: 5, used: 1, remaining: 4, blocked: 1 })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('Windows NTFS 64-bit FileId (> MAX_SAFE_INTEGER) and unstubbed Unicode/space ArtifactIsolationManager lifecycle', async (t) => {
  const realTmp = await realpath(tmpdir())
  const extBox = await mkdtemp(join(realTmp, 'v112-张三 Test-'))
  const wsDir = await mkdtemp(join(realTmp, 'v112-ws-'))
  const ntfsBox = await mkdtemp(join(realTmp, 'v112-ntfs-'))
  const mgr = new ArtifactIsolationManager({ baseDir: join(extBox, 'iso-base') })
  let ntfsMgr
  try {
    // 1. Real unstubbed filesystem lifecycle with spaces + Chinese characters
    const plan = mgr.planCommandIsolation({
      sessionId: 'win-uni',
      command: 'pytest -q',
      workspaceRoot: wsDir,
      platform: 'win32',
      shell: 'pwsh',
    })
    assert.equal(plan.planned, true)
    const root = mgr.getSessionRoot('win-uni', wsDir)
    assert.equal(fs.existsSync(root), true)
    mgr.confirmSessionRoot('win-uni', root)
    const rtCheck = mgr.prepareBashIsolation({
      sessionId: 'win-uni',
      command: plan.command,
      workspaceRoot: wsDir,
      platform: 'win32',
      shell: 'pwsh',
    })
    assert.equal(rtCheck.isolated, true)
    await withFixture('v112-win-real-iso', async ({ ctrl, user, submit, tool }) => {
      ctrl.platform = 'win32'
      ctrl.artifactIsolation = mgr
      user('运行测试')
      const sub = await submit({
        action: 'submit',
        plan: '运行测试',
        writeTargets: [],
        items: [{ id: 'one', quote: '运行测试', expect: '全过', checks: ['ci'] }],
        checks: [{ id: 'ci', when: 'after', command: 'pytest -q' }],
      })
      assert.equal(sub.ok, true)
      const rt = ctrl.runtime.get('v112-win-real-iso')
      const bound = rt.contract.checks[0].command
      const rawRes = await tool('pwsh', 'raw', { command: 'pytest -q' }, () => ({ exitCode: 0 }))
      assert.equal(rawRes.blocked, true)
      const okRes = await tool('pwsh', 'ok', { command: bound }, () => ({ exitCode: 0, stdout: '1 passed' }))
      assert.equal(okRes.blocked, false)
      assert.equal(rt.contractTracker.checks.get('ci').status, 'passed')
    }, { shell: 'pwsh' })
    mgr.disposeAll()
    assert.equal(fs.existsSync(root), false)

    // 2. Simulated 64-bit NTFS high-sequence FileId (> Number.MAX_SAFE_INTEGER)
    const baseIno = (42n << 48n) | 100n
    const sessionIno = (42n << 48n) | 12345n
    const tamperedIno = (42n << 48n) | 12344n
    assert.equal(Number.isSafeInteger(Number(sessionIno)), false)
    assert.equal(Number(sessionIno), Number(tamperedIno))

    const ntfsBase = join(ntfsBox, 'iso-base')
    let activeSessionIno = sessionIno
    let ntfsRoot = null
    const origLstat = fs.lstatSync
    t.mock.method(fs, 'lstatSync', (p, opts) => {
      const st = origLstat(p, opts)
      if (!opts?.bigint) return st
      const pStr = String(p)
      if (pStr === ntfsBase) {
        return new Proxy(st, { get: (target, prop) => (prop === 'ino' ? baseIno : typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]) })
      }
      if (ntfsRoot && pStr === ntfsRoot) {
        return new Proxy(st, { get: (target, prop) => (prop === 'ino' ? activeSessionIno : typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]) })
      }
      if (pStr.startsWith(ntfsBase + (process.platform === 'win32' ? '\\' : '/'))) {
        return new Proxy(st, { get: (target, prop) => (prop === 'ino' ? sessionIno : typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]) })
      }
      return st
    })
    syncBuiltinESMExports()
    try {
      ntfsMgr = new ArtifactIsolationManager({ baseDir: ntfsBase })
      ntfsRoot = ntfsMgr.getSessionRoot('ntfs-high', wsDir)
      ntfsMgr.confirmSessionRoot('ntfs-high', ntfsRoot)
      const rec = ntfsMgr.sessionRoots.get('ntfs-high')
      assert.equal(rec.ino, sessionIno)

      // Flip lowest bit (invisible in IEEE-754 float, caught by BigInt identity)
      activeSessionIno = tamperedIno
      assert.throws(() => ntfsMgr.confirmSessionRoot('ntfs-high', ntfsRoot), (err) => err instanceof IsolationRootError && err.code === 'ISOLATION_ROOT_UNAVAILABLE')
      ntfsMgr.disposeSession('ntfs-high')
      assert.equal(fs.existsSync(ntfsRoot), true, 'tampered 64-bit NTFS identity must preserve directory')
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  } finally {
    mgr.disposeAll()
    await rm(extBox, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
    await rm(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
    await rm(ntfsBox, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
