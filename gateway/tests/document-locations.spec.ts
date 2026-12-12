/** Cursor validation uses the full PostgreSQL bigint range before running a page query. */
import { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { PostgresDocumentLocations } from '../src/postgres/document-locations.ts'

const organizationId = '11000000-0000-4000-8000-000000000011'
const nodeId = '22000000-0000-4000-8000-000000000022'

function pageFixture(publicId: string) {
  const query = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [{ authorized: true, rows: [] }] }))
  const locations = new PostgresDocumentLocations({
    organizationId, nodeId, organizationSlug: 'test', nodeName: 'main', pool: Object.assign(new Pool(), { query }),
  }, { pageSize: 10, maxBytes: 4096 })
  const cursor = Buffer.from(JSON.stringify([organizationId, 1, nodeId, 'project', publicId])).toString('base64url')
  return { locations, cursor, query }
}

describe('document location cursors', () => {
  it('passes the largest positive bigint to the page query without rounding', async () => {
    const { locations, cursor, query } = pageFixture('9223372036854775807')
    await expect(locations.page(1, { cursor })).resolves.toEqual({ items: [], nextCursor: null })
    expect(query.mock.calls[0]?.[1][4]).toBe('9223372036854775807')
  })

  it('rejects the next integer as invalid metadata before the page query', async () => {
    const { locations, cursor, query } = pageFixture('9223372036854775808')
    await expect(locations.page(1, { cursor })).rejects.toMatchObject({ code: 'INVALID_DOCUMENT_METADATA', status: 400 })
    expect(query).not.toHaveBeenCalled()
  })
})
