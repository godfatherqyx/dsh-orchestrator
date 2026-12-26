import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { OrchestratorStore } from '../src/storage.js'
import { ContractStore } from '../src/contract-store.js'
import { OrchestratorController } from '../src/state-machine.js'
import { assessCheckOutputHealth, EVIDENCE_STATUS, EvidenceTracker } from '../src/evidence.js'
import { handleOrchestratorCommand } from '../src/commands.js'
import { HostQuotaStore } from '../src/quota-store.js'
import { createSessionUsdReader, wireOrchestratorHost } from '../src/host-wiring.js'
import { createOrchestratorRemote } from '../src/remote.js'
import { TelemetryStore } from '../src/telemetry.js'
import { chmod, stat } from 'node:fs/promises'
import vm from 'node:vm'
import { rc10Host } from './helpers/rc10-host.mjs'

const PLANNER = { provider: 'local', model: 'planner' }
const EXECUTOR = { provider: 'local', model: 'executor' }
const LLM = { listProviders: () => [{ id: 'local' }], listModels: () => ['planner', 'executor', 'other', 'backup'].map((id) => ({ id })) }
const BASE_CONFIG = { defaultEnabled: true, executionMode: 'inline', contractMode: 'on', planner: PLANNER, executor: EXECUTOR }

function localNodeTest(cwd, name) {
  const { NODE_OPTIONS, NODE_TEST_CONTEXT, SIGNAL_113, ...env } = process.env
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
  ctrl.artifactIsolation.getSessionRoot = () => join(root, 'outside')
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
    ctrl.onToolPostExecute(exec, { output, isError: output.exitCode !== 0 })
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
      rt: ctrl.runtime.get(prefix),
    }
  }
  try {
    await run({ root, storageDir, cwd, store, contracts, ctrl, agent, event, user, submit, tool, finish })
  } finally {
    await Promise.all([store.flush(), contracts.flush()])
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
}

// ---------------------------------------------------------------------------
// Wave 1 (P1-1, P1-2, F-07, F-03): Evidence trustworthiness
// ---------------------------------------------------------------------------

for (const kind of ['valid', 'skipped', 'sub-default', 'sub-regression', 'sub-regression-root-ran']) {
  test(`handoff-evidence: ${kind}`, async () => {
    await withFixture(`handoff-${kind}`, async ({ cwd, user, submit, tool, finish }) => {
      const sub = kind.startsWith('sub-')
      const dir = sub ? join(cwd, 'api') : cwd
      const name = 'scope.test.cjs'
      const command = `node --test ${name}`
      const source = (value, skip) =>
        `require('node:test')('value', { skip: ${skip} }, () => ` +
        `require('node:assert/strict').equal(${value}, 2))`
      await writeFile(join(cwd, name), source(sub && kind !== 'sub-regression-root-ran' ? 3 : 2, kind === 'skipped'))
      if (sub) {
        await mkdir(dir)
        await writeFile(join(dir, name), source(2, false))
      }
      user('核对结果，仓库根目录也必须回归。')
      const repo = kind === 'sub-regression' || kind === 'sub-regression-root-ran'
      const r = await submit({
        action: 'submit',
        plan: '核对结果',
        writeTargets: [],
        items: [{ id: 'i', quote: '核对结果', expect: '通过', checks: ['c'] }],
        checks: [{ id: 'c', when: 'after', command, ...(repo ? { cwd: 'api' } : {}) }],
        ...(repo ? { verifyCommand: command } : {}),
      })
      assert.equal(r.ok, true, r.error)
      const rootResult = localNodeTest(cwd, name)
      assert.equal(rootResult.exitCode, sub && kind !== 'sub-regression-root-ran' ? 1 : 0)
      if (kind === 'skipped') assert.match(rootResult.stdout, /# skipped 1/)
      const run = await tool('bash', 'b1', { command, workdir: dir }, () => ({
        ...localNodeTest(dir, name), cwd: dir,
      }))
      assert.equal(run.blocked, false, run.reason)
      assert.equal(run.output.exitCode, 0)
      if (kind === 'sub-regression-root-ran') {
        const rootRun = await tool('bash', 'b2', { command, workdir: cwd }, () => ({
          ...localNodeTest(cwd, name), cwd,
        }))
        assert.equal(rootRun.blocked, false, rootRun.reason)
        assert.equal(rootRun.output.exitCode, 0)
      }
      const { ledger, progress } = await finish()
      assert.ok(ledger && progress)
      const expectPass = kind === 'valid' || kind === 'sub-regression-root-ran'
      assert.equal(ledger.verificationStatus === 'verified', expectPass)
      assert.equal(progress.complete, expectPass)
    })
  })
}

test('P1-1 T03/T04: mid-flight edit before test exit and post-receipt edit invalidate verification', async () => {
  for (const timing of ['during', 'after']) {
    await withFixture(`t03-${timing}`, async ({ cwd, user, submit, tool, finish }) => {
      const file = join(cwd, 'format.cjs')
      const testFile = 'compat.test.cjs'
      const command = `node --test ${testFile}`
      await writeFile(file, 'module.exports = 0')
      await writeFile(join(cwd, testFile), `const test=require('node:test'),a=require('node:assert/strict'),v=require('./format.cjs')
test('compat',async()=>{if(process.env.SIGNAL_113==='yes'){
  console.log('INPUT_LOADED_113');const until=Date.now()+5000
  while(require('node:fs').readFileSync('./format.cjs','utf8')!=='module.exports = 2'){
    if(Date.now()>until) throw Error('parent did not edit'); await new Promise(r=>setTimeout(r,5))
  }
} a.equal(v,1)})`)
      user('修复 format.cjs 使它导出数字 1，运行测试。')
      const sub = await submit({
        action: 'submit',
        plan: '修复导出值并运行测试',
        writeTargets: ['format.cjs'],
        items: [{ id: 'one', quote: '导出数字 1', expect: '导出 1', checks: ['ci'] }],
        checks: [{ id: 'ci', when: 'after', command }],
      })
      assert.equal(sub.ok, true, sub.error)
      const edit = await tool('edit', 'e1', { file_path: file, old_string: 'module.exports = 0', new_string: 'module.exports = 1' }, async () => {
        await writeFile(file, 'module.exports = 1')
        return { exitCode: 0 }
      })
      assert.equal(edit.blocked, false)
      const run = await tool('bash', 'b1', { command, workdir: cwd }, () => {
        if (timing !== 'during') return { ...localNodeTest(cwd, testFile), cwd }
        const { NODE_OPTIONS, NODE_TEST_CONTEXT, ...env } = process.env
        return new Promise((ok, no) => {
          const child = spawn(process.execPath, ['--test', '--test-reporter=tap', testFile], { cwd, env: { ...env, SIGNAL_113: 'yes' }, timeout: 10000 })
          let stdout = '', stderr = '', sent = false
          child.stdout.on('data', (s) => {
            stdout += s
            if (!sent && stdout.includes('INPUT_LOADED_113')) {
              sent = true
              writeFile(file, 'module.exports = 2').catch(no)
            }
          })
          child.stderr.on('data', (s) => { stderr += s })
          child.on('error', no)
          child.on('close', (exitCode) => (sent && exitCode === 0 ? ok({ exitCode, stdout, stderr, cwd }) : no(new Error(stdout + stderr))))
        })
      })
      assert.equal(run.output.exitCode, 0)
      if (timing === 'after') await writeFile(file, 'module.exports = 2')
      const { ledger, progress, rt } = await finish()
      assert.notEqual(ledger.verificationStatus, 'verified', `timing=${timing} must not verify stale code`)
      assert.notEqual(progress.complete, true)
      assert.equal(Boolean(rt?.contractTracker?.userEditConflict) || (ledger.riskIds || []).includes('user_edit_conflict') || (ledger.riskIds || []).includes('external_file_modified'), true)
      assert.equal(localNodeTest(cwd, testFile).exitCode, 1)
    })
  }
})

test('P1-1 T08/T09: inline non-contract edit after passing verify revokes pass, triggers smart review, and does not count first-pass', async () => {
  await withFixture('t08-inline', async ({ cwd, store, ctrl, agent, event, user, tool }) => {
    store.updateGlobal({ contractMode: 'off', finalReview: 'smart', executionMode: 'auto' })
    const file = join(cwd, 'a.js')
    await writeFile(file, 'export const v = 1\n')
    user('fix a.js')
    const h = await controllerHandoff(ctrl, agent, {
      mode: 'inline',
      summary: 'fix a.js',
      plan: '- edit a.js',
      targetFiles: ['a.js'],
      verifyCommand: 'node --test a.test.cjs',
    })
    assert.equal(h.handedOff, true)
    await tool('bash', 'b1', { command: 'node --test a.test.cjs', workdir: cwd }, () => ({ exitCode: 0, stdout: '# pass 1\n# fail 0\n', cwd }))
    assert.equal(ctrl.runtime.get('t08-inline').verifyEvidence.status, 'passed')

    // Mutate after passing verify
    const steered = []
    const origSteer = agent.steer
    agent.steer = (m) => { steered.push(m); return origSteer(m) }
    await tool('edit', 'e1', { file_path: file, old_string: '1', new_string: '2' }, () => ({ exitCode: 0 }))
    assert.equal(ctrl.runtime.get('t08-inline').verifyEvidence.status, 'stale')
    const evalRes = ctrl._evaluateSmartFinalReview(store.getEffective('t08-inline'), store.getSession('t08-inline'), ctrl.runtime.get('t08-inline'))
    assert.equal(evalRes.shouldReview, true)
    assert.ok(evalRes.reasons.includes('verify_stale'))
    await ctrl.onTurnStopping({ agent, turn: 1 })
    assert.equal(steered.length, 1, 'smart review must steer after post-pass edit')
    assert.equal(store.getSession('t08-inline').firstPassTurns || 0, 0)
  })
})

async function controllerHandoff(ctrl, agent, args) {
  return ctrl.executeHandoff(args, { agent, callId: 'h-1', signal: new AbortController().signal })
}

test('P1-1 F-08: sensitive-named writeTarget stays unread AND fails closed as input_unconfirmed', async () => {
  await withFixture('f08-secret', async ({ cwd, user, submit, tool, finish }) => {
    const file = join(cwd, 'secret-store.js')
    await writeFile(file, 'module.exports = { v: 1 }\n')
    user('update secret-store.js')
    const sub = await submit({
      action: 'submit',
      plan: 'update secret-store.js',
      writeTargets: ['secret-store.js'],
      items: [{ id: 'i1', quote: 'update', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node -e "process.exit(0)"' }],
    })
    assert.equal(sub.ok, true, sub.error)
    await tool('edit', 'e1', { file_path: file, old_string: '1', new_string: '2' }, async () => {
      await writeFile(file, 'module.exports = { v: 2 }\n')
      return { exitCode: 0 }
    })
    await tool('bash', 'b1', { command: 'node -e "process.exit(0)"', workdir: cwd }, () => ({ exitCode: 0, stdout: '', cwd }))
    await writeFile(file, 'module.exports = { v: 3 }\n')
    const { ledger, progress } = await finish()
    assert.notEqual(ledger.verificationStatus, 'verified')
    assert.notEqual(progress.complete, true)
  })
})

test('P1-2: unified test-runner output matrix (Node, pytest, Go, Cargo multi-suite, Jest, Mocha, silent exit 0, non-zero passed)', () => {
  const cases = [
    ['node skipped', { exitCode: 0, stdout: '# tests 1\n# suites 0\n# pass 0\n# fail 0\n# skipped 1\n' }, false, 'all_tests_skipped'],
    ['node passed', { exitCode: 0, stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n' }, true, 'exit_zero_clean'],
    ['pytest skipped', { exitCode: 0, stdout: '0 passed, 2 skipped in 0.12s' }, false, 'all_tests_skipped'],
    ['pytest empty', { exitCode: 0, stdout: 'collected 0 items\nno tests ran in 0.01s' }, false, 'empty_test_suite'],
    ['pytest mixed', { exitCode: 0, stdout: '2 passed, 1 skipped in 0.25s' }, true, 'exit_zero_clean'],
    ['go empty', { exitCode: 0, stdout: '?   example.com/pkg [no test files]\n' }, false, 'empty_test_suite'],
    ['go mixed', { exitCode: 0, stdout: '?   example.com/a [no test files]\nok  example.com/b 0.01s\n' }, true, 'exit_zero_clean'],
    ['cargo multi-suite valid', { exitCode: 0, stdout: 'running 2 tests\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n\nDoc-tests foo\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n' }, true, 'exit_zero_clean'],
    ['cargo all empty', { exitCode: 0, stdout: 'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n' }, false, 'empty_test_suite'],
    ['cargo all ignored', { exitCode: 0, stdout: 'running 2 tests\ntest result: ok. 0 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out\n' }, false, 'all_tests_skipped'],
    ['jest skipped', { exitCode: 0, stdout: 'Tests:       2 skipped, 2 total\n' }, false, 'all_tests_skipped'],
    ['jest passed', { exitCode: 0, stdout: 'Tests:       1 skipped, 2 passed, 3 total\n' }, true, 'exit_zero_clean'],
    ['mocha pending', { exitCode: 0, stdout: '  0 passing (3ms)\n  2 pending\n' }, false, 'all_tests_skipped'],
    ['mocha passed', { exitCode: 0, stdout: '  2 passing (5ms)\n  1 pending\n' }, true, 'exit_zero_clean'],
    ['silent exit 0', { exitCode: 0, stdout: '' }, true, 'exit_zero_clean'],
    ['nonzero with passed text', { exitCode: 1, stdout: '2 passed, 1 failed\n' }, false, 'exit_1'],
  ]
  for (const [label, output, expectedTrusted, expectedReason] of cases) {
    const res = assessCheckOutputHealth({ output })
    assert.equal(res.trusted, expectedTrusted, `${label}: trusted mismatch (${JSON.stringify(res)})`)
    assert.equal(res.reason, expectedReason, `${label}: reason mismatch (${JSON.stringify(res)})`)
  }
})

test('P2 F-07: assertion stdout "expected 200, got 401" followed by passing check does not pause as missing creds', async () => {
  await withFixture('f07-assert-401', async ({ cwd, user, submit, tool, finish }) => {
    const file = join(cwd, 'app.js')
    await writeFile(file, 'module.exports = 401\n')
    user('fix status code to 200')
    const sub = await submit({
      action: 'submit',
      plan: 'fix status',
      writeTargets: ['app.js'],
      items: [{ id: 'i1', quote: 'fix status', expect: '200', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node --test status.test.cjs' }],
    })
    assert.equal(sub.ok, true, sub.error)
    await tool('bash', 'b1', { command: 'node --test status.test.cjs', workdir: cwd }, () => ({
      exitCode: 1,
      stdout: 'AssertionError: expected 200, got 401\n',
      cwd,
    }))
    await tool('edit', 'e1', { file_path: file, old_string: '401', new_string: '200' }, async () => {
      await writeFile(file, 'module.exports = 200\n')
      return { exitCode: 0 }
    })
    await tool('bash', 'b2', { command: 'node --test status.test.cjs', workdir: cwd }, () => ({
      exitCode: 0,
      stdout: '# pass 1\n# fail 0\n',
      cwd,
    }))
    const { ledger, progress, rt } = await finish()
    assert.equal(rt.contractMissingCreds, false)
    assert.equal(ledger.verificationStatus, 'verified')
    assert.equal(progress.complete, true)
  })
})

test('P2 F-03: 3 shared items keep 5-key taskProgress and status reports honest verification scope', async () => {
  await withFixture('f03-scope', async ({ cwd, store, ctrl, agent, user, submit, tool, finish }) => {
    user('导出 CSV：保留中文列名，空值留空，JSON 不变')
    const sub = await submit({
      action: 'submit',
      plan: '导出 CSV',
      writeTargets: [],
      criteria: ['保留中文列名', '空值留空', 'JSON 不变'],
      verify: ['node --test csv.test.cjs'],
    })
    assert.equal(sub.ok, true, sub.error)
    await tool('bash', 'b1', { command: 'node --test csv.test.cjs', workdir: cwd }, () => ({
      exitCode: 0, stdout: '# pass 1\n# fail 0\n', cwd,
    }))
    const { progress } = await finish()
    assert.deepEqual(Object.keys(progress).sort(), ['complete', 'stage', 'total', 'v', 'verified'])
    assert.equal(progress.verified, 3)
    assert.equal(progress.total, 3)
    const status = await handleOrchestratorCommand({
      agent, rawInput: 'status', controller: ctrl, store, llm: LLM, canAccessSession: () => true,
    })
    assert.match(status.text, /Verification scope: 3 declared items share 1 passed check; requirement coverage not independently confirmed; no repo-wide regression configured\./)
  })
})

// ---------------------------------------------------------------------------
// Wave 2 (P1-3a, P1-3b, P1-5, Review §4): Approvals, 429 ownership, quota, lifecycle
// ---------------------------------------------------------------------------

test('P1-3a: late-bind approval rejects model change (A->B and A->B->A), Keep planning allows revised resubmit, and detail lists all checks', async () => {
  for (const mode of ['flip', 'roundtrip']) {
    await withFixture(`p13a-bind-${mode}`, async ({ store, ctrl, agent, user, submit }) => {
      store.updateGlobal({ requireUserApproval: true })
      const questions = []
      ctrl.getUserQuestions = () => ({
        async ask({ questions: [q] }) {
          questions.push(q)
          if (questions.length === 2) {
            await handleOrchestratorCommand({ agent, rawInput: 'executor local/other --custom', controller: ctrl, store, llm: LLM, canAccessSession: () => true })
            if (mode === 'roundtrip') {
              await handleOrchestratorCommand({ agent, rawInput: 'executor local/executor', controller: ctrl, store, llm: LLM, canAccessSession: () => true })
            }
          }
          return { answers: [{ id: q.id, selected: ['Approve'] }] }
        },
      })
      user('运行测试')
      const sub = await submit({
        action: 'submit',
        plan: '运行测试',
        writeTargets: [],
        items: [{ id: 'one', quote: '运行测试', expect: '通过', checks: ['ci'] }],
        checks: [{ id: 'ci', when: 'after' }],
      })
      assert.equal(sub.ok, true, sub.error)
      const bind = await submit({ action: 'bind', bindings: [{ id: 'ci', command: 'pytest -q' }] }, 'bind-1')
      assert.equal(bind.ok, false)
      assert.match(bind.error, /invalidated|expired/i)
      const boundCmd = ctrl.runtime.get(`p13a-bind-${mode}`).contract?.checks[0].command
      assert.equal(boundCmd, null)
    })
  }

  await withFixture('p13a-keep-planning', async ({ store, ctrl, user, submit }) => {
    store.updateGlobal({ requireUserApproval: true })
    const questions = []
    ctrl.getUserQuestions = () => ({
      async ask({ questions: [q] }) {
        questions.push(q)
        return { answers: [{ id: q.id, selected: [questions.length === 1 ? 'Keep planning' : 'Approve'] }] }
      },
    })
    user('运行测试')
    const first = await submit({
      action: 'submit',
      plan: '运行测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '运行测试', expect: '通过', checks: ['c1', 'c2'] }],
      checks: [
        { id: 'c1', when: 'after', command: 'pytest -q' },
        { id: 'c2', when: 'after', command: 'pytest -q tests', cwd: 'api' },
      ],
    }, 'sub-1')
    assert.equal(first.ok, false)
    assert.match(first.error, /keep planning/i)
    assert.match(questions[0].detail, /c1.*pytest -q/)
    assert.match(questions[0].detail, /c2.*api/)

    const second = await submit({
      action: 'submit',
      plan: '运行修订测试',
      writeTargets: [],
      items: [{ id: 'one', quote: '运行测试', expect: '通过', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'pytest -q tests' }],
    }, 'sub-2')
    assert.equal(second.ok, true, second.error)
    assert.equal(questions.length, 2)
  })
})

test('P1-3b: after 429 without fallback, new topic switches to planning while explicit continue resumes old task', async () => {
  for (const [msg, expectResume] of [['解释排序算法', false], ['继续', true]]) {
    await withFixture(`p13b-${expectResume ? 'resume' : 'new'}`, async ({ store, ctrl, agent, event, user, submit, finish }) => {
      store.updateGlobal({ executionMode: 'auto', fallbackExecutor: null })
      user('修正表头')
      const sub = await submit({
        action: 'submit',
        plan: '修正表头',
        writeTargets: [],
        items: [{ id: 'i1', quote: '修正表头', expect: 'ok', checks: ['c1'] }],
        checks: [{ id: 'c1', when: 'after', command: 'node -e "process.exit(0)"' }],
      })
      assert.equal(sub.ok, true, sub.error)
      assert.equal(store.getSession(`p13b-${expectResume ? 'resume' : 'new'}`).phase, 'executing')

      event('turn/end', { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '429' } } })
      assert.equal(ctrl.runtime.get(`p13b-${expectResume ? 'resume' : 'new'}`).awaitingExecutorResume, true)

      user(msg, 2)
      const s = store.getSession(`p13b-${expectResume ? 'resume' : 'new'}`)
      assert.equal(s.phase, expectResume ? 'executing' : 'planning')
      if (!expectResume) {
        assert.equal(ctrl.runtime.get(`p13b-new`).contract, null)
        assert.equal(s.history.some((e) => e.type === 'error_task_switch'), true)
      }
      await finish(2)
    })
  }
})

test('P1-5: unreadable quota ledger stays locked without replacing original file, and first fault keeps client card visible', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  for (const scenario of ['recover', 'unreadable']) {
    await withFixture(`p15-${scenario}`, async ({ root, store, contracts, ctrl }) => {
      const qDir = join(root, 'quota')
      await mkdir(qDir, { recursive: true })
      const telemetry = new TelemetryStore({ storageDir: join(root, 'db') })
      await telemetry.load()
      const q = new HostQuotaStore({ storageDir: qDir })
      const init = await q.load()
      const hooks = []
      const ctx = {
        on: (n, f, o = {}) => { if (n === 'llm/stream' && o.global) o.prepend ? hooks.unshift(f) : hooks.push(f); return () => {} },
        effect: (f) => f(),
        agents: { list: () => [] },
        tools: { guard: () => () => {}, include: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        logger: {},
      }
      const wired = wireOrchestratorHost({
        ctx,
        controller: ctrl,
        store,
        telemetry,
        defineTool: (t) => t,
        maxHostModelAttempts: 2,
        quotaPersistence: {
          ...init,
          onUpdate: (s) => q.saveSync(s),
          verifyPersisted: (expected) => q.verifyTrustedUncommittedSync(expected),
          onRecover: () => { q.writeFault = false; q.writeFaultReason = null },
        },
      })
      let forwarded = 0
      const stream = () => {
        try { hooks.reduceRight((next, f) => () => f(Object.freeze({ messages: [] }), next), () => ++forwarded)(); return 'sent' }
        catch (e) { if (e.code !== 'ORCHESTRATOR_REQUEST_LIMIT') throw e; return 'blocked' }
      }
      const remote = createOrchestratorRemote({ store, telemetry, contracts, controller: ctrl, llm: LLM, quotaStore: q, isOwnerCaller: () => true })
      const source = await readFile(new URL('../client-src/03-store.js', import.meta.url), 'utf8')
      const { createStore, parse } = vm.runInNewContext(`${source}\n;({createStore,parse:JSON.parse})`, { callRpc: (rpc, method, args) => rpc(method, args) })
      const observe = async () => {
        const state = await remote.getState(`p15-${scenario}`)
        const reply = { ...state, hostLlmStreamAttempts: wired.readHostLlmStreamAttempts(), hostLlmStreamEvents: wired.readHostLlmStreamEvents() }
        const client = createStore(async (method) => parse(JSON.stringify(method === 'getCatalog' ? {} : reply)))
        await client.refresh(`p15-${scenario}`, false, true)
        return {
          flag: state.storageHealth.quotaWriteFaultDetected,
          card: client.getState().sessionSnapshots[`p15-${scenario}`]?.hostLlmStreamAttempts ?? null,
        }
      }

      assert.equal(stream(), 'sent')
      assert.equal(forwarded, 1)
      const before = await stat(q.filePath)
      try {
        if (scenario === 'unreadable') await chmod(q.filePath, 0)
        await chmod(qDir, 0o500)
        assert.equal(stream(), 'blocked')
        const first = await observe()
        assert.equal(first.flag, true, 'first write failure must expose quotaWriteFaultDetected immediately')
        assert.ok(first.card, 'client quota card must stay visible on first write failure')
        assert.equal(first.card.used, 1)
        assert.equal(first.card.remaining, 0)

        await chmod(qDir, 0o700)
        if (scenario === 'unreadable') {
          assert.equal(stream(), 'blocked')
          assert.equal(stream(), 'blocked')
          assert.equal(forwarded, 1)
          const after = await stat(q.filePath)
          assert.equal(after.ino, before.ino, 'unreadable ledger file must NOT be replaced')
        } else {
          assert.equal(stream(), 'sent')
          assert.equal(forwarded, 2)
        }
      } finally {
        await chmod(qDir, 0o700)
        await chmod(q.filePath, 0o600)
      }
    })
  }
})

test('Review §4: scheduled checkpoint on errored step triggers fallbackExecutor, and post-compact final review hides tools before pre-step', async () => {
  const dir1 = await mkdtemp(join(tmpdir(), 'v113-cp-'))
  const dir2 = await mkdtemp(join(tmpdir(), 'v113-compact-'))
  try {
    // 1. Checkpoint on step 3 with NO assistant/message (upstream 429) must switch to backup executor
    const store1 = new OrchestratorStore({ storageDir: dir1 })
    store1.scheduleSave = () => {}
    store1.updateGlobal({
      ...BASE_CONFIG,
      contractMode: 'off',
      executionMode: 'auto',
      fallbackExecutor: { provider: 'local', model: 'backup' },
      reviewEverySteps: 3,
      finalReview: 'always',
    })
    const c1 = new OrchestratorController({ store: store1, llm: LLM })
    const h1 = rc10Host({ strict: false, controller: c1, store: store1, inherited: ['edit', 'bash', 'cua_run_code'] })
    c1.onInboxClaimed(h1.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix title' }] }, 1)
    await c1.executeHandoff({ plan: 'Fix title', targetFiles: ['title.js'], mode: 'inline' }, { agent: h1.agent, signal: h1.signal })
    for (let step = 2; step <= 4; step += 1) {
      await c1.onPreStep({ agent: h1.agent, step, signal: h1.signal, modelSelection: h1.agent.model.current() }, async () => ({ kind: 'enter', messages: [] }))
      h1.event('step/start', { step })
      if (step < 4) h1.event('assistant/message', { step, usage: { inputTokens: 2000 } })
      h1.event('step/end', { step })
    }
    h1.event('turn/end', { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '429 Too Many Requests' } } })
    assert.equal(store1.getSession(h1.agent.id).phase, 'executing')
    assert.equal(h1.agent.model.current().model, 'backup')
    assert.equal(h1.continuations.length, 1)

    // 2. Post-compaction final review hides disallowed tools BEFORE pre-step snapshot (both Planner and Reviewer)
    for (const reviewer of [null, { provider: 'local', model: 'other' }]) {
      const store2 = new OrchestratorStore({ storageDir: dir2 })
      store2.scheduleSave = () => {}
      store2.updateGlobal({
        ...BASE_CONFIG,
        contractMode: 'off',
        executionMode: 'auto',
        reviewer,
        finalReview: 'always',
        compactBeforePlannerTokens: 20000,
        enforceReadOnlyInPlan: true,
        hideDisallowedToolsInPlan: true,
        blockShellInPlan: true,
      })
      const c2 = new OrchestratorController({ store: store2, llm: LLM, getCompaction: () => ({ compactNow: async () => ({ shadowedTokenCount: 10000 }) }) })
      const h2 = rc10Host({ strict: false, controller: c2, store: store2, inherited: ['edit', 'bash', 'cua_run_code'] })
      c2.onInboxClaimed(h2.agent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix title' }] }, 1)
      await c2.executeHandoff({ plan: 'Fix title', targetFiles: ['title.js'], mode: 'inline' }, { agent: h2.agent, signal: h2.signal })
      h2.event('assistant/message', { usage: { inputTokens: 21000, outputTokens: 50 } })
      await c2.onTurnStopping({ agent: h2.agent, turn: 1 })
      await c2.onAgentStatus(h2.agent, 'idle')
      const visible = h2.snapshot().declarations.map((t) => t.name).filter((n) => ['write', 'edit', 'bash', 'cua_run_code'].includes(n))
      assert.deepEqual(visible, [], `post-compact ${reviewer ? 'reviewer' : 'planner'} snapshot must hide mutating/shell/CUA tools`)
    }
  } finally {
    await rm(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
    await rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

// ---------------------------------------------------------------------------
// Wave 3 (P1-4a, P1-4b): Cumulative budget & honest unpriced savings
// ---------------------------------------------------------------------------

test('P1-4a: cumulative session USD budget never drops after 1,000-step or 100-session pruning, and legacy truncated history fails closed', async () => {
  await withFixture('p14a-budget', async ({ root, store, ctrl, user, submit }) => {
    const telemetry = new TelemetryStore({ storageDir: join(root, 'db') })
    await telemetry.load()
    store.setPricingOverride('local/heavy', { input: 2, output: 10, cacheRead: 2, cacheWrite: 2 })
    store.setPricingOverride('local/light', { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 })
    store.updateGlobal({ sessionBudgetUsd: 5 })
    ctrl.getSessionUsd = createSessionUsdReader({ telemetry, store })

    // 200 heavy steps: 200 * (20k*2 + 1k*10) / 1e6 = $10.00
    for (let i = 1; i <= 200; i += 1) {
      telemetry.recordSessionEvent({ id: 'p14a-budget' }, {
        type: 'assistant/message',
        data: { turn: 1, step: i, message: { source: { provider: 'local', model: 'heavy' } }, usage: { inputTokens: 20000, outputTokens: 1000 } },
      }, 'planner')
    }
    assert.equal(ctrl.getSessionUsd.readExact('p14a-budget').usdDecimal, '10')

    // 1,000 light steps: 1,000 * (5k*0.1 + 1k*0.2) / 1e6 = $0.70 -> total $10.70 (must NOT drop to $0.70!)
    for (let i = 201; i <= 1200; i += 1) {
      telemetry.recordSessionEvent({ id: 'p14a-budget' }, {
        type: 'assistant/message',
        data: { turn: 1, step: i, message: { source: { provider: 'local', model: 'light' } }, usage: { inputTokens: 5000, outputTokens: 1000 } },
      }, 'executor')
    }
    const exact = ctrl.getSessionUsd.readExact('p14a-budget')
    assert.equal(exact.ok, true)
    assert.equal(exact.usdDecimal, '10.7')

    user('small fix')
    const denied = await submit({
      action: 'submit',
      plan: 'small fix',
      writeTargets: [],
      items: [{ id: 'i1', quote: 'fix', expect: 'ok', checks: ['c1'] }],
      checks: [{ id: 'c1', when: 'after', command: 'node -e "process.exit(0)"' }],
    })
    assert.equal(denied.ok, false)
    assert.match(denied.error, /USD budget cap reached/i)

    // Cold reload preserves cumulative total without double-counting
    await telemetry.flush()
    const t2 = new TelemetryStore({ storageDir: join(root, 'db') })
    await t2.load()
    const reader2 = createSessionUsdReader({ telemetry: t2, store })
    assert.equal(reader2.readExact('p14a-budget').usdDecimal, '10.7')

    // >100 sessions pruning archives parent/child usage without losing spend
    const tSmall = new TelemetryStore({ storageDir: join(root, 'db-small'), maxSessions: 2, maxStepsPerSession: 5 })
    await tSmall.load()
    tSmall.recordSessionEvent({ id: 'parent-1' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'local', model: 'heavy' } }, usage: { inputTokens: 100000, outputTokens: 0 } } }, 'planner')
    tSmall.recordSessionEvent({ id: 'child-1' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'local', model: 'heavy' } }, usage: { inputTokens: 100000, outputTokens: 0 } } }, 'executor', null, { parentSessionId: 'parent-1' })
    tSmall.recordSessionEvent({ id: 'other-1' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'local', model: 'light' } }, usage: { inputTokens: 1000, outputTokens: 0 } } }, 'planner')
    tSmall.recordSessionEvent({ id: 'other-2' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: { provider: 'local', model: 'light' } }, usage: { inputTokens: 1000, outputTokens: 0 } } }, 'planner')
    const rSmall = createSessionUsdReader({ telemetry: tSmall, store })
    assert.equal(rSmall.readExact('parent-1').usdDecimal, '0.4')

    // Pre-upgrade legacy truncated file (len === maxStepsPerSession, no prunedBuckets/prunedStepCount) fails closed
    const legacyDir = join(root, 'db-legacy')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'telemetry.json'), JSON.stringify({
      version: 1,
      sessions: {
        'legacy-s': {
          updatedAt: Date.now(),
          steps: Array.from({ length: 5 }, (_, i) => ({ ts: i + 1, turn: 1, step: i + 1, provider: 'local', model: 'light', role: 'planner', uncachedInput: 1000, cacheRead: 0, cacheWrite: 0, billedInput: 1000, output: 0 })),
        },
      },
    }), 'utf8')
    const tLeg = new TelemetryStore({ storageDir: legacyDir, maxStepsPerSession: 5 })
    await tLeg.load()
    const rLeg = createSessionUsdReader({ telemetry: tLeg, store })
    assert.equal(rLeg.readExact('legacy-s').ok, false)
    assert.equal(rLeg.readExact('legacy-s').error, 'cumulative_history_incomplete')
  })
})

test('P1-4b: unpriced steps withhold net savings (savedUsd/savedPct = null) and report priced coverage; explicit free model computes savings', async () => {
  await withFixture('p14b-pricing', async ({ root, store, ctrl }) => {
    const telemetry = new TelemetryStore({ storageDir: join(root, 'db') })
    await telemetry.load()
    const s = store.ensureSession('p14b-pricing')
    Object.assign(s, { enabled: true, entered: true, planner: { provider: 'local', model: 'plan-test' }, executor: { provider: 'local', model: 'exec-test' }, totalHandoffs: 1, completedTurns: 1, firstPassTurns: 1 })
    const rates = (n) => ({ input: n, output: n, cacheRead: n, cacheWrite: n })
    store.setPricingOverride('local/plan-test', rates(1))
    telemetry.recordSessionEvent({ id: 'p14b-pricing' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { source: s.planner }, usage: { inputTokens: 10000, outputTokens: 1000 } } }, 'planner', s.planner)
    telemetry.recordSessionEvent({ id: 'p14b-pricing' }, { type: 'assistant/message', data: { turn: 1, step: 2, message: { source: s.executor }, usage: { inputTokens: 10000, outputTokens: 1000 } } }, 'executor', s.executor)
    const remote = createOrchestratorRemote({ store, telemetry, controller: ctrl, llm: LLM })

    // Unpriced executor -> known floor $0.011, net savings withheld (null), pricedSessionCount 0, 1/2 steps priced
    const unpriced = (await remote.getState()).impact
    assert.equal(unpriced.actualUsd, 0.011)
    assert.equal(unpriced.savedUsd, null)
    assert.equal(unpriced.savedPct, null)
    assert.equal(unpriced.pricedSessionCount, 0)
    assert.equal(unpriced.pricedStepCount, 1)
    assert.equal(unpriced.totalStepCount, 2)
    assert.equal(unpriced.hasUnpricedSteps, true)
    assert.deepEqual(unpriced.unpricedModels, ['local/exec-test'])

    // Explicitly free executor ($0) -> fully priced, valid savings computed
    store.setPricingOverride('local/exec-test', rates(0))
    const free = (await remote.getState()).impact
    assert.equal(free.actualUsd, 0.011)
    assert.equal(free.savedUsd, 0.011)
    assert.equal(free.savedPct, 0.5)
    assert.equal(free.pricedSessionCount, 1)
    assert.equal(free.pricedStepCount, 2)
    assert.equal(free.hasUnpricedSteps, false)
  })
})

// ---------------------------------------------------------------------------
// Wave 4 (P1-6): Worker batch attribution & late settlement isolation
// ---------------------------------------------------------------------------

test('P1-6: single verified worker skips unnecessary smart review; history never masks unverified worker; late settlement stays isolated', async () => {
  await withFixture('p16-workers', async ({ cwd, store, ctrl, agent, user }) => {
    store.updateGlobal({ contractMode: 'off', executionMode: 'isolated', finalReview: 'smart' })
    const makeSubagents = (nextIdRef, resolvers) => ({
      getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : null),
      startActivation: async () => {
        const id = nextIdRef.current
        return { childId: id, name: id, result: new Promise((res) => { resolvers[id] = res }) }
      },
      sendMessage: async () => ({ messageId: 'm1' }),
      interruptByUser: async () => ({ accepted: true }),
    })
    const nextId = { current: 'w-pass-1' }
    const resolvers = {}
    ctrl.getSubagents = () => makeSubagents(nextId, resolvers)

    // Turn 1: single worker with in-bounds edit + trusted verify passed -> NO isolated_unverified_edits
    user('task 1', 1)
    const h1 = await ctrl.executeHandoff({
      mode: 'isolated', summary: 'edit a.js', plan: 'edit a.js', targetFiles: ['a.js'], verifyCommand: 'node --test a.test.cjs',
    }, { agent, callId: 'hw1', signal: new AbortController().signal })
    assert.equal(h1.handedOff, true)
    const child1 = { id: 'w-pass-1', header: { parentSession: 'p16-workers', origin: 'subagent' } }
    ctrl.onChildSessionEvent(child1, { type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ file_path: join(cwd, 'a.js') }) } }, 'p16-workers')
    ctrl.onChildSessionEvent(child1, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'node --test a.test.cjs' }) } }, 'p16-workers')
    ctrl.onToolPostExecute({ agent: { id: 'w-pass-1' }, callId: 'b1' }, { output: { exitCode: 0, stdout: '# pass 1\n# fail 0\n' }, isError: false })
    ctrl.onChildSessionEvent(child1, { type: 'tool/result', data: { callId: 'b1', isError: false } }, 'p16-workers')
    resolvers['w-pass-1']({ stopReason: 'completed' })
    await new Promise((r) => setImmediate(r))
    const ev1 = ctrl._evaluateSmartFinalReview(store.getEffective('p16-workers'), store.getSession('p16-workers'), ctrl.runtime.get('p16-workers'), 'p16-workers')
    assert.equal(ev1.shouldReview, false, `verified single worker must not trigger smart review, got ${JSON.stringify(ev1)}`)

    // Turn 2: earlier passed worker MUST NOT mask new unverified worker in current batch
    user('task 2', 2)
    nextId.current = 'w-unv-2'
    const h2 = await ctrl.executeHandoff({
      mode: 'isolated', summary: 'edit b.js', plan: 'edit b.js', targetFiles: ['b.js'], verifyCommand: 'node --test b.test.cjs',
    }, { agent, callId: 'hw2', signal: new AbortController().signal })
    assert.equal(h2.handedOff, true)
    const child2 = { id: 'w-unv-2', header: { parentSession: 'p16-workers', origin: 'subagent' } }
    ctrl.onChildSessionEvent(child2, { type: 'tool/call', data: { callId: 'e2', name: 'edit', arguments: JSON.stringify({ file_path: join(cwd, 'b.js') }) } }, 'p16-workers')
    resolvers['w-unv-2']({ stopReason: 'completed' })
    await new Promise((r) => setImmediate(r))
    const ev2 = ctrl._evaluateSmartFinalReview(store.getEffective('p16-workers'), store.getSession('p16-workers'), ctrl.runtime.get('p16-workers'), 'p16-workers')
    assert.equal(ev2.shouldReview, true)
    assert.ok(ev2.reasons.includes('isolated_unverified_edits'))
    assert.equal(ctrl.runtime.get('p16-workers').lastUnverifiedWorkerDetails[0].workerId, 'w-unv-2')

    // Turn 3: late worker settling after new user message claimed (F-11) stays in lateSettledWorkers and does not corrupt new turn
    user('task 3', 3)
    nextId.current = 'w-late-3'
    await ctrl.executeHandoff({
      mode: 'isolated', summary: 'edit c.js', plan: 'edit c.js', targetFiles: ['c.js'], verifyCommand: 'node --test c.test.cjs',
    }, { agent, callId: 'hw3', signal: new AbortController().signal })
    user('new unrelated question', 4)
    resolvers['w-late-3']({ stopReason: 'error' })
    await new Promise((r) => setImmediate(r))
    const rt4 = ctrl.runtime.get('p16-workers')
    assert.equal(rt4.isolatedWorkerHadFailureInTurn, false, 'late worker from turn 3 must not taint turn 4')
    assert.equal(rt4.lateSettledWorkers.length, 1)
    assert.equal(rt4.lateSettledWorkers[0].workerId, 'w-late-3')
    assert.equal(ctrl.getSnapshot('p16-workers').session.lateSettledWorkers.length, 1)
  })
})
