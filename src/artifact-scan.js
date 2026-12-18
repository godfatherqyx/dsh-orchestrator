import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, readlink } from 'node:fs/promises'
import { join } from 'node:path'

const object = value => value != null && typeof value === 'object' && !Array.isArray(value)
const count = n => Number.isSafeInteger(n) && n >= 0

// Accept a measured line summary or Istanbul's file map, not arbitrary JSON.
function hasCoverage(doc) {
  if (!object(doc)) return false
  const lines = doc.lines ?? doc.total?.lines
  if (lines) {
    return count(lines.total) && lines.total > 0 && count(lines.covered) && lines.covered <= lines.total &&
      Number.isFinite(lines.pct) && lines.pct >= 0 && lines.pct <= 100 &&
      Math.abs(lines.pct - 100 * lines.covered / lines.total) < 0.011
  }
  const entries = Object.entries(doc)
  let measured = false
  for (const [path, file] of entries) {
    if (!object(file) || !path || file.path !== path || !object(file.statementMap) || !object(file.s)) return false
    const ids = Object.keys(file.statementMap)
    if (ids.length !== Object.keys(file.s).length || !ids.every(id => count(file.s[id]))) return false
    if (ids.length) measured = true
  }
  return measured
}

function reportStatus(bytes) {
  try {
    const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return hasCoverage(doc) ? 'valid' : 'invalid_coverage_data'
  } catch {
    return 'invalid_coverage_json'
  }
}

// Discovery spans the workspace, irrespective of Git. Skip only root VCS metadata;
// external dependency links and other symlinks never grant traversal rights.
// Depth is not a completeness heuristic. An explicit budget is always observable.
export async function scanArtifactTree(root, pattern, options = {}) {
  const { maxDepth = Infinity, maxEntries = 50000, maxBytes = 64 * 1024 * 1024 } = options
  const digests = new Map(), kinds = new Map(), reports = new Map(), gaps = new Map(), links = new Map()
  let visited = 0, bytes = 0
  const queue = [{ rel: '', depth: 0 }]
  const result = () => ({ ok: !gaps.size, complete: !gaps.size, digests, kinds, reports, gaps, links, visited, bytes })
  if (!root) {
    gaps.set('', 'workspace_unavailable')
    return result()
  }
  async function inspectFile(path, rel) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = await handle.stat()
      if (!st.isFile()) return gaps.set(rel, 'type_changed')
      if (st.size > 20 * 1024 * 1024 || bytes + st.size > maxBytes) return gaps.set(rel, 'byte_limit')
      const buf = Buffer.alloc(st.size + 1)
      let n = 0
      while (n < buf.length) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, n)
        if (!bytesRead) break
        n += bytesRead
      }
      bytes += n
      if (n !== st.size || (await handle.stat()).mtimeMs !== st.mtimeMs) return gaps.set(rel, 'file_changed')
      const data = buf.subarray(0, n)
      digests.set(rel, createHash('sha256').update(data).digest('hex'))
      if (/\.json$/i.test(rel)) reports.set(rel, reportStatus(data))
    } finally {
      await handle.close()
    }
  }
  for (const { rel: prefix, depth } of queue) {
    if (depth > maxDepth) {
      gaps.set(prefix, 'depth_limit')
      continue
    }
    const dir = join(root, prefix)
    try {
      if (!(await lstat(dir)).isDirectory()) {
        gaps.set(prefix, 'directory_changed')
        continue
      }
      for await (const ent of await opendir(dir)) {
        if (++visited > maxEntries) {
          gaps.set('', 'entry_limit')
          return result()
        }
        if (!prefix && ent.name === '.git') continue
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name
        if (ent.isDirectory()) queue.push({ rel, depth: depth + 1 })
        if (!pattern.test(rel)) continue
        const kind = ent.isDirectory() ? 'directory' : ent.isFile() ? 'file' : ent.isSymbolicLink() ? 'link' : 'special'
        kinds.set(rel, kind)
        if (kind === 'directory') continue
        if (kind === 'link') {
          // A link is a leaf, never a report or a directory. Observe the link
          // text only; it grants no permission to inspect the external target.
          try { links.set(rel, await readlink(join(dir, ent.name))) } catch { gaps.set(rel, 'link_unreadable') }
          continue
        }
        if (kind !== 'file') {
          gaps.set(rel, 'unsupported_entry')
          continue
        }
        try { await inspectFile(join(dir, ent.name), rel) } catch { gaps.set(rel, 'file_unreadable') }
      }
    } catch {
      gaps.set(prefix, 'directory_unreadable')
    }
  }
  return result()
}
