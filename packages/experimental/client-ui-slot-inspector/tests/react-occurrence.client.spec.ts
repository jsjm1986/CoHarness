// @vitest-environment jsdom
/** React Fiber occurrence extraction. */

import { afterEach, expect, it } from 'vitest'
import { act } from '@testing-library/react'
import { createElement, Fragment, memo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { readOccurrenceDetails } from '../src/client/react-occurrence.ts'

type TestFiber = Record<string, unknown>

function fiber(props: unknown): TestFiber {
  return {
    tag: 0,
    memoizedProps: props,
    return: null,
    child: null,
    sibling: null,
  }
}

function link(parent: TestFiber, ...children: TestFiber[]): TestFiber {
  parent['child'] = children[0] ?? null
  children.forEach((child, index) => {
    child['return'] = parent
    child['sibling'] = children[index + 1] ?? null
  })
  return parent
}

function anchor(tag: string, name: string, root: TestFiber): HTMLElement {
  const element = document.createElement('div')
  element.setAttribute(tag, name)
  Object.defineProperty(element, '__reactFiber$test', { value: root })
  document.body.append(element)
  return element
}

function entryProps(entry: Record<string, unknown>): Record<string, unknown> {
  return {
    entry,
    ownerProps: {},
    slotKey: 'test.slot',
    slotInjected: { props: {} },
    hookContext: undefined,
    hasHookContext: false,
  }
}

afterEach(() => {
  document.body.replaceChildren()
})

interface TestOutletProps {
  slotKey: string
  ownerProps: { value: number }
  moduleName: string
  opts: object
  declaredInline: boolean
  children?: ReactNode
}

function TestOutlet({ children }: TestOutletProps): ReactNode {
  return children
}

interface TestEntryProps {
  entry: { options: { id: string }; module: string }
  slotInjected: object
  ownerProps: object
  hookContext: undefined
  hasHookContext: boolean
  children?: ReactNode
}

function TestEntry({ children }: TestEntryProps): ReactNode {
  return children
}

function TestEntryLayer(props: TestEntryProps): ReactNode {
  return createElement(TestEntry, props)
}

it('reads slot owner props, entries, and skips nested occurrences', () => {
  const nestedEntry = fiber(entryProps({ options: { id: 'nested' }, module: '@test/nested' }))
  const nestedOutlet = link(fiber({
    slotKey: 'nested.slot',
    ownerProps: {},
    opts: {},
    declaredInline: false,
    moduleName: '@test/nested-owner',
  }), fiber({ data: 'nested' }))
  link(nestedOutlet, nestedEntry)
  const outerEntry = fiber(entryProps({
    options: { id: 'outer', key: 'cell', order: 4, priority: 2 },
    module: '@test/plugin',
    registrant: 'Reg',
  }))
  link(outerEntry, nestedOutlet)
  const host = fiber({ data: 'slot' })
  const outlet = link(fiber({
    slotKey: 'test.slot',
    ownerProps: { title: 'owner' },
    opts: {},
    declaredInline: false,
    moduleName: '@test/owner',
  }), host)
  link(host, outerEntry)
  const element = anchor('data-slot', 'test.slot', host)
  outlet['return'] = null
  const details = readOccurrenceDetails(element)
  expect(details).toEqual({
    type: 'slot',
    renderProps: { title: 'owner' },
    ownerModule: '@test/owner',
    entries: [{
      id: 'outer',
      key: 'cell',
      order: 4,
      priority: 2,
      module: '@test/plugin',
      registrant: 'Reg',
    }],
  })
})

it('reads Factory identity and input props from its definition and caller', () => {
  const definitionFiber = fiber({
    definition: {
      name: 'test.factory',
      scope: 'root',
      module: '@test/factory',
      registrant: 'FactoryReg',
    },
  })
  const host = fiber({ data: 'factory' })
  link(fiber({
    name: 'test.factory',
    inputProps: { label: 'input' },
    slots: {},
    caller: { module: '@test/caller' },
  }), host)
  link(host, definitionFiber)
  const element = anchor('data-slot-factory', 'test.factory', host)
  expect(readOccurrenceDetails(element)).toEqual({
    type: 'factory',
    renderProps: { label: 'input' },
    ownerModule: '@test/caller',
    module: '@test/factory',
    registrant: 'FactoryReg',
  })
})

it('reads root occurrences and degrades when Fiber data is absent', () => {
  const rootEntry = fiber(entryProps({}))
  const host = fiber({ data: 'root' })
  link(fiber({ ownerProps: { value: 1 } }), host)
  link(host, rootEntry)
  const element = anchor('data-slot', 'root', host)
  expect(readOccurrenceDetails(element)).toEqual({
    type: 'slot',
    renderProps: { value: 1 },
    entries: [{ priority: 0 }],
  })

  const orphan = document.createElement('div')
  orphan.setAttribute('data-slot', 'test.slot')
  expect(readOccurrenceDetails(orphan)).toBeUndefined()
  const mismatched = anchor('data-slot', 'test.slot', host)
  expect(readOccurrenceDetails(mismatched)).toBeUndefined()
})

it('reads the committed Fiber after updates and deduplicates shared entry layers', () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const renderAt = (value: number, module: string): void => {
    const props: TestEntryProps = {
      entry: { options: { id: 'outer' }, module },
      slotInjected: {},
      ownerProps: {},
      hookContext: undefined,
      hasHookContext: false,
    }
    act(() => {
      root.render(createElement(TestOutlet, {
        slotKey: 'test.slot',
        ownerProps: { value },
        moduleName: '@test/owner',
        opts: {},
        declaredInline: false,
      }, createElement(TestEntryLayer, props,
        createElement(TestEntry, props, createElement('div', { 'data-slot': 'test.slot' })))))
    })
  }
  try {
    renderAt(1, '@test/old')
    const element = container.querySelector<HTMLElement>('[data-slot="test.slot"]')
    expect(element).not.toBeNull()
    expect(readOccurrenceDetails(element!)).toEqual({
      type: 'slot',
      renderProps: { value: 1 },
      ownerModule: '@test/owner',
      entries: [{ id: 'outer', priority: 0, module: '@test/old' }],
    })
    renderAt(2, '@test/new')
    expect(readOccurrenceDetails(element!)).toEqual({
      type: 'slot',
      renderProps: { value: 2 },
      ownerModule: '@test/owner',
      entries: [{ id: 'outer', priority: 0, module: '@test/new' }],
    })
  } finally {
    act(() => { root.unmount() })
  }
})

it('discards non-object owner props and missing factory input', () => {
  const invalidRoot = anchor('data-slot', 'root', fiber({ ownerProps: null }))
  expect(readOccurrenceDetails(invalidRoot)).toBeUndefined()
  const invalidFactory = anchor('data-slot-factory', 'row', fiber({ name: 'row', caller: {} }))
  expect(readOccurrenceDetails(invalidFactory)).toBeUndefined()
})

function alternatives() {
  const left = fiber({ ownerProps: { value: 'left' } })
  const right = fiber({ ownerProps: { value: 'right' } })
  const a = fiber(null)
  const b = fiber(null)
  const stateNode = { current: a }
  Object.assign(a, { tag: 3, stateNode, alternate: b })
  Object.assign(b, { tag: 3, stateNode, alternate: a })
  Object.assign(left, { alternate: right, return: a })
  Object.assign(right, { alternate: left, return: a })
  const element = anchor('data-slot', 'root', left)
  return { left, right, a, b, stateNode, read: () => readOccurrenceDetails(element)?.renderProps }
}

it.each([
  ['a', 'left', 'left'], ['a', 'right', 'right'],
  ['b', 'left', 'right'], ['b', 'right', 'left'],
] as const)('resolves shared return pointers via parent %s and child %s', (parent, child, expected) => {
  const pair = alternatives()
  const other = parent === 'a' ? 'b' : 'a'
  pair[parent]['child'] = { ...fiber(null), sibling: pair[child] }
  pair[other]['child'] = fiber(null)
  expect(pair.read()).toEqual({ value: expected })
  pair.stateNode.current = pair.b
  expect(pair.read()).toEqual({ value: expected === 'left' ? 'right' : 'left' })
  pair.b['alternate'] = null
  if (expected === 'right') expect(pair.read()).toBeUndefined()
})

it('follows a shared child list and rejects stale or unrelated branches', () => {
  const pair = alternatives()
  for (const child of ['left', 'right'] as const) {
    const shared = { ...fiber(null), sibling: pair[child] }
    pair.a['child'] = shared
    pair.b['child'] = shared
    expect(pair.read()).toEqual({ value: child })
  }
  pair.a['child'] = pair.b['child'] = fiber(null)
  expect(pair.read()).toBeUndefined()
  pair.b['child'] = fiber(null)
  expect(pair.read()).toBeUndefined()
  pair.a['child'] = pair.left
  pair.a['stateNode'] = undefined
  expect(pair.read()).toBeUndefined()
})

it('skips an unpaired parent on the way to a committed root and rejects detached alternates', () => {
  const { left, a, read } = alternatives()
  const intermediate = fiber(null)
  left['return'] = intermediate
  expect(read()).toBeUndefined()
  intermediate['return'] = a
  expect(read()).toEqual({ value: 'left' })
})

it('ignores unrelated element properties, malformed React attachments and incomplete entries', () => {
  const node = document.createElement('span')
  Object.assign(node, { ordinary: true, __reactFiber$broken: {} })
  document.body.append(node)
  expect(readOccurrenceDetails(node)).toBeUndefined()
  const host = fiber(null)
  link(fiber({ slotKey: 'card', ownerProps: {}, opts: {} }), host)
  link(host, fiber({ ...entryProps({}), entry: [] }), fiber(entryProps({ options: { id: 'mounted' } })))
  expect(readOccurrenceDetails(anchor('data-slot', 'card', host))).toEqual({
    type: 'slot', renderProps: {}, entries: [{ id: 'mounted', priority: 0 }],
  })
})

it('requires a matching factory outlet but accepts a missing definition and anonymous caller', () => {
  const host = fiber({})
  const element = anchor('data-slot-factory', 'column', host)
  link(fiber({ name: 'column', inputProps: {}, caller: null }), host)
  expect(readOccurrenceDetails(element)).toBeUndefined()
  const outlet = link(fiber({ name: 'column', inputProps: { label: 'title' }, caller: {} }), host)
  const expected = { type: 'factory', renderProps: { label: 'title' } }
  expect(readOccurrenceDetails(element)).toEqual(expected)
  link(outlet, host, fiber({ definition: { name: 'column', scope: 'root' } }))
  expect(readOccurrenceDetails(element)).toEqual(expected)
})

it('follows the current Fiber when a memo subtree is reused for a sibling update', () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const MemoOutlet = memo(TestOutlet)
  const memoElement = (value: number, module: string): ReactNode => {
    const props: TestEntryProps = {
      entry: { options: { id: 'memo' }, module },
      slotInjected: {},
      ownerProps: {},
      hookContext: undefined,
      hasHookContext: false,
    }
    return createElement(MemoOutlet, {
      slotKey: 'test.slot',
      ownerProps: { value },
      moduleName: '@test/owner',
      opts: {},
      declaredInline: false,
    }, createElement(TestEntry, props, createElement('div', { 'data-slot': 'test.slot' })))
  }
  let child = memoElement(0, '@test/old')
  function Parent({ tick }: { readonly tick: number }): ReactNode {
    return createElement(Fragment, null, child, createElement('span', null, String(tick)))
  }
  try {
    act(() => { root.render(createElement(Parent, { tick: 0 })) })
    child = memoElement(1, '@test/new')
    act(() => { root.render(createElement(Parent, { tick: 1 })) })
    act(() => { root.render(createElement(Parent, { tick: 2 })) })
    const element = container.querySelector<HTMLElement>('[data-slot="test.slot"]')
    expect(element).not.toBeNull()
    expect(readOccurrenceDetails(element!)).toEqual({
      type: 'slot',
      renderProps: { value: 1 },
      ownerModule: '@test/owner',
      entries: [{ id: 'memo', priority: 0, module: '@test/new' }],
    })
  } finally {
    act(() => { root.unmount() })
  }
})

it('keeps a never-updated subtree readable after its parent reuses it', () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const MemoOutlet = memo(TestOutlet)
  const entry: TestEntryProps = {
    entry: { options: { id: 'memo' }, module: '@test/stable' },
    slotInjected: {},
    ownerProps: {},
    hookContext: undefined,
    hasHookContext: false,
  }
  const child = createElement(MemoOutlet, {
    slotKey: 'test.slot',
    ownerProps: { value: 0 },
    moduleName: '@test/owner',
    opts: {},
    declaredInline: false,
  }, createElement(TestEntry, entry, createElement('div', { 'data-slot': 'test.slot' })))
  function Parent({ tick }: { readonly tick: number }): ReactNode {
    return createElement(Fragment, null, child, createElement('span', null, String(tick)))
  }
  try {
    act(() => { root.render(createElement(Parent, { tick: 0 })) })
    const element = container.querySelector<HTMLElement>('[data-slot="test.slot"]')
    expect(element).not.toBeNull()
    act(() => { root.render(createElement(Parent, { tick: 1 })) })
    expect(readOccurrenceDetails(element!)).toEqual({
      type: 'slot',
      renderProps: { value: 0 },
      ownerModule: '@test/owner',
      entries: [{ id: 'memo', priority: 0, module: '@test/stable' }],
    })
    act(() => { root.render(createElement(Parent, { tick: 2 })) })
    expect(readOccurrenceDetails(element!)).not.toBeUndefined()
  } finally {
    act(() => { root.unmount() })
  }
})
