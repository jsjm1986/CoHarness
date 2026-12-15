// @vitest-environment jsdom
/** Reference links stop traversal; expanded collections retain original entry values. */

import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { ConversationLocationIndex } from '@deepseek-ai/dsh-client-runtime/client'
import { InspectorJsonTree, InspectorObjectTree } from '../src/client/views/InspectorObjectTree.tsx'
import type { InspectorObjects, InspectorObjectReference } from '../src/client/views/objects.ts'
import { en, zh } from '../src/client/locales.ts'

interface TreeProbeData {
  readonly status: string
}

declare module '@deepseek-ai/dsh-client-runtime/client' {
  interface ConversationTurnDataMap {
    'tree-probe': TreeProbeData
  }

  interface ConversationStepDataMap {
    'tree-probe': TreeProbeData
  }
}

afterEach(cleanup)

it('expands each field of a small JSON record without object links or collection-property disclosures', () => {
  const value = { data: { items: [{ value: 7 }] } }
  const ui = render(<InspectorJsonTree value={value} t={makeTranslate(en)} />)
  expect(ui.getByText('7')).toBeTruthy()
  expect(ui.container.querySelectorAll('details:not([open])')).toHaveLength(0)
  expect(ui.queryByRole('button')).toBeNull()
  expect(ui.queryByText(`${en['object.properties']}:`)).toBeNull()
  const branch = ui.getByText('data:').closest('details')!
  branch.open = false
  fireEvent(branch, new Event('toggle'))
  expect(ui.queryByText('7')).toBeNull()
  branch.open = true
  fireEvent(branch, new Event('toggle'))
  expect(ui.getByText('7')).toBeTruthy()
  expect(ui.container.querySelectorAll('details:not([open])')).toHaveLength(0)
})

it('updates JSON values while retaining collapsed fields and renders an undefined serialization', () => {
  const t = makeTranslate(en)
  const ui = render(<InspectorJsonTree value={{ data: { text: 'before' } }} t={t} />)
  const branch = ui.getByText('data:').closest('details')!
  branch.open = false
  fireEvent(branch, new Event('toggle'))
  ui.rerender(<InspectorJsonTree value={{ data: { text: 'after' } }} t={t} />)
  expect(ui.getByText('data:').closest('details')).toBe(branch)
  expect(branch.open).toBe(false)
  branch.open = true
  fireEvent(branch, new Event('toggle'))
  expect(ui.getByText('"after"')).toBeTruthy()
  ui.rerender(<InspectorJsonTree value={undefined} t={t} />)
  expect(ui.getByText('undefined')).toBeTruthy()
})

it('inspects long field names, cycles, accessors and sparse slots without reading hidden values', () => {
  const key = 'n'.repeat(512) + 'field-tail'
  const values: Record<string, unknown> = { [key]: 1, nested: {}, sparse: new Array<unknown>(2) }
  values.self = values
  values.nested = { owner: values }
  Object.defineProperty(values, 'get', { enumerable: true, get() { throw new Error('do not evaluate') } })
  const ui = render(<InspectorJsonTree value={values} t={makeTranslate(en)} />)
  expect(ui.getByText(en['object.accessor'], { exact: false })).toBeTruthy()
  expect(ui.getByText('[Circular]', { exact: false })).toBeTruthy()
  fireEvent.click(ui.getByRole('button', { name: 'n'.repeat(512) + '…:' }))
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getByText('"field-tail"', { exact: false })).toBeTruthy()
  expect(ui.getByText(en['object.fieldName'] + ':')).toBeTruthy()
  ui.rerender(<InspectorJsonTree value={values} t={makeTranslate(zh)} />)
  expect(ui.getByText(zh['object.fieldName'] + ':')).toBeTruthy()
  expect(ui.getByText('"field-tail"', { exact: false })).toBeTruthy()
  ui.rerender(<InspectorJsonTree value={values} t={makeTranslate(en)} />)
  fireEvent.click(ui.getByRole('button', { name: 'Back to parent' }))
  fireEvent.click(ui.getByRole('button', { name: 'Inspect nested' }))
  expect(ui.getByText('[Circular]', { exact: false })).toBeTruthy()
  ui.rerender(<InspectorJsonTree value={values} t={makeTranslate(zh)} />)
  expect(ui.getByText('[循环引用]', { exact: false })).toBeTruthy()
  ui.rerender(<InspectorJsonTree value={values} t={makeTranslate(en)} />)
  fireEvent.click(ui.getByRole('button', { name: 'Back to parent' }))
  fireEvent.click(ui.getByRole('button', { name: 'Inspect sparse' }))
  expect(ui.getAllByText(en['object.absent'], { exact: false })).toHaveLength(2)
  ui.rerender(<InspectorJsonTree value={Array.from({ length: 75 }, (_, i) => i)} t={makeTranslate(en)} />)
  expect(ui.queryByRole('button', { name: 'Back to parent' })).toBeNull()
  expect(ui.getAllByRole('listitem')).toHaveLength(50)
})

it('pages the selected map or set and reads the remaining text of a live Chat field', () => {
  const pairs = Array.from({ length: 65 }, (_, i): [number, number] => [i, i])
  const ui = render(<InspectorJsonTree value={new Map(pairs)} t={makeTranslate(en)} />)
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getAllByRole('listitem')).toHaveLength(15)
  ui.rerender(<InspectorJsonTree value={new Set(pairs.map(([i]) => i))} t={makeTranslate(en)} />)
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getAllByRole('listitem')).toHaveLength(15)
  ui.rerender(<InspectorObjectTree {...fixture()} value={{ note: 'x'.repeat(512) + 'chat-tail' }} />)
  expect(ui.queryByText('chat-tail', { exact: false })).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getByText('"chat-tail"', { exact: false })).toBeTruthy()
})

it('moves keyboard focus to the page label only when the paging button disappears', () => {
  const first = 'a'.repeat(512)
  const value = first + 'b'.repeat(512) + 'end'
  const ui = render(<InspectorJsonTree value={value} t={makeTranslate(en)} />)
  const more = ui.getByRole('button', { name: 'Show more' })
  more.focus()
  fireEvent.click(more, { detail: 0 })
  expect(document.activeElement).toBe(more)
  fireEvent.click(more, { detail: 0 })
  expect(document.activeElement).toBe(ui.getByText('"end"'))
  const previous = ui.getByRole('button', { name: 'Previous page' })
  previous.focus()
  fireEvent.click(previous, { detail: 0 })
  expect(document.activeElement).toBe(previous)
  fireEvent.click(previous, { detail: 0 })
  expect(document.activeElement).toBe(ui.getByText(JSON.stringify(first)))
})

it('continues forward through a wide record without enumerating the earlier fields again', () => {
  const original = Object.fromEntries(Array.from({ length: 111 }, (_, index) => [`field-${index}`, index]))
  const keys = vi.fn(Reflect.ownKeys)
  const value = new Proxy(original, { ownKeys: keys })
  const ui = render(<StrictMode><InspectorJsonTree value={value} t={makeTranslate(en)} /></StrictMode>)
  const initial = keys.mock.calls.length
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(keys).toHaveBeenCalledTimes(initial)
  expect(ui.getAllByRole('listitem')).toHaveLength(11)
  fireEvent.click(ui.getByRole('button', { name: 'Previous page' }))
  expect(ui.getByText('field-50:')).toBeTruthy()
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getByText('field-110:')).toBeTruthy()
})

it('pages long live Chat field names and abbreviates their circular-reference paths', () => {
  const key = 'x'.repeat(511) + '💡' + 'key-tail'
  const child: { self?: object } = {}
  child.self = child
  const props = fixture()
  const value = { [key]: child }
  const ui = render(<InspectorObjectTree {...props} value={value} />)
  expect(ui.container.textContent).not.toContain('key-tail')
  const field = ui.getByRole('button', { name: 'x'.repeat(511) + '💡…:' })
  const branch = field.closest('details')!
  branch.open = true
  fireEvent(branch, new Event('toggle'))
  expect(ui.container.textContent).toContain('↩ $.')
  expect(ui.container.textContent).not.toContain('key-tail')
  fireEvent.click(field)
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getByText('"key-tail"', { exact: false })).toBeTruthy()
  expect(ui.getByText(en['object.fieldName'] + ':')).toBeTruthy()
  ui.rerender(<InspectorObjectTree {...props} value={value} t={makeTranslate(zh)} />)
  expect(ui.getByText(zh['object.fieldName'] + ':')).toBeTruthy()
  expect(ui.getByText('"key-tail"', { exact: false })).toBeTruthy()
  fireEvent.click(ui.getByRole('button', { name: zh['object.parent'] }))
  expect(ui.container.textContent).not.toContain('key-tail')
})

it('keeps a complete final surrogate pair and reads an oversized name on a paged live string', () => {
  const firstPage = 'n'.repeat(511) + '💡'
  const ui = render(<InspectorObjectTree {...fixture()} value={{ [firstPage]: 1, [firstPage + 'tail']: 's'.repeat(520) }} />)
  expect(ui.getByText(firstPage + ':')).toBeTruthy()
  expect(ui.queryByRole('button', { name: firstPage + ':' })).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: firstPage + '…:' }))
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getByText('"tail"', { exact: false })).toBeTruthy()
  fireEvent.click(ui.getByRole('button', { name: 'Back to parent' }))
  expect(ui.queryByText('"tail"', { exact: false })).toBeNull()
})

it.each([new Error('unavailable page'), 'unavailable page'])('contains a page inspection failure', (cause) => {
  const unreadable = new Proxy({}, { getPrototypeOf() { throw cause } })
  const value = { text: 'x'.repeat(513), unreadable }
  const ui = render(<InspectorJsonTree value={value} t={makeTranslate(en)} />)
  expect(ui.getByRole('alert').textContent).toBe('unavailable page')
})

it.each(['turn', 'step'] as const)('refreshes expanded %s Data after an in-place publication without losing disclosure state', (kind) => {
  const index = new ConversationLocationIndex()
  index.appendBoundary({ seq: SessionSeq(1), time: 1, type: 'turn/start', data: { turn: 1 } })
  index.appendBoundary({ seq: SessionSeq(2), time: 2, type: 'step/start', data: { turn: 1, step: 1 } })
  const target = kind === 'turn' ? { kind, turn: 1 } : { kind, turn: 1, step: 1 }
  index.replaceData([{ owner: 'tree-probe', data: { ...target, key: 'tree-probe', value: { status: 'before' } } }])
  index.publishData()
  const turn = index.snapshot().turns.get(1)!
  const data = kind === 'turn' ? turn.data : turn.steps[0]!.data
  const props = fixture()
  const ui = render(<InspectorObjectTree {...props} value={data} />)
  for (let depth = 0; depth < 7 && ui.queryByText('"before"') === null; depth++) {
    for (const branch of ui.container.querySelectorAll<HTMLDetailsElement>('details:not([open])')) {
      branch.open = true
      fireEvent(branch, new Event('toggle'))
    }
  }
  expect(ui.getByText('"before"')).toBeTruthy()
  const expanded = [...ui.container.querySelectorAll('details[open]')]
  index.applyData([{ owner: 'tree-probe', previous: null,
    next: { ...target, key: 'tree-probe', value: { status: 'after' } } }])
  index.publishData()
  act(() => { props.updates.set({}) })
  ui.rerender(<InspectorObjectTree {...props} value={data} />)
  expect(ui.getByText('"after"')).toBeTruthy()
  expect(ui.queryByText('"before"')).toBeNull()
  expect([...ui.container.querySelectorAll('details[open]')]).toEqual(expanded)
})

function fixture() {
  const index = new WeakMap<object, InspectorObjectReference>()
  const updates = createSnapshotStore<object>({})
  const objects: InspectorObjects = { sessionId: 'tree-session' as SessionId,
    updates, reference: value => index.get(value), row: () => undefined }
  return { index, objects, updates, navigate: vi.fn(), t: makeTranslate(en) }
}

it('keeps collection enumeration bounded and reuses it across UI-only renders', () => {
  let visited = 0
  class CountedMap extends Map<number, string> {
    override *[Symbol.iterator](): MapIterator<[number, string]> {
      for (const entry of super[Symbol.iterator]()) { visited++; yield entry }
    }
  }
  const values = new CountedMap(Array.from({ length: 10_000 }, (_, index) => [index, `value-${index}`]))
  const value = { values }
  const props = fixture()
  const ui = render(<InspectorObjectTree {...props} value={value} />)
  expect(visited).toBe(0)
  act(() => { props.updates.set({}) })
  expect(visited).toBe(0)
  const branch = [...ui.container.querySelectorAll('details')][1]!
  branch.open = true
  fireEvent(branch, new Event('toggle'))
  expect(visited).toBe(51)
  for (let count = 0; count < 20; count++) ui.rerender(<InspectorObjectTree {...props} value={value} navigate={vi.fn()} />)
  expect(visited).toBe(51)
  act(() => { props.updates.set({}) })
  expect(visited).toBe(102)
  expect(branch.open).toBe(true)
})

it('renders registered nested objects as links while keeping the inspected root expandable', () => {
  const props = fixture()
  const target = { secret: 'not traversed' }
  const reference: InspectorObjectReference = { id: 'turn:1', kind: 'turn', identity: '1', target: { turn: 1 }, read: () => target }
  props.index.set(target, reference)
  const ui = render(<InspectorObjectTree {...props} value={{ owner: target }} />)
  expect(ui.queryByText('not traversed', { exact: false })).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: '↗ Turn · 1' }))
  expect(props.navigate).toHaveBeenCalledWith(reference)
  ui.rerender(<InspectorObjectTree {...props} value={target} />)
  expect(ui.getByText('"not traversed"')).toBeTruthy()
})

it('expands Node Data inline but keeps its title navigable and cyclic references closed', () => {
  const props = fixture()
  const data: Record<string, unknown> = { text: 'inline node data' }
  data.self = data
  const reference: InspectorObjectReference = { id: 'node-data:1', kind: 'nodeData', identity: '1',
    target: { nodeKey: 'node-1' }, read: () => data }
  props.index.set(data, reference)
  const ui = render(<InspectorObjectTree {...props} value={{ data }} />)
  const link = ui.getByRole('button', { name: '↗ Node Data · 1' })
  const branch = link.parentElement!.querySelector('details')!
  expect(branch.open).toBe(false)
  expect(ui.queryByText('"inline node data"')).toBeNull()
  branch.open = true
  fireEvent(branch, new Event('toggle'))
  expect(ui.getByText('"inline node data"')).toBeTruthy()
  expect(props.navigate).not.toHaveBeenCalled()
  expect(ui.getAllByRole('button', { name: '↗ Node Data · 1' })).toHaveLength(2)
  expect(ui.container.querySelectorAll('details')).toHaveLength(2)
  fireEvent.click(link)
  expect(props.navigate).toHaveBeenCalledExactlyOnceWith(reference)
  expect(branch.open).toBe(true)
})

it('expands Maps, bounds collection pages, and terminates unregistered cycles', () => {
  const props = fixture()
  const root: Record<string, unknown> = {}
  root.self = root
  const ui = render(<InspectorObjectTree {...props} value={root} />)
  expect(ui.getByText('↩ $')).toBeTruthy()
  ui.rerender(<InspectorObjectTree {...props} value={new Map([[{ name: 'object key' }, 'kept value']])} />)
  expect(ui.getByText('Map(1)')).toBeTruthy()
  const entry = [...ui.container.querySelectorAll('details')][1]!
  entry.open = true
  fireEvent(entry, new Event('toggle'))
  expect(ui.getByText('"kept value"')).toBeTruthy()
  const key = [...ui.container.querySelectorAll('details')][2]!
  key.open = true
  fireEvent(key, new Event('toggle'))
  expect(ui.getByText('"object key"')).toBeTruthy()
  ui.rerender(<InspectorObjectTree key="array" {...props} value={Array.from({ length: 75 }, (_, index) => index)} />)
  expect(ui.getByRole('button', { name: 'Show more' })).toBeTruthy()
  expect(ui.queryByText('74:')).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: 'Show more' }))
  expect(ui.getByText('74:')).toBeTruthy()
})

it.each([new Error('object unavailable'), 'object unavailable'])('contains object enumeration failures: %s', (error) => {
  const value = new Proxy({}, { ownKeys() { throw error } })
  const ui = render(<InspectorObjectTree {...fixture()} value={value} />)
  expect(ui.getByRole('alert').textContent).toContain('object unavailable')
})

it('marks accessors without evaluating them', () => {
  const read = vi.fn()
  const value = Object.defineProperty({}, 'accessor', { get: read, enumerable: true })
  const ui = render(<InspectorObjectTree {...fixture()} value={value} />)
  expect(ui.getByText(en['object.accessor'])).toBeTruthy()
  expect(read).not.toHaveBeenCalled()
})

it('discloses non-index properties separately and marks sparse array slots', () => {
  const array = new Array<unknown>(3)
  array[1] = undefined
  Object.defineProperty(array, 'note', { value: 'custom field' })
  const recursive: { self?: object } = {}
  recursive.self = recursive
  Object.defineProperty(array, 'recursive', { value: recursive })
  const props = fixture()
  const ui = render(<InspectorObjectTree {...props} value={array} />)
  expect(ui.getAllByText(en['object.absent'])).toHaveLength(2)
  expect(ui.getByText('undefined')).toBeTruthy()
  expect(ui.queryByText('"custom field"')).toBeNull()
  const properties = ui.getByText(`${en['object.properties']}:`).closest('details')!
  properties.open = true
  fireEvent(properties, new Event('toggle'))
  expect(ui.getByText('"custom field"')).toBeTruthy()
  expect(ui.queryByText('length:')).toBeNull()
  const child = ui.getByText('recursive:').closest('details')!
  child.open = true
  fireEvent(child, new Event('toggle'))
  expect(ui.getByText('↩ $.recursive')).toBeTruthy()
})
