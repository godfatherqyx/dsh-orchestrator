import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { MAX_CONTRACT_ITEMS } from './contract.js'
import { isSensitivePath } from './evidence.js'

const MAX_FILE = 1024 * 1024
const MAX_TOTAL = 4 * MAX_FILE
const unavailable = Object.freeze({ ok: false })
// Neither the ledger nor a serialized/forged token can confer approval.
const snapshots = new WeakMap()

function requireEvidence(condition) {
  if (!condition) throw new Error('Unconfirmed review file')
}

function reviewItems(contract) {
  requireEvidence(Array.isArray(contract.items) && contract.items.length <= MAX_CONTRACT_ITEMS)
  return contract.items.filter(item => item.verifyBy === 'reviewer' && item.deliverAt != null && item.deliverAt !== '')
}

// Match the exact submitted file, not a path inferred from a parent, glob or tool argument.
function checkPath(rel, targets) {
  requireEvidence(typeof rel === 'string' && rel.length <= 4096 && targets.includes(rel))
  const parts = rel.split('/')
  requireEvidence(parts.length <= 32)
  for (const part of parts) {
    requireEvidence(part && part === part.trim() && !part.startsWith('.') && !part.endsWith('.')
      && !/[\x00-\x1f\x7f\\:*?"<>|]/.test(part) && !isSensitivePath(part)
      && !/(?:^|[-_.])(?:auth|passwords?|passwd|tokens?|api[-_]?key|private[-_]?key|id_ecdsa|id_dsa)(?:[-_.]|$)|\.(?:p12|pfx|jks|kdbx)$/i.test(part))
  }
}

function directoryId(path) {
  const st = lstatSync(path, { bigint: true })
  requireEvidence(st.isDirectory() && st.ino > 0n)
  return `${st.dev}:${st.ino}`
}

function fileId(st) {
  requireEvidence(st.isFile() && st.ino > 0n && st.nlink === 1n && st.size >= 0n && st.size <= BigInt(MAX_FILE))
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

// Walk just the named ancestors. Never enumerate the workspace or follow an entry link.
function inspect(root, rel) {
  const parts = rel.split('/')
  const name = parts.pop()
  let dir = root
  const chain = [directoryId(dir)]
  for (const part of parts) {
    dir = join(dir, part)
    chain.push(directoryId(dir))
  }
  const path = join(dir, name)
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  const id = st ? fileId(st) : null
  requireEvidence(st ? realpathSync(path) === path : realpathSync(dir) === dir)
  return { path, id, chain: chain.join('/'), size: st ? Number(st.size) : 0 }
}

function verifyPath(root, rel, expected) {
  const current = inspect(root, rel)
  requireEvidence(expected.chain === current.chain && expected.id === current.id)
}

function digestFile(root, rel, file) {
  verifyPath(root, rel, file)
  const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = () => {
      requireEvidence(fileId(fstatSync(fd, { bigint: true })) === file.id)
      verifyPath(root, rel, file)
    }
    check()
    const bytes = Buffer.alloc(file.size)
    for (let n = 0; n < bytes.length;) {
      const count = readSync(fd, bytes, n, bytes.length - n, n)
      requireEvidence(count > 0)
      n += count
    }
    check()
    return createHash('sha256').update(bytes).digest('hex')
  } finally {
    closeSync(fd)
  }
}

function collect(workspaceRoot, contract, paths, allowMissing) {
  requireEvidence(Array.isArray(contract.writeTargets) && paths.size > 0 && paths.size <= MAX_CONTRACT_ITEMS)
  for (const rel of paths) checkPath(rel, contract.writeTargets)
  requireEvidence(constants.O_NOFOLLOW && constants.O_NONBLOCK && isAbsolute(workspaceRoot))
  const supplied = resolve(workspaceRoot)
  const root = realpathSync(supplied)
  // macOS has system aliases for /tmp and /var. Never silently accept a redirected project.
  requireEvidence(root === supplied || (process.platform === 'darwin'
    && /^\/(?:tmp|var)\//.test(supplied) && root === `/private${supplied}`))
  const rootId = directoryId(root)
  const files = new Map()
  let total = 0
  for (const rel of paths) {
    const file = inspect(root, rel)
    total += file.size
    requireEvidence((allowMissing || file.id !== null) && total <= MAX_TOTAL)
    files.set(rel, file)
  }
  for (const [rel, file] of files) {
    file.digest = file.id === null ? 'ENOENT' : digestFile(root, rel, file)
  }
  for (const [rel, file] of files) verifyPath(root, rel, file)
  requireEvidence(realpathSync(supplied) === root && directoryId(root) === rootId)
  return { root, rootId, files }
}

// Legacy check inputs only: absence is an input state, never proof of review or deletion.
export function readReviewDigests(workspaceRoot, contract, relPaths) {
  try {
    requireEvidence(Array.isArray(relPaths) && relPaths.length <= MAX_CONTRACT_ITEMS)
    const allowed = new Set(reviewItems(contract).map(item => item.deliverAt))
    const paths = new Set(relPaths)
    for (const rel of paths) requireEvidence(allowed.has(rel))
    if (!paths.size) return new Map()
    const { files } = collect(workspaceRoot, contract, paths, true)
    return new Map([...files].map(([rel, file]) => [rel, file.digest]))
  } catch {
    return null
  }
}

// null = no file obligation. An unavailable proof must never compare equal, even to itself.
export function captureReviewFiles(workspaceRoot, contract) {
  try {
    const items = reviewItems(contract)
    if (!items.length) return null
    const { taskId, sessionId, generation, contractRev, workRev } = contract
    requireEvidence(typeof taskId === 'string' && taskId.length && (sessionId == null || typeof sessionId === 'string')
      && Number.isSafeInteger(generation) && generation > 0 && Number.isSafeInteger(contractRev) && contractRev > 0
      && Number.isSafeInteger(workRev) && workRev >= 0)
    const binding = JSON.stringify(items.map(item => [item.id, item.deliverAt]))
    const state = collect(workspaceRoot, contract, new Set(items.map(item => item.deliverAt)), false)
    const token = Object.freeze({ ok: true })
    snapshots.set(token, { ...state, taskId, sessionId, generation, contractRev, workRev, binding })
    return token
  } catch {
    return unavailable
  }
}

function sameTask(a, b) {
  return !!a && !!b && a.taskId === b.taskId && a.sessionId === b.sessionId && a.root === b.root && a.rootId === b.rootId
}

export function sameReviewFiles(previous, current) {
  if (previous === null) return current === null
  const a = snapshots.get(previous), b = snapshots.get(current)
  if (!sameTask(a, b) || a.generation !== b.generation || a.contractRev !== b.contractRev
    || a.workRev !== b.workRev || a.binding !== b.binding || a.files.size !== b.files.size) return false
  for (const [rel, before] of a.files) {
    const after = b.files.get(rel)
    if (!after || before.id !== after.id || before.chain !== after.chain || before.digest !== after.digest) return false
  }
  return true
}

// Issue IDs do not identify paths. Preserve every old obligation and require some actual
// byte change among those files. Bind it to the successful post-return writes when
// provided by the runtime. This only permits another review, never approval.
export function reviewFilesReworked(previous, current, writtenPaths) {
  if (previous === null) return current === null || snapshots.has(current)
  if (writtenPaths !== undefined && !(writtenPaths instanceof Set)) return false
  const a = snapshots.get(previous), b = snapshots.get(current)
  if (!sameTask(a, b) || b.workRev < a.workRev) return false
  const revised = b.generation > a.generation && b.contractRev > a.contractRev
  const edited = b.generation === a.generation && b.contractRev === a.contractRev && b.workRev > a.workRev
  if (!revised && !edited) return false
  let changed = false
  for (const [rel, before] of a.files) {
    const after = b.files.get(rel)
    if (!after) return false
    if (after.digest !== before.digest && (writtenPaths === undefined || writtenPaths.has(rel))) changed = true
  }
  return changed
}
