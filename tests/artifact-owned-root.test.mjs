// Run in its own test process. Disposal is observed, never forwarded here.
// RC15 #4 and RC16 #5 exercise real cleanup in a separate, unmodified suite.
import assert from 'node:assert/strict'
import child from 'node:child_process'
import { createHash } from 'node:crypto'
import dgram from 'node:dgram'
import dns from 'node:dns'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const stat = fs.lstatSync, real = fs.realpathSync
const save = (path, text) => fs.writeFileSync(path, text, { flag: 'wx', mode: 0o600 })

// Do not traverse a link. Include the identity and bytes of each target via
// its own ordinary path, including the displaced roots and sibling sentinels.
function snapshot(path) {
  const s = stat(path, { bigint: true })
  const id = [s.dev, s.ino, s.mode, s.nlink, real(path)]
  if (s.isSymbolicLink()) return [...id, 'link', fs.readlinkSync(path)]
  if (s.isDirectory()) return [...id, fs.readdirSync(path).sort().map(k => [k, snapshot(join(path, k))])]
  assert.ok(s.isFile() && s.nlink === 1n)
  return [...id, createHash('sha256').update(fs.readFileSync(path)).digest('hex')]
}

test('Owned-root disposal requires a real direct child and intact identity; interception only', async t => {
  const attempts = [], faults = [], rows = []
  let allowed, readFault, faultHits = 0
  // Count first. A thrown error alone would be swallowed by disposeSession.
  const block = name => () => { faults.push(name); throw Error('Unexpected ' + name) }
  for (const op of ['rm', 'unlink', 'rmdir']) {
    t.mock.method(fs, op, block(op))
    t.mock.method(fs.promises, op, block('promise ' + op))
    if (op !== 'rm') t.mock.method(fs, op + 'Sync', block(op + 'Sync'))
  }
  t.mock.method(fs, 'rmSync', (path, options) => {
    attempts.push([path, options])
    if (!allowed || path !== allowed) block('off-target removal')()
  })
  for (const op of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    t.mock.method(child, op, block(op))
  }
  t.mock.method(net.Socket.prototype, 'connect', block('network'))
  t.mock.method(net.Server.prototype, 'listen', block('listen'))
  t.mock.method(dgram, 'createSocket', block('UDP'))
  for (const api of [dns, dns.promises]) {
    for (const op of ['lookup', 'lookupService', 'resolve', 'reverse']) t.mock.method(api, op, block(op))
  }
  t.mock.method(globalThis, 'fetch', block('fetch'))
  t.mock.method(fs, 'lstatSync', (path, ...opts) => {
    if (readFault && readFault === path) { ++faultHits; throw Error('simulated unavailable identity') }
    return stat(path, ...opts)
  })
  syncBuiltinESMExports()
  try {
    assert.equal((await import('node:fs')).rmSync, fs.rmSync)
    assert.equal((await import('node:fs/promises')).rm, fs.promises.rm)
    const { ArtifactIsolationManager } = await import('../src/artifact-isolation.js')
    const parent = real(tmpdir()), box = fs.mkdtempSync(join(parent, 'owned-check-'))
    assert.equal(dirname(real(box)), parent)
    const base = join(box, 'sessions'), neighbor = join(box, 'sessions-peer')
    const mgr = new ArtifactIsolationManager({ baseDir: base })
    assert.equal(mgr.baseDir, base)
    fs.mkdirSync(neighbor); save(join(neighbor, 'keep'), 'sibling')
    const allocate = key => {
      const path = mgr.getSessionRoot(key), rec = mgr.sessionRoots.get(key)
      const s = stat(path)
      assert.ok(s.isDirectory() && !s.isSymbolicLink())
      assert.equal(dirname(path), base); assert.equal(real(path), path)
      assert.deepEqual(rec, { root: path, realRoot: path, dev: s.dev, ino: s.ino })
      save(join(path, 'keep'), key)
      return path
    }
    function check(label, key, expected, all = false) {
      assert.deepEqual(faults, []); assert.equal(attempts.length, 0)
      const before = snapshot(box)
      allowed = expected
      if (all) mgr.disposeAll()
      else mgr.disposeSession(key)
      allowed = undefined
      assert.deepEqual(faults, [], label)
      assert.deepEqual(attempts, expected ? [[expected, { recursive: true, force: true }]] : [], label)
      assert.equal(mgr.sessionRoots.has(key), false)
      assert.deepEqual(snapshot(box), before, label)
      rows.push([label, attempts.length]); attempts.length = 0
    }

    const prefix = 's'.repeat(48), aKey = prefix + 'a', bKey = prefix + 'b'
    const clock = t.mock.method(Date, 'now', () => 1730000000000)
    const a = allocate(aKey), b = allocate(bKey)
    clock.mock.restore()
    assert.notEqual(a, b); assert.notEqual(stat(a).ino, stat(b).ino)
    check('owned', aKey, a)
    assert.equal(mgr.sessionRoots.get(bKey).root, b)
    check('consumed', aKey); check('unknown', 'unknown')

    for (const key of ['link', 'replacement', 'missing']) {
      const path = allocate(key), moved = join(base, key + '-displaced')
      const rec = mgr.sessionRoots.get(key), s = stat(path)
      assert.equal(real(base), base); assert.equal(dirname(moved), base)
      assert.equal(dirname(path), base); assert.equal(real(path), path); assert.equal(path, rec.realRoot)
      if (process.getuid) assert.equal(s.uid, process.getuid())
      assert.ok(s.isDirectory() && !s.isSymbolicLink() && s.dev === rec.dev && s.ino === rec.ino)
      assert.equal(stat(moved, { throwIfNoEntry: false }), undefined)
      fs.renameSync(path, moved)
      assert.equal(stat(moved).ino, rec.ino); assert.equal(real(moved), moved)
      assert.equal(stat(path, { throwIfNoEntry: false }), undefined)
      if (key === 'link') {
        assert.equal(real(b), b); assert.equal(dirname(b), base)
        fs.symlinkSync(b, path, process.platform === 'win32' ? 'junction' : 'dir')
        assert.ok(stat(path).isSymbolicLink()); assert.equal(real(path), b)
      } else if (key === 'replacement') {
        fs.mkdirSync(path); save(join(path, 'keep'), 'replacement')
        assert.notEqual(stat(path).ino, rec.ino)
      }
      check(key, key)
    }

    // Vary one recorded field at a time, without changing any actual target.
    for (const key of ['dev','ino','realRoot','unreadable']) {
      const path = allocate(key), rec = mgr.sessionRoots.get(key)
      if (key === 'unreadable') readFault = path
      else rec[key] = key === 'realRoot' ? b : -1
      check(key, key); readFault = undefined
    }
    assert.equal(faultHits, 1)

    // Synthetic records isolate the final parent check: realpath, dev and
    // ino all agree. These are not paths returned by getSessionRoot.
    const peer = join(neighbor, 'child'), nested = join(a, 'deeper'), file = join(base, 'file')
    fs.mkdirSync(peer); fs.mkdirSync(nested); save(file, 'not a directory')
    for (const [key, path] of [['file',file],['samePrefix',peer],['parent',base],['nested',nested]]) {
      const s = stat(path)
      assert.equal(real(path), path); assert.equal(s.isDirectory(), key !== 'file')
      mgr.sessionRoots.set(key, { root: path, realRoot: path, dev: s.dev, ino: s.ino })
      check(key, key)
    }
    assert.deepEqual([...mgr.sessionRoots.keys()], [bKey])
    check('disposeAll', bKey, b, true); check('empty', bKey, undefined, true)
    assert.equal(mgr.sessionRoots.size, 0)
    assert.deepEqual(faults, [])
    t.diagnostic(JSON.stringify({ rows, faultHits, faults, forwarded: 0, snapshots: rows.length }))
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    assert.deepEqual(faults, [])
  }
})
