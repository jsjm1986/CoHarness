/** Cross-check released JSONL, historical CoHarness JSONL and decoded Session rows. */
import { describe, expect, it } from 'vitest'
import { restoreReleasedV3Artifact } from '@deepseek-ai/dsh-session-format-v2-to-v3'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { createCoharnessJsonlFormatCatalogWithChildren, createSessionFormatCatalogWithChildren, sessionLogicalFormatCatalog } from '../src/index.ts'

const header = { version: 2, id: 'inherited', createdAt: 1, delegationDepth: 0, isSeeded: true, parentSession: 'parent' }

function turn(turn: number, inherited: boolean): SessionFormatEvent[] {
  return [
    { type: 'turn/start', data: { turn } },
    { type: 'step/start', data: { turn, step: 1 } },
    { type: 'step/end', data: { turn, step: 1 } },
    { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    { type: 'session/end-seed', data: inherited ? { inherited: true } : {} },
  ].map((row, pos) => ({ ...row, seq: (turn - 1) * 5 + pos, time: turn }))
}

function readRows(catalog: ReturnType<typeof createSessionFormatCatalogWithChildren>, fields: object, rows: SessionFormatEvent[]) {
  const reader = catalog.createRestore({ type: 'session', ...fields }, { recovery: 'strict', validation: 'current' })
  for (const row of rows) reader.decodeRow(row)
  return reader.finish()
}

describe('nested V2 inheritance', () => {
  const rows = [...turn(1, true), ...turn(2, true), ...turn(3, false)]
  const { isSeeded: _seeded, ...physical } = header

  it.each(['native', 'legacy', 'logical', 'in-band'])('maps the last inherited marker and keeps ancestor and local markers in %s', (reader) => {
    const result = reader === 'native'
      ? readRows(createSessionFormatCatalogWithChildren([]), header, rows)
      : reader === 'legacy'
        ? readRows(createCoharnessJsonlFormatCatalogWithChildren([]), { ...physical, seedLength: 9 }, rows)
        : sessionLogicalFormatCatalog.migrate(header, rows, reader === 'logical' ? 9 : undefined)
    expect(result.inheritedEventCount).toBe(10)
    expect(result.events.filter(row => row.type === 'session/end-seed')).toEqual([
      { ...rows[4], seq: 5 }, { ...rows[9], seq: 10 }, { ...rows[14], seq: 15 },
    ])
  })

  it.each([4, 12])('rejects a declared cut of %i that conflicts with the last inherited marker', (cut) => {
    expect(() => sessionLogicalFormatCatalog.migrate(header, rows, cut)).toThrow()
    expect(() => readRows(createCoharnessJsonlFormatCatalogWithChildren([]), { ...physical, seedLength: cut }, rows)).toThrow()
  })
})

describe('opaque V3 extension metadata', () => {
  const source = { version: 3, id: 'metadata', createdAt: 1, delegationDepth: 0, isSeeded: false } as SessionFormatHeader
  const event = { type: 'extension/hint', seq: 0, time: 1, data: { category: 'note' }, ignorable: true } as const
  it.each(['released', 'physical', 'logical'])('preserves extension fields in the %s reader', (reader) => {
    const item = { ...event, surfaceOp: { style: 'inline' } }
    const result = reader === 'released'
      ? restoreReleasedV3Artifact({ header: source, inheritedEventCount: 0, events: [item] }, new Set())
      : reader === 'physical'
        ? readRows(createSessionFormatCatalogWithChildren([]), source, [item])
        : sessionLogicalFormatCatalog.migrate(source, [item], 0)
    expect(result.events).toEqual([{ ...item, type: reader === 'released' ? item.type : 'plugin:extension/hint' }])
  })

  it('keeps decoded extension references opaque without relaxing physical range decoding', () => {
    const item = { ...event, sourceEventSeqs: { origin: 'manual' } }
    expect(restoreReleasedV3Artifact({ header: source, inheritedEventCount: 0, events: [item] }, new Set()).events).toEqual([item])
    expect(sessionLogicalFormatCatalog.migrate(source, [item], 0).events).toEqual([{ ...item, type: 'plugin:extension/hint' }])
    expect(() => readRows(createSessionFormatCatalogWithChildren([]), source, [item])).toThrow('sourceEventSeqs must be an array')
  })

  it('retains an ignorable record without metadata and refuses the required form', () => {
    expect(sessionLogicalFormatCatalog.migrate(source, [event], 0).events).toEqual([{ ...event, type: 'plugin:extension/hint' }])
    expect(() => sessionLogicalFormatCatalog.migrate(source, [
      { type: event.type, seq: 0, time: 1, data: event.data },
    ], 0)).toThrow(/unknown event/)
  })
})
