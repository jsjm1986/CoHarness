/** Personal registration delivery uses the resolved account and separates startup from edits. */
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { PostgresModelGovernanceService } from '../src/postgres/model-governance-service.ts'
import type { ModelRegistrationEvent } from '../src/model-governance.ts'

it('scopes startup receipts by user and only seeds routes missing from history', async () => {
  const received = new Set<string>()
  const known = new Set<string>()
  const query = vi.fn(async (text: string, values: unknown[]) => {
    if (text.startsWith('SELECT id FROM harness.users')) return { rows: [{ id: String(values[1]) }] }
    const [key, , owner, , provider, model, , , baseline] = values
    const route = JSON.stringify([owner, provider, model])
    if (received.has(String(key)) || (baseline === true && known.has(route))) return { rows: [] }
    received.add(String(key))
    known.add(route)
    return { rows: [{ event_id: key }] }
  })
  const pool = Object.assign({} as Pool, { query })
  const service = new PostgresModelGovernanceService(
    { pool, organizationId: 'sample', organizationSlug: 'sample', nodeId: 'node-1', nodeName: 'test' },
    {} as ConstructorParameters<typeof PostgresModelGovernanceService>[1],
  )
  const event: ModelRegistrationEvent = { kind: 'model-registration', action: 'model-created', provider: 'sample',
    model: 'demo', eventId: 'registration-baseline-' + 'a'.repeat(64), scope: 'personal', occurredAt: 10 }
  const send = async (id: number, change = event) => (await service.ingestRegistration({ kind: 'user', id }, change)).inserted
  expect(await send(1)).toBe(true)
  expect(await send(1)).toBe(false)
  expect(await send(2)).toBe(true)
  expect(await send(3, { ...event, eventId: 'live' })).toBe(true)
  expect(await send(3)).toBe(false)
  expect(await send(3, { ...event, action: 'model-deleted', eventId: 'remove' })).toBe(true)
  expect(await send(3, { ...event, eventId: 'recreate' })).toBe(true)
  expect(query.mock.calls.at(-1)?.[0]).toContain('NOT EXISTS')
})
