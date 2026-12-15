/** Local handoff rendering uses only projected message text. */
import { expect, it } from 'vitest'
import { formatLocalHandoff } from '../src/handoff.ts'

function brief(texts: string[], chars: number): string {
  return formatLocalHandoff({ items: texts.map(text => ({ role: 'user', text })), text: '' }, chars)
}

it('charges for roles, line breaks and omitted messages within the local briefing', () => {
  expect(brief([], 1)).toBe('')
  expect(brief(['A', 'B'], 17)).toBe('[user] A\n[user] B')
  expect(brief(['a'.repeat(80), 'abcd'], 52)).toBe('[1 earlier message(s) omitted]\n[user] abcd')
  expect(brief(['a'.repeat(80), 'abcd'], 40).length).toBeLessThanOrEqual(40)
})

it('preserves the latest suffix without splitting a surrogate pair', () => {
  expect(brief(['abc'], 1)).toBe('…')
  expect(brief(['a'.repeat(80) + 'XYZ'], 11)).toBe('[user] …XYZ')
  expect(brief(['x🙂ab'], 11)).toBe('[user] …ab')
  expect(brief(['a', 'b'.repeat(80)], 52)).toBe('[1 earlier message(s) omitted]\n[user] …' + 'b'.repeat(13))
})
