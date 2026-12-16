// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeClipboard } from '../src/clipboard.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'execCommand')
  document.body.replaceChildren()
})

describe('copy controls', () => {
  it('does not retry a denied secure-context write through the legacy fallback', async () => {
    const exec = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
    expect(await writeClipboard('private')).toBe(false)
    expect(exec).not.toHaveBeenCalled()
  })

  it.each([true, false])('keeps focus and selection after an insecure-context copy returning %s', async (ok) => {
    vi.stubGlobal('navigator', {})
    const field = document.createElement('textarea')
    field.value = 'draft'
    document.body.appendChild(field)
    field.focus()
    field.setSelectionRange(1, 4, 'backward')
    const exec = vi.fn(() => {
      expect(document.activeElement).not.toBe(field)
      return ok
    })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
    expect(await writeClipboard('copied text')).toBe(ok)
    expect(exec).toHaveBeenCalledWith('copy')
    expect(document.activeElement).toBe(field)
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([1, 4, 'backward'])
    expect(document.querySelectorAll('textarea')).toHaveLength(1)
  })
})
