/** Report only the children of a verified terminal. The parent enforces the query deadline. */
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import { macProcessReader } from './process-inspector.ts'

const PROC_PPID_ONLY = 6
const koffi = createLazyRequire<typeof import('koffi')['default']>('koffi', import.meta.url)()
const list = koffi.load(null).func('int proc_listpids(uint32_t type, uint32_t typeinfo, void *buffer, int buffersize)')
const read = macProcessReader()

function children(pid: number): number[] {
  // A full result has no end marker. Increase capacity until completeness is observable.
  for (let capacity = 32; ; capacity *= 2) {
    const data = Buffer.alloc(capacity * 4)
    koffi.errno(0)
    const length: unknown = list(PROC_PPID_ONLY, pid, data, data.length)
    const errno = koffi.errno()
    if (typeof length !== 'number' || !Number.isSafeInteger(length)
      || length < 0 || (length === 0 && errno !== 0) || length > data.length || length % 4 !== 0) {
      throw new Error('Cannot enumerate terminal descendants')
    }
    if (length === data.length) continue
    return Array.from({ length: length / 4 }, (_, i) => data.readInt32LE(i * 4))
  }
}

function tree(pid: number, started: string) {
  const root = read(pid)
  if (!root || root.started !== started || root.zombie) return []
  if (root.parentPid !== process.ppid) throw new Error('Terminal parent changed')
  const rows = [{ pid, parentPid: root.parentPid, started }]
  const seen = new Set([pid])
  for (const parent of rows) {
    const before = read(parent.pid)
    if (!before || before.started !== parent.started || before.parentPid !== parent.parentPid) {
      throw new Error('Terminal ancestry changed before enumeration')
    }
    for (const child of children(parent.pid)) {
      if (child <= 0 || seen.has(child)) throw new Error('Invalid terminal descendant')
      const row = read(child)
      if (!row || row.parentPid !== parent.pid) throw new Error('Terminal child changed parent')
      seen.add(child)
      rows.push({ pid: child, parentPid: parent.pid, started: row.started })
    }
    const after = read(parent.pid)
    if (!after || after.started !== parent.started || after.parentPid !== parent.parentPid) {
      throw new Error('Terminal ancestry changed during enumeration')
    }
  }
  return rows
}

const pid = Number(process.argv[2])
const started = process.argv[3]
if (!Number.isSafeInteger(pid) || pid <= 1 || !started || !/^\d+:\d+$/u.test(started)) {
  throw new Error('Missing terminal process identity')
}
process.stdout.write(JSON.stringify(tree(pid, started)))
