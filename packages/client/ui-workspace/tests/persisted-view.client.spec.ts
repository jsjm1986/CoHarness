// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceViewStore } from '../src/client/stores.ts'

const KEY = 'dsh.workspace.view.v5'
const saved = {
  groupBy: 'flat', orderBy: 'manual', groupExpansion: { a: true },
  sessionOrderByAccount: { a: ['first'] }, sessionUpdatedAtByAccount: { a: { first: 1 } },
}

afterEach(() => { localStorage.removeItem(KEY) })

describe('workspace view preferences', () => {
  it('restores the saved v5 order before and after the archived filter was added', () => {
    for (const value of [saved, { ...saved, archivedFilter: 'only' }]) {
      localStorage.setItem(KEY, JSON.stringify(value))
      expect(createWorkspaceViewStore().create().getSnapshot()).toEqual(value)
    }
  })

  it.each([
    null, [], {}, { ...saved, groupBy: 'missing' }, { ...saved, orderBy: 0 },
    { ...saved, groupExpansion: { a: 1 } }, { ...saved, sessionOrderByAccount: { a: [false] } },
    { ...saved, sessionUpdatedAtByAccount: { a: null } }, { ...saved, sessionUpdatedAtByAccount: { a: { first: '1' } } },
    { ...saved, archivedFilter: 'missing' },
  ])('opens with editable defaults when the saved view is invalid (%#)', (value) => {
    localStorage.setItem(KEY, JSON.stringify(value))
    const view = createWorkspaceViewStore().create()
    expect(view.getSnapshot()).toEqual({
      groupBy: 'workspace', orderBy: 'updated', groupExpansion: {}, sessionOrderByAccount: {},
      sessionUpdatedAtByAccount: {}, archivedFilter: 'default',
    })
    view.actions.retainAccountKeys(['a'])
    view.actions.setGroupExpanded('a', true)
    expect(createWorkspaceViewStore().create().getSnapshot().groupExpansion).toEqual({ a: true })
  })
})
