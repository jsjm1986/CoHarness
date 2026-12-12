/** In-flight directory lookups and cache invalidation use local query fixtures. */
import { generateKeyPairSync } from 'node:crypto'
import { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { NodePrincipalDirectory } from '../src/postgres/node-principal-directory.ts'

const format = { type: 'spki', format: 'pem' } as const
const pem = generateKeyPairSync('ed25519').publicKey.export(format).toString()

function result(key: string | null) {
  return { rows: key === null ? [] : [{ pem: key, lease_exp: null }] }
}

describe('node principal directory invalidation', () => {
  it.each([
    { change: 'publication', before: null, after: pem },
    { change: 'removal', before: pem, after: null },
  ])('keeps the cached result after $change when an earlier read finishes last', async ({ before, after }) => {
    let finishFirst!: (value: ReturnType<typeof result>) => void
    const first = new Promise<ReturnType<typeof result>>((resolve) => { finishFirst = resolve })
    const query = vi.fn(async () => result(after)).mockReturnValueOnce(first)
    const directory = new NodePrincipalDirectory({
      organizationId: 'org-1', organizationSlug: 'org', nodeId: 'node-1', nodeName: 'main', pool: Object.assign(new Pool(), { query }),
    }, 60_000)
    const pending = directory.issuerKey('node-2')
    directory.invalidate()
    expect((await directory.issuerKey('node-2'))?.export(format) ?? null).toBe(after)
    finishFirst(result(before))
    expect((await pending)?.export(format) ?? null).toBe(before)
    expect(directory.publishedKeyCandidate('node-2')).toBe(after)
    expect((await directory.issuerKey('node-2'))?.export(format) ?? null).toBe(after)
    expect(query).toHaveBeenCalledTimes(2)
  })
})
