import { rm } from 'node:fs/promises'

const dirStores = new Map()

export function trackDirStores(dir, stores = []) {
  if (!dir) return stores
  let set = dirStores.get(dir)
  if (!set) {
    set = new Set()
    dirStores.set(dir, set)
  }
  const list = Array.isArray(stores) ? stores : [stores]
  for (const item of list) {
    if (item) set.add(item)
  }
  return stores
}

export async function cleanupTempDir(dir, stores = []) {
  const tracked = dir && dirStores.has(dir) ? [...dirStores.get(dir)] : []
  if (dir) dirStores.delete(dir)
  const list = [...tracked, ...(Array.isArray(stores) ? stores : [stores])]
  const flushables = []
  for (const item of list) {
    if (!item) continue
    if (typeof item.flush === 'function') flushables.push(item)
    if (typeof item.store?.flush === 'function') flushables.push(item.store)
    if (typeof item.telemetry?.flush === 'function') flushables.push(item.telemetry)
    if (typeof item.contracts?.flush === 'function') flushables.push(item.contracts)
    if (typeof item.observations?.flush === 'function') flushables.push(item.observations)
  }
  await Promise.allSettled([...new Set(flushables)].map((s) => s.flush()))
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}
