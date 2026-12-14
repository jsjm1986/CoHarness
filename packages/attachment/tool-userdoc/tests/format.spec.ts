import { describe, expect, it } from 'vitest'
import { UserDocId, type UserDocRef } from '@deepseek-ai/dsh-userdoc'
import {
  MAX_DIRECTORY_LENGTH,
  MAX_DOCUMENT_ID_LENGTH,
  MAX_PAGE_OFFSET,
  MAX_QUERY_LENGTH,
  boundOutput,
  formatList,
  formatRead,
  nonNegativeInteger,
  normalizeDirectory,
  normalizeDocumentId,
  normalizeQuery,
  positiveInteger,
  rowFor,
  readPosition,
  type PersonalDocumentRow,
} from '../src/format.ts'

const ref = (docId: string, name = docId, modifiedAt = 0): UserDocRef => ({
  docId: UserDocId(docId),
  path: `/private/documents/${docId}`,
  name,
  bytes: 3,
  mediaType: 'text/plain',
  modifiedAt,
})

const row = (docId: string, name = docId, modifiedAt = 0): PersonalDocumentRow => rowFor(ref(docId, name, modifiedAt))

describe('personal-document formatting helpers', () => {
  it('normalizes query, directory, and document identifiers', () => {
    expect(normalizeQuery(undefined)).toBe('')
    expect(normalizeQuery('  Annual  ')).toBe('Annual')
    expect(() => normalizeQuery('x'.repeat(MAX_QUERY_LENGTH + 1))).toThrow()
    expect(() => normalizeQuery('bad\u007f')).toThrow()

    expect(normalizeDirectory(undefined)).toBe('')
    expect(normalizeDirectory('   ')).toBe('')
    expect(normalizeDirectory(' reports/2026 ')).toBe('reports/2026')
    for (const value of [
      '/reports',
      'reports\\2026',
      'reports//2026',
      'reports/./2026',
      'reports/../2026',
      'reports/\u0000',
      'x'.repeat(MAX_DIRECTORY_LENGTH + 1),
    ]) expect(() => normalizeDirectory(value)).toThrow()

    expect(normalizeDocumentId(' reports/annual.txt ')).toBe('reports/annual.txt')
    for (const value of [
      '',
      '/annual.txt',
      'reports\\annual.txt',
      'reports//annual.txt',
      'reports/./annual.txt',
      'reports/../annual.txt',
      'reports/\u0000',
      'x'.repeat(MAX_DOCUMENT_ID_LENGTH + 1),
    ]) expect(() => normalizeDocumentId(value)).toThrow()
  })

  it('validates integer windows and maps references without host paths', () => {
    expect(positiveInteger(undefined, 'limit')).toBeUndefined()
    expect(positiveInteger(2, 'limit')).toBe(2)
    expect(positiveInteger(2, 'limit', 3)).toBe(2)
    expect(() => positiveInteger(0, 'limit')).toThrow('positive integer')
    expect(() => positiveInteger(4, 'limit', 3)).toThrow('no greater than 3')
    expect(() => positiveInteger(1.5, 'limit')).toThrow()

    expect(nonNegativeInteger(undefined, 'offset')).toBe(0)
    expect(nonNegativeInteger(2, 'offset', 3)).toBe(2)
    expect(() => nonNegativeInteger(-1, 'offset')).toThrow()
    expect(() => nonNegativeInteger(MAX_PAGE_OFFSET + 1, 'offset')).toThrow()
    expect(() => nonNegativeInteger(1.5, 'offset')).toThrow()

    const rootRow = row('annual.txt', 'annual.txt', 1)
    const nestedRow = row('reports/annual.txt', 'annual.txt', 2)
    expect(rootRow.folder).toBe('')
    expect(nestedRow.folder).toBe('reports')
    expect(rootRow).not.toHaveProperty('path')
  })

  it('bounds output with a recovery marker and validates the cap', () => {
    expect(boundOutput('short', 10, 'marker')).toBe('short')
    const bounded = boundOutput('abcdefghijklmnop', 8, 'more')
    expect(bounded).toContain('more')
    expect(new TextEncoder().encode(bounded).byteLength).toBeLessThanOrEqual(8)
    const markerOnly = boundOutput('abcdef', 3, 'a long marker')
    expect(new TextEncoder().encode(markerOnly).byteLength).toBeLessThanOrEqual(3)
    expect(() => boundOutput('x', 0, 'marker')).toThrow()
    expect(() => boundOutput('x', 1.5, 'marker')).toThrow()
  })

  it('renders empty, paged, capped, and out-of-range listings', () => {
    expect(formatList([], 0, 0, '', '', 4096)).toBe('No personal documents found.')
    expect(formatList([], 0, 0, '', 'reports', 4096)).toBe('No personal documents found under "reports".')
    expect(formatList([], 0, 0, 'annual', '', 4096)).toBe('No personal documents matched "annual".')
    const rows = [row('annual.txt', 'annual.txt', Number.NaN), row('reports/budget.txt', 'budget.txt', Number.MAX_SAFE_INTEGER)]
    const listing = formatList(rows, 2, 0, '', '', 4096)
    expect(listing).toContain('Personal documents (1-2 of 2):')
    expect(listing).toContain('modified: unknown')
    expect(formatList([rows[1]!], 2, 1, '', '', 4096)).not.toContain('More documents are available.')
    expect(formatList([], 2, 2, '', '', 4096)).toContain('offset 2')
    expect(formatList(rows, 2, 0, '', '', 120)).toContain('Listing output was capped.')
  })

  it('does not offer a cursor that skips the first complete character when only one byte fits', () => {
    const doc = ref('notes.txt')
    const one = formatRead(doc, { text: 'a', truncatedBytes: true }, 1, 1, 512)
    expect(one).toContain('cursor="1:1:partial:')
    const page = formatRead(doc, { text: '🙂', truncatedBytes: true }, 1, 1, Buffer.byteLength(one))
    expect(page).toContain('Increase maxOutputBytes')
    expect(page).not.toContain('cursor=')
    const bom = formatRead(doc, { text: '\uFEFF', truncatedBytes: true }, 1, 1, 110)
    expect(bom).toContain('Increase maxOutputBytes')
  })

  it('keeps a usable position when the output budget cuts a long line or a later row', () => {
    const body = '🙂'.repeat(200) + '\nthe end'
    const data = new TextEncoder().encode(body)
    const doc = { ...ref('notes.txt'), bytes: data.byteLength }
    let start = readPosition(doc)
    let seen = ''
    for (let index = 0; index < 20; index++) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data.slice(start.byte))
      const page = formatRead(doc, { text, truncatedBytes: false }, start.line, 3, 300, start)
      expect(Buffer.byteLength(page)).toBeLessThanOrEqual(300)
      seen += /1(?: \(continued\))?: (🙂+)/u.exec(page)?.[1] ?? ''
      const cursor = /cursor="([^"]+)"/u.exec(page)?.[1]
      if (cursor === undefined) {
        expect(page).toContain('2: the end')
        break
      }
      const next = readPosition(doc, cursor)
      expect(next.byte).toBeGreaterThan(start.byte)
      start = next
    }
    expect(seen).toBe('🙂'.repeat(200))
    expect(formatRead(doc, { text: '', truncatedBytes: true }, 1, 2, 4096)).toContain('Increase maxReadBytes')
    expect(formatRead(doc, { text: 'a\nb\nc', truncatedBytes: false }, 1, 3, 130)).toContain('1: a\n2: b\n3: c')
    const lines = { text: 'a\n'.repeat(100), truncatedBytes: false }
    const first = formatRead(doc, lines, 1, 100, 280)
    const next = readPosition(doc, /cursor="([^"]+)"/u.exec(first)?.[1])
    expect(next.line).toBeGreaterThan(1)
    expect(first).toContain(`\n${next.line - 1}: a\n\nMore`)
    expect(next.byte).toBe((next.line - 1) * 2)
    const many = formatRead(doc, { text: 'x\ny', truncatedBytes: false }, 1_000_000, 1, 1024, {
      byte: 100, line: 1_000_000, mode: 'line',
    })
    expect(many).toContain('cursor="102:1000001:line:')
    expect(many).not.toContain('offset=')
  })

  it('renders normalized line windows and continuation states', () => {
    const document = ref('notes.txt', 'notes.txt', 1)
    const rendered = formatRead(document, { text: 'one\r\ntwo\rthree', truncatedBytes: false }, 1, 2, 4096)
    expect(rendered).toContain('1: one')
    expect(rendered).toContain('2: two')
    expect(rendered).toContain('offset=3')
    const trailingNewline = formatRead(document, { text: 'one\ntwo\n', truncatedBytes: false }, 1, 10, 4096)
    expect(trailingNewline).toContain('2: two')
    expect(trailingNewline).not.toContain('3: ')
    expect(formatRead(document, { text: '', truncatedBytes: false }, 1, 2, 4096)).toContain('(No lines available at offset 1.)')
    expect(formatRead(document, { text: 'one', truncatedBytes: true }, 1, 2, 4096)).toContain('More content is available.')
    expect(formatRead(document, { text: 'one\ntwo-partial', truncatedBytes: true }, 1, 2, 4096)).toContain('offset=2, cursor="4:2:line:')
    expect(formatRead(document, { text: 'one', truncatedBytes: false }, 9, 2, 4096)).not.toContain('More content is available.')
    expect(formatRead(document, { text: 'x'.repeat(100), truncatedBytes: false }, 1, 1, 120)).toContain('Document output was capped.')
  })
})
