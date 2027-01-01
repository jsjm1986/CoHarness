import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { protectionSummary, startSelection } from '../src/plugin-start-guard.ts'

const candidate = {
  id: randomUUID(), phase: 'pending', source: 'admin', revision: '4', before: null, after: 'a'.repeat(64),
}

it('admits only an absent guard or a complete pending selection and never exposes the fingerprints', () => {
  expect(startSelection(null)).toBeUndefined()
  expect(startSelection(candidate)).toEqual(candidate)
  expect(protectionSummary(candidate)).toEqual({ protection: { phase: 'pending' } })
  for (const value of [undefined, {}, { ...candidate, revision: 'x' }, { ...candidate, after: 'broken' },
    { ...candidate, reason: 'failed' }, { ...candidate, extra: 'unrecognized' }]) {
    expect(startSelection(value)).toBe('held')
    expect(protectionSummary(value)).toEqual({ protection: { phase: 'unknown' } })
  }
})

it('keeps in-flight tests closed to retries and exposes the identity of an interrupted edit or a pause', () => {
  const testing = { ...candidate, phase: 'testing' }
  const editing = { id: randomUUID(), phase: 'editing', before: candidate.after, prior: candidate }
  const paused = { ...candidate, phase: 'paused', reason: 'interrupted' }
  for (const record of [testing, editing, paused]) expect(startSelection(record)).toBe('held')
  expect(protectionSummary(testing)).toEqual({ protection: { phase: 'testing' } })
  expect(protectionSummary(editing)).toEqual({ protection: { phase: 'editing' }, retry: editing.id })
  expect(protectionSummary(paused)).toEqual({ protection: { phase: 'paused', reason: 'interrupted' }, retry: paused.id })
})
