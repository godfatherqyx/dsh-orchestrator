import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkPlanDrift, needsCheckBinding, prepareCheckPlan } from '../src/check-plan.js'
import { DEFAULT_GLOBAL_CONFIG, normalizeContractMode, OrchestratorStore } from '../src/storage.js'
import { detectRequestedArtifacts, evaluateRequestedDeliverables, scanFilesystemArtifactDigests as scan } from '../src/artifact-isolation.js'
import { decide } from '../src/decision.js'

const reporters = ['json', 'text', 'lcov']
function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'check-scope-')))
  const manifest = { scripts: { test: 'jest --runInBand --coverage' }, jest: {
    coverageReporters: reporters, coverageThreshold: { global: { branches: 85 } },
  } }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const c = { checks: [{ id: 'test', when: 'after', command: 'npm test' }], writeTargets: ['src.js'] }
  const agent = { id: 'local', cwd: dir }
  const plan = userText => prepareCheckPlan(c, { workspaceRoot: dir, userText, sessionId: agent.id })
  function expectRejected(userText) {
    const before = readdirSync(dir)
    assert.throws(() => plan(userText), { message: 'incompatible check scope' })
    assert.equal(c.checks[0].command, 'npm test')
    assert.deepEqual(readdirSync(dir), before)
  }
  return { dir, manifest, c, agent, plan, expectRejected }
}

test('Off remains the default for an omitted mode, including a new store', () => {
  assert.equal(DEFAULT_GLOBAL_CONFIG.contractMode, 'off')
  assert.equal(normalizeContractMode(undefined), 'off')
  assert.equal(new OrchestratorStore({ storageDir: project().dir }).getEffective('local').contractMode, 'off')
})

test('Explicit command or argument constraints are distinct from source, report and threshold restrictions', () => {
  const { plan, expectRejected, c } = project()
  for (const text of [
    'Use npm test verbatim.', 'Run exactly “npm test”.', "Keep 'npm test' unchanged.",
    'Do not modify the original test command.', 'Don’t rewrite this command.', 'Run it WITHOUT additional arguments.',
    'Never append any extra flags.', 'No command-line options.', 'Run `npm test` as written.',
    'No changes to the test command.', 'Use it without adding command-line arguments.', 'The command must not be altered.',
    '只运行 npm test。', '请按原样执行测试命令。', '请勿改写这条命令。', '禁止追加任何参数。',
    'npm test 必须保持不变。', '不要附加额外的选项。', '不能修改测试命令。',
    '命令不得修改。', '不要给 `npm test` 加任何命令行参数。', '原封不动地执行 npm test。',
  ]) {
    assert.throws(() => plan(text), /new user authorization/, text)
    assert.equal(c.checks[0].command, 'npm test')
  }
  for (const text of [
    'Run npm test. Do not change source code or thresholds.', 'Save only coverage/coverage-final.json.',
    'Keep the data file as written. Run the full suite.', '保持阈值不变，禁止修改源代码。',
    '原样保留输入文件。运行 npm test。', '仅交付这份覆盖率报告：coverage/coverage-final.json。',
  ]) {
    if (process.platform === 'win32') expectRejected(text)
    else assert.equal(plan(text).originalCommand, 'npm test', text)
  }
})

test('Command constraints tolerate local punctuation and whitespace, not other objects or sentence breaks', () => {
  const { plan, expectRejected, c } = project()
  for (const text of [
    'Run exactly: `npm test`.', 'Use only：\n“npm test”', 'Run only\t—\t‘npm test’.',
    'Use exactly:\n- `npm test`', 'Run exactly: the command: npm test.', 'Run verbatim (npm test).',
    'Do not change: the test command.', 'Do not append: any extra flags.', 'Run `npm test` — as written.',
    'The command: must not be changed.', 'Run npm test — verbatim.', '只运行：npm test。',
    '原样执行 ：「npm test」。', '请勿修改：测试命令。', '请勿在 `npm test` 后追加任何参数。',
    '不要 在【npm test】之后，追加 任何 命令行参数。', '不得在原命令后附加选项。', '禁止给 npm test 额外添加：参数。',
  ]) {
    assert.throws(() => plan(text), /new user authorization/, text)
    assert.equal(c.checks[0].command, 'npm test')
  }
  for (const text of [
    'Keep the file exactly. `npm test` is the usual check.', 'Use only: local tests; npm test is available.',
    'Run npm test: exactly one input must be changed.', 'Do not change: source code or thresholds. Run npm test.',
    'Run npm test — unchanged thresholds are required.', '运行 npm test，不能修改源代码或阈值。',
    '运行 npm test：必须原样保留输入。', '请勿改动。命令示例：npm test。',
    '请原样执行。npm test 是建议。', '只运行：本地测试；npm test 可用。', '阈值：保持不变。运行 npm test。',
    '请勿在报告后追加任何参数说明。运行 npm test。', 'Save only: coverage/coverage-final.json.',
  ]) {
    if (process.platform === 'win32') expectRejected(text)
    else assert.equal(plan(text).originalCommand, 'npm test', text)
  }
})

test('The complete postmodifier distinguishes literal commands from counts and threshold constraints', () => {
  const { plan, expectRejected, c } = project()
  for (const separator of [' ', ', ', ': ', ' — ', '，\n']) {
    for (const phrase of ['as written', 'exactly as written', 'exactly as given', 'exactly as provided',
      'exactly as-is', 'verbatim', 'unchanged', 'exactly']) {
      const text = 'Run `npm test`' + separator + phrase + '.'
      assert.throws(() => plan(text), /new user authorization/, text)
      assert.equal(c.checks[0].command, 'npm test')
    }
    for (const limit of ['exactly one report is needed.', 'exactly one data file may be changed.',
      'unchanged thresholds are required.', 'keep the source exactly as written.']) {
      const text = 'Run `npm test`' + separator + limit
      if (process.platform === 'win32') expectRejected(text)
      else assert.equal(plan(text).originalCommand, 'npm test', text)
    }
  }
  for (const text of ['The command must be exactly as written.', 'Use npm test, exactly as given and report the result.',
    'Run npm test unchanged and stop.', 'Keep the command line: exactly as provided.']) {
    assert.throws(() => plan(text), /new user authorization/, text)
  }
})

test('Isolate all, scope to the single reporter, or keep original reporters; never modify thresholds', () => {
  const { dir, plan, manifest, expectRejected } = project()
  const intents = ['Run tests', 'Save only coverage/coverage-final.json', 'Save the coverage report']
  if (process.platform === 'win32') {
    for (const intent of intents) expectRejected(intent)
    return
  }
  const [isolated, exact, wide] = intents.map(plan)
  assert.equal(new Set([isolated.outputRoot, exact.outputRoot, wide.outputRoot]).size, 3)
  for (const p of [isolated, exact, wide]) {
    assert.equal(realpathSync(p.outputRoot), p.outputRoot)
    assert.equal(dirname(p.outputRoot), realpathSync(tmpdir()))
    assert.equal(dirname(p.cacheDirectory), p.outputRoot)
    assert.notEqual(p.outputRoot, dir)
    assert.equal(p.coverageThreshold, JSON.stringify(manifest.jest.coverageThreshold))
    assert.equal(p.script, manifest.scripts.test)
    assert.ok(p.command.startsWith('npm test -- ') && p.command.includes(p.cacheDirectory))
    assert.doesNotMatch(p.command, /threshold|testPath|onlyChanged|no-coverage/i)
  }
  assert.ok(isolated.command.includes(isolated.coverageDirectory))
  assert.deepEqual(exact.reporters, ['json', 'text'])
  assert.match(exact.command, /--coverageReporters=json/)
  assert.deepEqual(wide.reporters, reporters)
  assert.doesNotMatch(wide.command, /--coverageReporters/)
  assert.equal(exact.coverageDirectory, join(dir, 'coverage'))
  assert.equal(wide.coverageDirectory, exact.coverageDirectory)
})

test('Missing LCOV cannot pass a broad report plan, even if JSON is valid', async () => {
  const { dir, plan, expectRejected } = project(), userText = 'Save the coverage report in this project'
  // Windows rejects planning. Separately exercise the data-only validator on
  // that platform too, without inventing an approved command or a dispatch.
  if (process.platform === 'win32') expectRejected(userText)
  const broad = process.platform === 'win32' ? { coverageScope: 'dir', reporters } : plan(userText)
  const baseline = await scan(dir)
  mkdirSync(join(dir, 'coverage'))
  writeFileSync(join(dir, 'coverage/coverage-final.json'), JSON.stringify({ lines: { total: 2, covered: 2, pct: 100 } }))
  const result = evaluateRequestedDeliverables({ requested: detectRequestedArtifacts({ userText }), baseline, current: await scan(dir), plan: broad })
  assert.equal(result.state, 'violated')
  assert.ok(result.reasons.includes('missing_requested_deliverable'))
})

test('Late-bound safety, changed config, and outputs created after approval', () => {
  const { dir, c, agent, manifest, plan, expectRejected } = project()
  const pending = { ...c, checks: [{ id: 'test', when: 'after' }] }
  assert.equal(needsCheckBinding(pending, dir), true)
  assert.equal(prepareCheckPlan(pending, { workspaceRoot: dir }), null)
  if (process.platform === 'win32') {
    expectRejected('Save the coverage report')
    mkdirSync(join(dir, 'coverage'))
    writeFileSync(join(dir, 'coverage/user'), 'retained')
    expectRejected('Run tests')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, jest: {} }))
    expectRejected('Run tests')
    return
  }
  const p = plan('Save the coverage report')
  assert.equal(checkPlanDrift(p, agent, dir), null)
  mkdirSync(join(dir, 'coverage'))
  writeFileSync(join(dir, 'coverage/user'), 'retained')
  assert.equal(checkPlanDrift(p, agent, dir), 'output_conflict')
  assert.throws(() => plan('Save the coverage report'))
  const external = plan('Run tests')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, jest: {} }))
  assert.equal(checkPlanDrift(external, agent, dir), 'config_changed')
})

test('A real failed single-use run is not automatically redispatched or converted to a denial', () => {
  const snap = { checks: [{ id: 't', status: 'failed' }], remainingActions: { localFix: 1 } }
  assert.equal(decide(snap).action, 'executor_local_fix')
  const d = decide({ ...snap, singleUsePlanConsumed: true })
  assert.equal(d.action, 'settle_partial')
  assert.ok(d.reasonCodes.includes('confirmed_check_failure'))
})
