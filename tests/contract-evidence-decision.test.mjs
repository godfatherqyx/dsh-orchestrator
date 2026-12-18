import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyContractBind, applyContractReview, resolveContractOwner, validateContractSubmit } from '../src/contract.js'
import { ContractStore } from '../src/contract-store.js'
import { decide, evaluateContractRisks, evaluateContractSpin } from '../src/decision.js'
import { computeSafeInputDigests, digestsEqual, EVIDENCE_STATUS, EvidenceTracker } from '../src/evidence.js'
import { outsideLink } from './helpers/outside-link.mjs'

test('P0-3 Contract validation, owner selection, bind, and review revision checks', () => {
  const bad = validateContractSubmit({
    plan: 'Add entry',
    items: [{ id: 'i1', quote: 'nonexistent phrase in user text', expect: 'works', checks: ['c1'] }],
    checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
  }, { userText: 'Add a new SDK entry and keep old calls' })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => e.code === 'UNGROUNDED_QUOTE'))

  // >8 items must be rejected with OVER_LIMIT, never truncated
  const overItems = Array.from({ length: 9 }, (_, idx) => ({
    id: `i${idx}`,
    quote: 'SDK entry',
    expect: 'ok',
    checks: ['c1'],
  }))
  const overRes = validateContractSubmit({
    plan: 'Many items',
    items: overItems,
    checks: [{ id: 'c1', when: 'after', command: 'npm test' }],
  }, { userText: 'Add a new SDK entry' })
  assert.equal(overRes.ok, false)
  assert.ok(overRes.errors.some((e) => e.code === 'OVER_LIMIT'))

  const good = validateContractSubmit({
    plan: 'Update src/a.js',
    writeTargets: ['src/a.js'],
    items: [{ id: 'i1', quote: 'SDK entry', expect: 'works', checks: ['c1'] }],
    checks: [{ id: 'c1', when: 'after' }],
    review: 'required',
  }, { userText: 'Add a new SDK entry' })
  assert.equal(good.ok, true)

  // Owner selection: empty targets -> inline; 1 read target -> self; 1 unread target -> inline
  assert.equal(resolveContractOwner({ writeTargets: [], readFiles: new Set(['src/a.js']) }).owner, 'inline')
  assert.equal(resolveContractOwner({ writeTargets: ['src/a.js'], readFiles: new Set(['src/a.js']) }).owner, 'self')
  assert.equal(resolveContractOwner({ writeTargets: ['src/a.js'], readFiles: new Set() }).owner, 'inline')
  assert.equal(resolveContractOwner({ writeTargets: ['src/a.js'], readFiles: new Set(['src/a.js']), isSupplementOnly: true }).owner, 'inline')

  // Bind: only executor, cannot overwrite already-bound or set status
  const bindFailStatus = applyContractBind(good.contract, { checkId: 'c1', command: 'npm test', status: 'passed' }, { callerRole: 'executor' })
  assert.equal(bindFailStatus.ok, false)
  const bindOk = applyContractBind(good.contract, { checkId: 'c1', command: 'npm test' }, { callerRole: 'executor', taskId: good.contract.taskId, contractRev: good.contract.contractRev })
  assert.equal(bindOk.ok, true)
  assert.equal(bindOk.contract.checks[0].bound, true)

  // Review: must match exact workRev
  const revStale = applyContractReview(bindOk.contract, { verdict: 'approved' }, { callerRole: 'reviewer', taskId: bindOk.contract.taskId, contractRev: 1, workRev: 99 })
  assert.equal(revStale.ok, false)
  const revOk = applyContractReview(bindOk.contract, { verdict: 'approved' }, { callerRole: 'reviewer', taskId: bindOk.contract.taskId, contractRev: 1, workRev: 0 })
  assert.equal(revOk.ok, true)
})

test('P0-3 EvidenceTracker & safe digests: equal-length tamper, empty suite, wrong artifact, secret/symlink skip', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ev-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.js'), 'export const v = "1";\n', 'utf8')
    await writeFile(join(dir, '.env'), 'SECRET=top\n', 'utf8')
    const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-outside-'))
    await writeFile(join(outsideDir, 'leak.txt'), 'secret\n', 'utf8')
    await outsideLink(t, join(outsideDir, 'leak.txt'), join(dir, 'src/escape.txt'))

    const d1 = await computeSafeInputDigests(dir, ['src/a.js', '.env', 'src/escape.txt'])
    assert.equal(d1.ok, false)
    assert.deepEqual(d1.skippedSecrets, ['.env'])
    assert.ok(d1.unconfirmedReasons.includes('symlink_escape:src/escape.txt'))
    assert.equal(Object.hasOwn(d1.digests, 'src/escape.txt'), false)
    assert.ok(d1.digests['src/a.js'])

    // Equal-length silent edit must change digest
    await writeFile(join(dir, 'src/a.js'), 'export const v = "2";\n', 'utf8')
    const d2 = await computeSafeInputDigests(dir, ['src/a.js'])
    assert.equal(d2.ok, true)
    assert.equal(digestsEqual({ 'src/a.js': d1.digests['src/a.js'] }, d2.digests), false)

    await rm(outsideDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })

    // EvidenceTracker lifecycle
    const tracker = new EvidenceTracker({
      items: [{ id: 'i1', checks: ['c_empty', 'c_art'] }],
      checks: [
        { id: 'c_empty', when: 'after', command: 'pytest' },
        { id: 'c_art', when: 'after', command: 'node check.mjs', artifact: 'P1' },
      ],
    })
    tracker.artifactDigests.set('P1', 'sha-p1-real')

    tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 0, callId: 'call-1', checkId: 'c_empty', workRev: 0 })
    const rEmpty = tracker.recordCallResult({
      sessionId: 's1', generation: 1, wave: 0, callId: 'call-1', checkId: 'c_empty', currentWorkRev: 0,
      result: { output: { exitCode: 0, stdout: 'collected 0 items' } },
    })
    assert.equal(rEmpty.status, EVIDENCE_STATUS.UNKNOWN)

    // Duplicate callId ignored
    const rDup = tracker.recordCallResult({
      sessionId: 's1', generation: 1, wave: 0, callId: 'call-1', checkId: 'c_empty', currentWorkRev: 0,
      result: { output: { exitCode: 0, stdout: '1 passed' } },
    })
    assert.equal(rDup.ignored, true)

    // Wrong package artifact digest fails
    tracker.recordCallStart({ sessionId: 's1', generation: 1, wave: 0, callId: 'call-2', checkId: 'c_art', workRev: 0 })
    const rWrongArt = tracker.recordCallResult({
      sessionId: 's1', generation: 1, wave: 0, callId: 'call-2', checkId: 'c_art', currentWorkRev: 0,
      artifactDigest: 'sha-p0-wrong',
      result: { output: { exitCode: 0, stdout: 'ok' } },
    })
    assert.equal(rWrongArt.status, EVIDENCE_STATUS.FAILED)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P0-3 decide(): 10-priority waterfall, resolved risks, and 6+6 spin thresholds', () => {
  // Priority 1: userEditConflict -> pause
  assert.equal(decide({ userEditConflict: true, inFlightCalls: 1 }).action, 'pause')
  // Priority 2: inFlightCalls -> wait_or_block
  assert.equal(decide({ inFlightCalls: 1, missingCredentials: true }).action, 'wait_or_block')
  // Priority 3: missingCredentials -> pause_env (not planner!)
  assert.equal(decide({ missingCredentials: true }).action, 'pause_env')
  // Priority 3b: transientInfraError -> infra_recover
  assert.equal(decide({ transientInfraError: true }).action, 'infra_recover')
  // Priority 4: outOfBounds -> freeze_and_escalate
  assert.equal(decide({ outOfBounds: true }).action, 'freeze_and_escalate')
  // Priority 5: failed check + localFix quota -> executor_local_fix
  assert.equal(decide({
    owner: 'inline',
    checks: [{ id: 'c1', status: EVIDENCE_STATUS.FAILED, command: 'npm test' }],
    itemStates: [{ id: 'i1', status: EVIDENCE_STATUS.FAILED }],
  }).action, 'executor_local_fix')
  // Priority 6: stale/missing check -> executor_supplement_checks to SAME owner
  assert.equal(decide({
    owner: 'inline',
    checks: [{ id: 'c1', status: EVIDENCE_STATUS.STALE, command: 'npm test' }],
    itemStates: [{ id: 'i1', status: EVIDENCE_STATUS.STALE }],
  }).action, 'executor_supplement_checks')
  // Priority 7: exhausted localFix -> planner_adjudicate
  assert.equal(decide({
    owner: 'inline',
    remainingActions: { localFix: 0, supplementBatch: 0, adjudicate: 1 },
    checks: [{ id: 'c1', status: EVIDENCE_STATUS.FAILED, command: 'npm test' }],
    itemStates: [{ id: 'i1', status: EVIDENCE_STATUS.FAILED }],
  }).action, 'planner_adjudicate')
  // Priority 8: unverifiable / exhausted -> settle_partial
  assert.equal(decide({
    owner: 'inline',
    remainingActions: { localFix: 0, supplementBatch: 0, adjudicate: 0 },
    checks: [{ id: 'c1', status: EVIDENCE_STATUS.UNKNOWN, command: null }],
    itemStates: [{ id: 'i1', status: EVIDENCE_STATUS.UNKNOWN }],
  }).action, 'settle_partial')
  // Priority 9: dedicated reviewer unavailable -> pause_awaiting_reviewer
  assert.equal(decide({
    checks: [{ id: 'c1', status: EVIDENCE_STATUS.PASSED, command: 'npm test' }],
    itemStates: [{ id: 'i1', status: EVIDENCE_STATUS.PASSED }],
    contractReviewHint: 'required',
    dedicatedReviewerConfigured: true,
    dedicatedReviewerAvailable: false,
  }).action, 'pause_awaiting_reviewer')
  // Priority 10: all passed & no review needed -> deliver_done
  assert.equal(decide({
    owner: 'inline',
    checks: [{ id: 'c1', status: EVIDENCE_STATUS.PASSED, command: 'npm test' }],
    itemStates: [{ id: 'i1', status: EVIDENCE_STATUS.PASSED }],
    regressionStatus: EVIDENCE_STATUS.PASSED,
  }).action, 'deliver_done')

  // Resolved risks do not stay unresolved
  const risks = evaluateContractRisks({ searchZeroMatch: true, preFixReproTurnedGreen: true, recoveredTransientError: true })
  assert.equal(risks.unresolved.length, 0)
  assert.equal(risks.resolved.length, 3)

  // Spin 6+6
  assert.equal(evaluateContractSpin({ stepsWithoutProgress: 6 }).state, 'nudge')
  assert.equal(evaluateContractSpin({ stepsWithoutProgress: 12 }).state, 'escalate')
  assert.equal(evaluateContractSpin({ stepsWithoutProgress: 12, waitingOnLongCheck: true }).state, 'ok')
})

test('P0-3 ContractStore: atomic persistence, beginAction/settleAction idempotency, corrupt backup, newer-version guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cstore-'))
  try {
    const store = new ContractStore({ storageDir: dir, logger: { warn() {} } })
    await store.saveSession('s1', {
      taskId: 't1',
      contractRev: 1,
      workRev: 0,
      owner: 'inline',
      items: [{ id: 'i1', status: 'pending' }],
      checks: [{ id: 'c1', status: 'missing' }],
    })
    const b1 = await store.beginAction('s1', 'act-1', 'supplementBatch', 'grp-1')
    assert.equal(b1.ok, true)
    assert.equal(b1.record.remainingActions.supplementBatch, 0)
    assert.equal(b1.record.pendingActionId, 'act-1')

    // Cannot begin second action while act-1 is pending
    const b2 = await store.beginAction('s1', 'act-2', 'localFix')
    assert.equal(b2.ok, false)

    // Idempotent settle
    const s1 = await store.settleAction('s1', 'act-1', { workStatus: 'done' })
    assert.equal(s1.ok, true)
    assert.equal(s1.idempotent, false)
    const s2 = await store.settleAction('s1', 'act-1', { workStatus: 'ignored' })
    assert.equal(s2.idempotent, true)
    assert.equal(s2.record.workStatus, 'done')

    // Newer schemaVersion refuses overwrite
    await mkdir(join(dir, 'contracts'), { recursive: true })
    await writeFile(join(dir, 'contracts/s_new.json'), JSON.stringify({ schemaVersion: 99, taskId: 'future' }), 'utf8')
    const loadedNew = await store.loadSession('s_new')
    assert.equal(loadedNew._newerVersion, true)
    assert.equal(await store.saveSession('s_new', { taskId: 'overwrite' }), false)

    // Corrupt file backed up
    await writeFile(join(dir, 'contracts/s_bad.json'), '{not-json', 'utf8')
    const loadedBad = await store.loadSession('s_bad')
    assert.equal(loadedBad, null)
    assert.equal(store.isReadOnlyProtected('s_bad'), true)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
