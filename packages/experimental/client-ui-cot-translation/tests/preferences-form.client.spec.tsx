// @vitest-environment jsdom
/** Preferences remain staged until one explicit Settings save. */
import type { TranslationProvider } from '@deepseek-ai/dsh-experimental-translator/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate, stubMutationScope } from '@deepseek-ai/dsh-client-test-runtime'
import { TranslationPreferencesForm } from '../src/client/preferences-form.ts'
import { TranslationSettings, type TranslationSettingsProps } from '../src/client/TranslationSettings.tsx'
import type { CotTranslationPreferences } from '../src/preferences.ts'
import { en, zh, formLabels } from '../src/client/locales.ts'

afterEach(cleanup)

it('requires an explicit choice for the displayed settings revision before a new save', async () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  const value = { provider: 'bing', targetLanguage: 'auto' } as const
  scope.publish({ status: 'ready', value, base: value, user: {}, writable: true, revision: 1 })
  const form = new TranslationPreferencesForm(scope.scope)
  const { hooks, ...actions } = form.inject()
  try {
    actions.edit('targetLanguage', 'ja')
    scope.mutate.mockImplementationOnce(async () => {
      scope.publish({ revision: 2 })
      throw new Error('changed')
    })
    actions.save()
    const snapshot = () => hooks.translationForm.getSnapshot()
    await vi.waitFor(() => { expect(snapshot()).toMatchObject({ failed: true, conflictRevision: 2 }) })
    actions.save()
    scope.publish({ revision: 3 })
    actions.keepDraft(2)
    expect(snapshot().conflictRevision).toBe(3)
    actions.keepDraft(3)
    expect(snapshot().targetLanguage.text).toBe('ja')
    expect(scope.mutate).toHaveBeenCalledTimes(1)
    actions.save()
    await vi.waitFor(() => { expect(snapshot().saving).toBe(false) })
    expect(scope.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['targetLanguage'], value: 'ja' }], 3)
    actions.edit('targetLanguage', 'en')
    scope.publish({ revision: 4 })
    actions.discard()
    expect(snapshot().conflictRevision).toBeUndefined()
    expect(snapshot().targetLanguage.text).toBe('auto')
  } finally { form.dispose() }
})

it('releases reverted fields and keeps the original revision for other edits', () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  const value = { provider: 'bing', targetLanguage: 'auto' } as const
  scope.publish({ status: 'ready', value, base: value, user: {}, writable: true, revision: 1 })
  const form = new TranslationPreferencesForm(scope.scope)
  const { hooks, ...actions } = form.inject()
  const state = () => hooks.translationForm.getSnapshot()
  try {
    actions.edit('provider', 'google')
    actions.edit('provider', 'bing')
    expect(state()).toMatchObject({ dirty: false, provider: { overridden: false } })
    scope.publish({ revision: 2 })
    expect(state().conflictRevision).toBeUndefined()
    actions.edit('targetLanguage', 'ja')
    actions.edit('provider', 'google')
    actions.edit('provider', 'bing')
    scope.publish({ revision: 3 })
    expect(state()).toMatchObject({ dirty: true, conflictRevision: 3, targetLanguage: { text: 'ja' }, provider: { overridden: false } })
    actions.save()
    expect(scope.mutate).not.toHaveBeenCalled()
  } finally { form.dispose() }
})

it.each([['Auto', 'auto'], [' AUTO ', 'auto'], ['auto', 'auto'], ['zh-Hant', 'zh-Hant']] as const)(
  'saves the language preference %s as %s', async (input, expected) => {
    const scope = stubMutationScope<CotTranslationPreferences>()
    const value = { provider: 'bing', targetLanguage: 'ja' } as const
    scope.publish({ status: 'ready', value, base: value, user: {}, writable: true, revision: 1 })
    const form = new TranslationPreferencesForm(scope.scope)
    try {
      const actions = form.inject()
      actions.edit('targetLanguage', input)
      actions.save()
      await vi.waitFor(() => {
        expect(scope.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['targetLanguage'], value: expected }], 1)
      })
    } finally { form.dispose() }
  },
)

it('stages provider and language together, rejects malformed codes, and resets the language', async () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  scope.publish({ status: 'ready', value: { provider: 'bing', targetLanguage: 'auto' },
    base: { provider: 'bing', targetLanguage: 'auto' }, user: {}, writable: true, revision: 7 })
  const form = new TranslationPreferencesForm(scope.scope), { hooks, ...actions } = form.inject()
  const props = { view: 'page' as const, ...actions,
    refreshProviders: vi.fn(), useAvailableProviders: bindSnapshotSelector(
      createSnapshotStore<readonly TranslationProvider[]>(['bing', 'google'])), useTranslationForm: bindSnapshotSelector(hooks.translationForm),
    t: ((key: keyof typeof en) => en[key]) } as TranslationSettingsProps
  const view = render(<TranslationSettings {...props} />)
  expect(view.getByLabelText(en.provider)).toHaveProperty('value', 'bing')
  expect(view.getByLabelText(en.targetLanguage)).toHaveProperty('value', 'auto')
  expect(view.getByText(en.privacy)).toBeTruthy()
  fireEvent.change(view.getByLabelText(en.provider), { target: { value: 'google' } })
  fireEvent.change(view.getByLabelText(en.targetLanguage), { target: { value: 'invalid code!' } })
  expect(view.getByRole('button', { name: en.save })).toHaveProperty('disabled', true)
  expect(scope.mutate).not.toHaveBeenCalled()
  fireEvent.change(view.getByLabelText(en.targetLanguage), { target: { value: 'zh-Hant' } })
  fireEvent.click(view.getByRole('button', { name: en.save }))
  await vi.waitFor(() => { expect(scope.mutate).toHaveBeenCalledWith([
    { op: 'set', path: ['provider'], value: 'google' }, { op: 'set', path: ['targetLanguage'], value: 'zh-Hant' },
  ], 7) })
  fireEvent.change(view.getByLabelText(en.targetLanguage), { target: { value: 'ja' } })
  fireEvent.click(view.getAllByRole('button', { name: en.reset }).at(-1)!)
  expect(view.getByLabelText(en.targetLanguage)).toHaveProperty('value', 'auto')
  view.unmount()
  form.dispose()
  expect(scope.listenerCount()).toBe(0)
})

it('uses the shared unavailable and read-only states and supplies both dictionaries', () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  const form = new TranslationPreferencesForm(scope.scope), { hooks, ...actions } = form.inject()
  try {
    expect(Object.keys(en)).toEqual(Object.keys(zh))
    expect(formLabels(makeTranslate(zh)).save).toBe('保存')
    const props = { view: 'page' as const, ...actions,
      refreshProviders: vi.fn(), useAvailableProviders: bindSnapshotSelector(
        createSnapshotStore<readonly TranslationProvider[]>(['bing', 'google'])), useTranslationForm: bindSnapshotSelector(hooks.translationForm),
      t: ((key: keyof typeof en) => en[key]) } as TranslationSettingsProps
    const view = render(<TranslationSettings {...props} />)
    expect(view.getByText(en.unavailable)).toBeTruthy()
    scope.publish({ status: 'ready', value: { provider: 'bing', targetLanguage: 'auto' } })
    view.rerender(<TranslationSettings {...props} />)
    expect(view.getByText(en.readOnly)).toBeTruthy()
    expect(view.getByLabelText(en.provider)).toHaveProperty('disabled', true)
    act(() => { scope.publish({ writable: true, revision: 5 }) })
    act(() => { actions.edit('targetLanguage', 'ja') })
    const save = view.getByRole('button', { name: en.save })
    expect(save).toHaveProperty('disabled', false)
    act(() => { scope.publish({ writable: false }) })
    expect(save).toHaveProperty('disabled', true)
    expect(view.getByText(en.readOnly)).toBeTruthy()
    expect(view.getByLabelText(en.targetLanguage)).toHaveProperty('value', 'ja')
    act(() => { scope.publish({ writable: true }) })
    expect(save).toHaveProperty('disabled', false)
    expect(scope.mutate).not.toHaveBeenCalled()
  } finally { form.dispose() }
})


it('reports provider overrides, rejects an invalid draft, and resets to the inherited choice', async () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  scope.publish({ status: 'ready', value: { provider: 'google', targetLanguage: 'auto' },
    base: { provider: 'bing', targetLanguage: 'auto' }, user: { provider: 'google' }, writable: true, revision: 3 })
  const form = new TranslationPreferencesForm(scope.scope), { hooks, ...actions } = form.inject()
  const props = { view: 'page' as const, ...actions,
    refreshProviders: vi.fn(), useAvailableProviders: bindSnapshotSelector(
      createSnapshotStore<readonly TranslationProvider[]>(['bing', 'google'])), useTranslationForm: bindSnapshotSelector(hooks.translationForm),
    t: ((key: keyof typeof en) => en[key]) } as TranslationSettingsProps
  const view = render(<TranslationSettings {...props} />)
  try {
    expect(view.getByText(en.overridden)).toBeTruthy()
    expect(view.getByRole('button', { name: en.reset })).toBeTruthy()
    actions.edit('provider', 'bing')
    expect(hooks.translationForm.getSnapshot().invalid).toBe(false)
    actions.edit('provider', 'unsupported')
    view.rerender(<TranslationSettings {...props} />)
    expect(view.getByText(en.invalidProvider)).toBeTruthy()
    expect(view.getByRole('button', { name: en.save })).toHaveProperty('disabled', true)
    actions.discard()
    view.rerender(<TranslationSettings {...props} />)
    fireEvent.click(view.getByRole('button', { name: en.reset }))
    expect(view.getByLabelText(en.provider)).toHaveProperty('value', 'bing')
    fireEvent.click(view.getByRole('button', { name: en.save }))
    await vi.waitFor(() => { expect(scope.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['provider'] }], 3) })
    actions.edit('provider', '')
    expect(hooks.translationForm.getSnapshot().invalid).toBe(false)
  } finally { view.unmount(); form.dispose() }
})


it('offers both version-free paid routes only when eligible and keeps selection staged until Save', async () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  scope.publish({ status: 'ready', value: { provider: 'bing', targetLanguage: 'auto' },
    base: { provider: 'bing', targetLanguage: 'auto' }, user: {}, writable: true, revision: 4 })
  const form = new TranslationPreferencesForm(scope.scope), { hooks, ...actions } = form.inject()
  const availability = createSnapshotStore<readonly TranslationProvider[]>(['bing', 'google', 'deepseek-account', 'deepseek-official'])
  const refreshProviders = vi.fn(), t: TranslationSettingsProps['t'] = makeTranslate(en)
  const props = { view: 'page' as const, ...actions, useTranslationForm: bindSnapshotSelector(hooks.translationForm),
    useAvailableProviders: bindSnapshotSelector(availability), refreshProviders, t } as TranslationSettingsProps
  const view = render(<TranslationSettings {...props} />)
  try {
    expect(refreshProviders).toHaveBeenCalledOnce()
    expect(view.getByLabelText(en.provider)).toHaveProperty('value', 'bing')
    expect(view.getByRole('option', { name: en.deepseekAccount })).toBeTruthy()
    expect(view.getByRole('option', { name: en.deepseekOfficial })).toBeTruthy()
    expect(en.deepseekAccount).not.toMatch(/v?4\.1/)
    expect(view.getByText(en.anonymousNotice)).toBeTruthy()
    expect(view.queryByText(en.paidNotice)).toBeNull()
    fireEvent.change(view.getByLabelText(en.provider), { target: { value: 'deepseek-account' } })
    expect(view.getByText(en.paidNotice)).toBeTruthy()
    expect(en.paidNotice).toContain('Each uncached fragment sends a separate paid')
    expect(en.paidNotice).toContain('Reopening reasoning reuses saved results')
    expect(zh.paidNotice).toContain('每个未缓存片段')
    expect(zh.paidNotice).toContain('重新展开会复用已保存的译文')
    expect(view.queryByText(en.anonymousNotice)).toBeNull()
    expect(scope.mutate).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: en.save }))
    await vi.waitFor(() => { expect(scope.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['provider'], value: 'deepseek-account' }], 4) })
    fireEvent.change(view.getByLabelText(en.provider), { target: { value: 'deepseek-official' } })
    expect(hooks.translationForm.getSnapshot().invalid).toBe(false)
    expect(view.getByText(en.paidNotice)).toBeTruthy()
  } finally { view.unmount(); form.dispose() }
})

it('keeps an unavailable paid choice disabled and offers repair or an explicit reset without selecting a free fallback', () => {
  const scope = stubMutationScope<CotTranslationPreferences>()
  scope.publish({ status: 'ready', value: { provider: 'deepseek-official', targetLanguage: 'auto' },
    base: { provider: 'bing', targetLanguage: 'auto' }, user: { provider: 'deepseek-official' }, writable: true, revision: 6 })
  const form = new TranslationPreferencesForm(scope.scope), { hooks, ...actions } = form.inject()
  const availability = createSnapshotStore<readonly TranslationProvider[]>(['bing', 'google'])
  const t: TranslationSettingsProps['t'] = makeTranslate(en)
  const props = { view: 'page' as const, ...actions, useTranslationForm: bindSnapshotSelector(hooks.translationForm),
    useAvailableProviders: bindSnapshotSelector(availability), refreshProviders: vi.fn(), t } as TranslationSettingsProps
  const view = render(<TranslationSettings {...props} />)
  try {
    expect(view.getByLabelText(en.provider)).toHaveProperty('value', 'deepseek-official')
    const selected = view.getByRole('option', { name: `${en.deepseekOfficial} — unavailable` })
    expect(selected).toHaveProperty('disabled', true)
    expect(view.queryByRole('option', { name: en.deepseekAccount })).toBeNull()
    expect(view.getByText(en.providerUnavailable)).toBeTruthy()
    expect(view.getByText(en.paidNotice)).toBeTruthy()
    expect(scope.mutate).not.toHaveBeenCalled()
    act(() => { availability.set(['bing', 'google', 'deepseek-official']) })
    expect(view.getByLabelText(en.provider)).toHaveProperty('value', 'deepseek-official')
    expect(view.getByRole('option', { name: en.deepseekOfficial })).toHaveProperty('disabled', false)
    expect(view.queryByText(en.providerUnavailable)).toBeNull()
    expect(scope.mutate).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: en.reset }))
    expect(view.getByLabelText(en.provider)).toHaveProperty('value', 'bing')
    expect(view.getByText(en.anonymousNotice)).toBeTruthy()
  } finally { view.unmount(); form.dispose() }
})
