/** Editor and preflight share the same stored-text conversions. */
import { expect, it } from 'vitest'
import { detectLineEndings, normalizeLineEndings, restoreEditText, restoreLineEndings, splitEditText } from '../src/index.ts'

it('selects the majority in the initial sample and uses LF for ties', () => {
  expect(detectLineEndings('a\r\nb\nc\r\n')).toBe('CRLF')
  expect(detectLineEndings('a\r\nb\n')).toBe('LF')
  expect(detectLineEndings('a'.repeat(4096) + '\r\n')).toBe('LF')
})

it('preserves lone carriage returns and avoids doubling CRLF on write-back', () => {
  const normalized = normalizeLineEndings('a\rb\r\nc\n')
  expect(normalized).toBe('a\rb\nc\n')
  expect(restoreLineEndings(normalized, 'LF')).toBe(normalized)
  expect(restoreLineEndings('a\rb\r\nc\n', 'CRLF')).toBe('a\rb\r\nc\r\n')
})

it('separates exactly one leading BOM and preserves content characters when editing', () => {
  const original = splitEditText('\uFEFF\uFEFFfirst\r\nmid\uFEFFline\r\n')
  expect(original).toEqual({ content: '\uFEFFfirst\nmid\uFEFFline\n', bom: true, lineEndings: 'CRLF' })
  expect(restoreEditText(original.content.replace('first', 'new'), original)).toBe('\uFEFF\uFEFFnew\r\nmid\uFEFFline\r\n')
  expect(restoreEditText('', splitEditText('\uFEFF'))).toBe('\uFEFF')
})
