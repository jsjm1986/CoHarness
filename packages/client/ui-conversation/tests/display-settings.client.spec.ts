import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assert, describe, expect, it } from 'vitest'
import type { SettingsControlState } from '@deepseek-ai/dsh-client-runtime/client'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import type { ConversationSettings } from '../src/submission-settings.ts'
import { ConversationDisplaySettings } from '../src/client/display-settings.ts'

/** Like a settings scope, apply each edit in order and publish only the last settlement. */
function fillingDisplay() {
  const stub = stubSettingsScope<ConversationSettings>()
  let value: ConversationSettings = {
    busyEnter: 'queue', chatContentWidth: 700, chatFullWidth: true, performanceUsage: 'detailed', linkOpening: 'sidebar',
  }
  stub.publish({ status: 'ready', writable: true, value })
  const settings = new ConversationDisplaySettings(stub.scope)
  const queue: Array<{ field: string; next: unknown; settled: PromiseWithResolvers<undefined> }> = []
  stub.set.mockImplementation((field, next) => {
    const settled = Promise.withResolvers<undefined>()
    queue.push({ field, next, settled })
    return settled.promise
  })
  const flush = async (failedField?: keyof ConversationSettings) => {
    for (let edit = queue.shift(); edit !== undefined; edit = queue.shift()) {
      stub.publish({ write: { status: 'saving' } })
      const failed = edit.field === failedField
      if (!failed) value = { ...value, [edit.field]: edit.next }
      if (queue.length === 0) {
        stub.publish({
          value,
          write: failed ? { status: 'error', code: 'transport', message: 'Save failed' } : { status: 'idle' },
        })
      }
      edit.settled.resolve(undefined)
      await edit.settled.promise
    }
  }
  return { stub, settings, flush }
}

describe('ConversationDisplaySettings', () => {
  it('uses safe defaults and clamps process-local writes', () => {
    const settings = new ConversationDisplaySettings()
    expect(settings.getSnapshot()).toMatchObject({ chatContentWidth: 748 })

    settings.setWidth(Number.POSITIVE_INFINITY)
    expect(settings.getSnapshot()).toMatchObject({ chatContentWidth: 560 })
  })

  it('keeps optimistic values while a durable write is saving and adopts acceptance', () => {
    const stub = stubSettingsScope<ConversationSettings>()
    const settings = new ConversationDisplaySettings(stub.scope)
    expect(stub.listenerCount()).toBe(1)

    stub.publish({
      status: 'ready',
      writable: true,
      value: { busyEnter: 'queue', chatContentWidth: 700, performanceUsage: 'detailed', linkOpening: 'sidebar' },
      write: { status: 'idle' },
    })
    settings.setWidth(840)
    expect(settings.width()).toBe(840)

    stub.publish({ write: { status: 'saving' } })
    expect(settings.width()).toBe(840)
    stub.publish({
      value: { busyEnter: 'queue', chatContentWidth: 840, performanceUsage: 'detailed', linkOpening: 'sidebar' },
      write: { status: 'idle' },
    })
    expect(settings.width()).toBe(840)
    expect(stub.set).toHaveBeenCalledWith('chatContentWidth', 840)
  })

  it('persists the fill preference and clears it on an explicit width', () => {
    const stub = stubSettingsScope<ConversationSettings>()
    const settings = new ConversationDisplaySettings(stub.scope)
    stub.publish({
      status: 'ready',
      writable: true,
      value: { busyEnter: 'queue', chatContentWidth: 700, performanceUsage: 'detailed', linkOpening: 'sidebar' },
      write: { status: 'idle' },
    })
    settings.setFullWidth(true)
    expect(settings.getSnapshot().chatFullWidth).toBe(true)
    expect(stub.set).toHaveBeenCalledWith('chatFullWidth', true)

    settings.setWidth(900)
    expect(settings.getSnapshot()).toMatchObject({ chatContentWidth: 900, chatFullWidth: false })
    stub.publish({
      value: { busyEnter: 'queue', chatContentWidth: 900, chatFullWidth: true, performanceUsage: 'detailed', linkOpening: 'sidebar' },
      write: { status: 'idle' },
    })
    expect(stub.set).toHaveBeenCalledWith('chatFullWidth', false)

    stub.publish({
      value: { busyEnter: 'queue', chatContentWidth: 900, chatFullWidth: false, performanceUsage: 'detailed', linkOpening: 'sidebar' },
      write: { status: 'idle' },
    })
    expect(settings.getSnapshot().chatFullWidth).toBe(false)
  })

  it('keeps fill selected after a failed width save and lets a retry finish both edits', async () => {
    const { settings, stub, flush } = fillingDisplay()
    settings.setWidth(900)
    settings.setFullWidth(false)
    await flush('chatContentWidth')
    expect(settings.getSnapshot()).toMatchObject({
      chatContentWidth: 700, chatFullWidth: true, settings: { write: { status: 'error' } },
    })
    expect(stub.set).not.toHaveBeenCalledWith('chatFullWidth', false)
    settings.setWidth(900)
    await flush()
    expect(settings.getSnapshot()).toMatchObject({
      chatContentWidth: 900, chatFullWidth: false, settings: { write: { status: 'idle' } },
    })
  })

  it('shows the accepted width and retained fill mode when leaving fill fails', async () => {
    const { settings, flush } = fillingDisplay()
    settings.setWidth(840)
    await flush('chatFullWidth')
    expect(settings.getSnapshot()).toMatchObject({
      chatContentWidth: 840, chatFullWidth: true, settings: { write: { status: 'error' } },
    })
    settings.setFullWidth(false)
    await flush()
    expect(settings.getSnapshot()).toMatchObject({
      chatContentWidth: 840, chatFullWidth: false, settings: { write: { status: 'idle' } },
    })
  })

  it('waits for the last width before leaving fill and keeps the preview during both saves', async () => {
    const { settings, stub, flush } = fillingDisplay()
    settings.setWidth(840)
    settings.setWidth(960)
    const previews: boolean[] = []
    settings.subscribe(() => { previews.push(settings.getSnapshot().chatFullWidth) })
    await flush()
    expect(stub.set.mock.calls).toEqual([
      ['chatContentWidth', 840], ['chatContentWidth', 960], ['chatFullWidth', false],
    ])
    expect(previews).not.toContain(true)
    expect(settings.getSnapshot()).toMatchObject({ chatContentWidth: 960, chatFullWidth: false })
  })

  it('respects a later fill selection while the width is being saved', async () => {
    const { settings, stub, flush } = fillingDisplay()
    settings.setWidth(900)
    settings.setFullWidth(true)
    await flush()
    expect(stub.set).not.toHaveBeenCalledWith('chatFullWidth', false)
    expect(settings.getSnapshot()).toMatchObject({ chatContentWidth: 900, chatFullWidth: true })
  })

  it('does not queue a fill change after disposal', async () => {
    const { settings, stub, flush } = fillingDisplay()
    settings.setWidth(900)
    settings.dispose()
    await flush()
    expect(stub.set.mock.calls).toEqual([['chatContentWidth', 900]])
  })

  it('reports a rejected width even if another preference publishes the final settlement', async () => {
    const { settings, stub, flush } = fillingDisplay()
    settings.setWidth(900)
    const other = stub.scope.set('busyEnter', 'steer')
    await flush('chatContentWidth')
    await other
    expect(settings.getSnapshot()).toMatchObject({
      chatContentWidth: 700, chatFullWidth: true, settings: { write: { status: 'error' } },
    })
    const value = stub.scope.getSnapshot().value
    assert.isDefined(value)
    stub.publish({ value: { ...value, chatContentWidth: 900 } })
    expect(stub.set).not.toHaveBeenCalledWith('chatFullWidth', false)
  })

  it('waits for the width source even when another settings source is idle', () => {
    const stub = stubSettingsScope<ConversationSettings>()
    const value: ConversationSettings = {
      busyEnter: 'queue', chatContentWidth: 700, chatFullWidth: true, performanceUsage: 'detailed', linkOpening: 'sidebar',
    }
    let write: SettingsControlState['write'] = { status: 'idle' }
    stub.scope.getFieldControlState = () => ({ status: 'ready', writable: true, writableReason: undefined, write })
    stub.publish({ status: 'ready', writable: true, value })
    const settings = new ConversationDisplaySettings(stub.scope)
    settings.setWidth(900)
    write = { status: 'saving' }
    stub.publish({ value: { ...value, chatContentWidth: 900 }, write: { status: 'idle' } })
    expect(settings.getSnapshot().settings.write.status).toBe('saving')
    expect(stub.set).not.toHaveBeenCalledWith('chatFullWidth', false)
    write = { status: 'idle' }
    stub.publish({ write: { status: 'saving' } })
    expect(stub.set).toHaveBeenCalledWith('chatFullWidth', false)
  })

  it('drops optimistic values when the host rejects a write', () => {
    const stub = stubSettingsScope<ConversationSettings>()
    const settings = new ConversationDisplaySettings(stub.scope)
    stub.publish({
      status: 'ready',
      writable: true,
      value: { busyEnter: 'queue', chatContentWidth: 700, performanceUsage: 'detailed', linkOpening: 'sidebar' },
      write: { status: 'idle' },
    })
    settings.setWidth(900)
    expect(settings.width()).toBe(900)
    stub.publish({ write: { status: 'error', code: 'conflict', message: 'stale revision' } })
    expect(settings.width()).toBe(700)
  })

  it('unsubscribes once disposed', () => {
    const stub = stubSettingsScope<ConversationSettings>()
    const settings = new ConversationDisplaySettings(stub.scope)
    expect(stub.listenerCount()).toBe(1)
    settings.dispose()
    expect(stub.listenerCount()).toBe(0)
    settings.dispose()
  })
})

describe('display-settings stylesheet contract', () => {
  const root = readFileSync(fileURLToPath(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url)), 'utf8')

  it('re-points the body-size markdown tokens at the chat font-size preference', () => {
    // The shared markdown sheet pins its type through these tokens; without the
    // re-point the preference stops at the .markdown container and transcript
    // text never changes size. The re-point scales around the 16px/28px design
    // baseline (preference 14 ↔ design 16), keeping the 1.75 ratio.
    const bodySize = 'calc(1rem + var(--dsh-chat-font-size) - 14px)/1.75 var(--dsw-font-family)'
    expect(root).toContain(`--dsw-font-markdown-base: ${bodySize}`)
    expect(root).toContain(`--dsw-font-markdown-base-strong: 600 ${bodySize}`)
    expect(root).toContain('--dsw-font-markdown-h4: var(--dsw-font-markdown-base-strong)')
  })
})
