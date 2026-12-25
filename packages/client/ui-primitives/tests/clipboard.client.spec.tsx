// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeClipboard } from '../src/clipboard.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'execCommand')
  document.body.replaceChildren()
})

describe('copy controls', () => {
  it('passes text unchanged to the browser and reports missing write support', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    expect(await writeClipboard('  a\n测试')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('  a\n测试')
    vi.stubGlobal('navigator', {})
    expect(await writeClipboard('no API')).toBe(false)
    expect(document.body.childElementCount).toBe(0)
  })

  it('restores selected document text after the browser interrupts copying', async () => {
    vi.stubGlobal('navigator', {})
    const text = document.createTextNode('selected text')
    document.body.append(text)
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 8)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    Object.defineProperty(document, 'execCommand', {
      configurable: true, value: () => { selection.removeAllRanges(); throw new Error('copy interrupted') },
    })
    expect(await writeClipboard('other')).toBe(false)
    expect(selection.toString()).toBe('selected')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('keeps the selected input range when the host omits selection direction', async () => {
    vi.stubGlobal('navigator', {})
    const input = document.createElement('input')
    input.value = 'draft'
    document.body.append(input)
    input.focus()
    input.setSelectionRange(1, 3)
    Object.defineProperty(input, 'selectionDirection', { value: null })
    const restore = vi.spyOn(input, 'setSelectionRange')
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => true })
    expect(await writeClipboard('text')).toBe(true)
    expect(restore).toHaveBeenCalledWith(1, 3, 'none')
    expect(document.activeElement).toBe(input)
  })

  it('finishes copying after the focused element leaves a document without selection support', async (test) => {
    vi.stubGlobal('navigator', {})
    const trigger = document.createElement('button')
    document.body.append(trigger)
    trigger.focus()
    const getSelection = vi.spyOn(document, 'getSelection').mockReturnValue(null)
    test.onTestFinished(() => { getSelection.mockRestore() })
    Object.defineProperty(document, 'execCommand', {
      configurable: true, value: () => { trigger.remove(); return true },
    })
    expect(await writeClipboard('text')).toBe(true)
    expect(document.body.childElementCount).toBe(0)
  })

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
