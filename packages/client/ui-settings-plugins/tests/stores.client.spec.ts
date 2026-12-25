import { SubagentLimitsCardController, type SubagentLimitsSettings } from '../src/client/subagent-limits-card-controller.ts'
/**
 * The staged card form: what a draft shows before it is written, which wire
 * call a save reaches, and what happens to drafts the Host did not accept.
 */

import { describe, expect, it, vi } from 'vitest'
import { stubMutationScope, stubSettingsScope, type StubMutationScope, type StubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { CardForm, numberField, textField } from '../src/client/card-form.ts'
import { AgentLoopCardController, type AgentLoopSettings } from '../src/client/agent-loop-card-controller.ts'
import { BashCardController, type BashSettings } from '../src/client/bash-card-controller.ts'
import { WebSearchCardController, type WebSearchSettings } from '../src/client/web-search-card-controller.ts'

/** Make the stub behave like a Host that accepts every write. */
function acceptWrites<T>(host: StubSettingsScope<T>): void {
  const section = (): Record<string, unknown> => ({ ...host.scope.getSnapshot().value as object })
  const layer = (): Record<string, unknown> => ({ ...host.scope.getSnapshot().user as object })
  host.set.mockImplementation((field: string, value: unknown) => {
    host.publish({ value: { ...section(), [field]: value } as T, user: { ...layer(), [field]: value } })
    return Promise.resolve()
  })
  host.unset.mockImplementation((field: string) => {
    const user = Object.fromEntries(Object.entries(layer()).filter(([key]) => key !== field))
    const base = host.scope.getSnapshot().base as Record<string, unknown> | undefined
    host.publish({ value: { ...section(), [field]: base?.[field] } as T, user })
    return Promise.resolve()
  })
}

function credentialsApi(configured: boolean) {
  const describe = vi.fn(() => Promise.resolve({
    rpcId: 'c-1' as never,
    result: { ok: true as const, value: { credentials: { DEEPSEEK_API_KEY: { configured, writable: true } } } },
  }))
  const set = vi.fn(() => Promise.resolve({ rpcId: 'c-2' as never, result: { ok: true as const, value: {} } }))
  return { api: { credentials: { describe, set } } as never, describe, set }
}

describe('CardForm', () => {
  function form() {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [numberField('timeoutMs'), textField('baseURL')])
    host.publish({
      status: 'ready',
      writable: true,
      value: { timeoutMs: 60_000, baseURL: 'https://search.test/v1' },
      base: { timeoutMs: 60_000, baseURL: 'https://search.test/v1' },
      user: {},
    })
    return { host, subject }
  }

  it('shows the effective value and stays clean until something is staged', () => {
    const { subject } = form()

    expect(subject.field('timeoutMs')).toEqual({ text: '60000', overridden: false, invalid: false })
    expect(subject.shell()).toMatchObject({ available: true, writable: true, dirty: false, invalid: false })
  })

  it('marks a field the user layer carries as overridden', () => {
    const { host, subject } = form()

    host.publish({ value: { timeoutMs: 60_000 }, user: { timeoutMs: 60_000 } })

    // An override equal to the composition default is still an override.
    expect(subject.field('timeoutMs').overridden).toBe(true)
  })

  it('writes nothing until the form is saved', async () => {
    const { host, subject } = form()
    acceptWrites(host)

    subject.actions().edit('timeoutMs', '9000')

    expect(subject.field('timeoutMs')).toEqual({ text: '9000', overridden: true, invalid: false })
    expect(subject.shell().dirty).toBe(true)
    expect(host.set).not.toHaveBeenCalled()

    await subject.save()

    expect(host.set.mock.calls).toEqual([['timeoutMs', 9_000]])
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false, saving: false })
  })

  it('drops a draft that settles back on the value already shown', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    subject.actions().edit('timeoutMs', '60000')

    expect(subject.shell().dirty).toBe(false)
    await subject.save()

    expect(host.set).not.toHaveBeenCalled()
  })

  it.each(['edit', 'reset'])('forgets a reverted %s before another field is saved', async (action) => {
    const { host, subject } = form()
    acceptWrites(host)
    subject.actions().edit('timeoutMs', '9000')
    if (action === 'edit') subject.actions().edit('timeoutMs', '60000')
    else subject.actions().resetField('timeoutMs')
    expect(subject.shell().dirty).toBe(false)
    host.publish({ value: { timeoutMs: 15_000 }, user: { timeoutMs: 15_000 } })
    subject.actions().edit('baseURL', 'new')
    await subject.save()
    expect(host.unset).not.toHaveBeenCalled()
    expect(host.set.mock.calls).toEqual([['baseURL', 'new']])
    expect(subject.field('timeoutMs')).toMatchObject({ text: '15000', overridden: true })
  })

  it('refuses to save while a draft is not a value the field accepts', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', 'soon')

    expect(subject.field('timeoutMs')).toEqual({ text: 'soon', overridden: false, invalid: true })
    expect(subject.shell()).toMatchObject({ dirty: true, invalid: true })

    await subject.save()

    expect(host.set).not.toHaveBeenCalled()
    expect(subject.field('timeoutMs').text).toBe('soon')
  })

  it('stages a reset that clears the field only once saved', async () => {
    const { host, subject } = form()
    acceptWrites(host)
    host.publish({ value: { timeoutMs: 9_000 }, user: { timeoutMs: 9_000 } })

    subject.actions().resetField('timeoutMs')

    // The badge previews the save: the field will no longer be overridden.
    expect(subject.field('timeoutMs')).toEqual({ text: '60000', overridden: false, invalid: false })
    expect(host.unset).not.toHaveBeenCalled()

    await subject.save()

    expect(host.unset.mock.calls).toEqual([['timeoutMs']])
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false })
  })

  it('treats resetting an inherited field as no change at all', async () => {
    const { host, subject } = form()

    subject.actions().resetField('timeoutMs')

    expect(subject.shell().dirty).toBe(false)
    await subject.save()

    expect(host.unset).not.toHaveBeenCalled()
  })

  it('clears a number field by emptying it', async () => {
    const { host, subject } = form()
    acceptWrites(host)
    host.publish({ user: { timeoutMs: 9_000 } })

    subject.actions().edit('timeoutMs', '')

    expect(subject.field('timeoutMs')).toEqual({ text: '', overridden: false, invalid: false })
    await subject.save()

    expect(host.unset.mock.calls).toEqual([['timeoutMs']])
  })

  it('clears a text field by emptying it', async () => {
    const { host, subject } = form()
    acceptWrites(host)
    host.publish({ user: { baseURL: 'https://search.test/v1' } })

    subject.actions().edit('baseURL', '   ')
    await subject.save()

    expect(host.unset.mock.calls).toEqual([['baseURL']])
  })

  it('writes the trimmed text of a text field', async () => {
    const { host, subject } = form()
    acceptWrites(host)

    subject.actions().edit('baseURL', '  https://other.test  ')
    await subject.save()

    expect(host.set.mock.calls).toEqual([['baseURL', 'https://other.test']])
  })

  it('keeps the drafts a save did not land, and reports the failure', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    await subject.save()

    // The stub Host accepted the call without storing it, exactly as a
    // validator that refuses the value does.
    expect(host.set).toHaveBeenCalledWith('timeoutMs', 9_000)
    expect(subject.shell()).toMatchObject({ dirty: true, failed: true, saving: false })
    expect(subject.field('timeoutMs').text).toBe('9000')
  })

  it('reports a reset the Host did not apply as a failure', async () => {
    const { host, subject } = form()
    host.publish({ user: { timeoutMs: 9_000 } })

    subject.actions().resetField('timeoutMs')
    await subject.save()

    expect(host.unset).toHaveBeenCalledWith('timeoutMs')
    expect(subject.shell().failed).toBe(true)
  })

  it('clears the failure as soon as the user edits again', async () => {
    const { subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    await subject.save()
    expect(subject.shell().failed).toBe(true)

    subject.actions().edit('timeoutMs', '9001')

    expect(subject.shell().failed).toBe(false)
  })

  it('discards every staged edit', async () => {
    const { host, subject } = form()

    subject.actions().edit('timeoutMs', '9000')
    subject.actions().discard()

    expect(subject.field('timeoutMs').text).toBe('60000')
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false })

    // A discard with nothing staged publishes nothing.
    const before = subject.shell()
    subject.actions().discard()
    expect(subject.shell()).toEqual(before)

    await subject.save()
    expect(host.set).not.toHaveBeenCalled()
  })

  it('refuses a second save while one is in flight', async () => {
    const { host, subject } = form()
    acceptWrites(host)

    subject.actions().edit('timeoutMs', '9000')
    const first = subject.save()
    expect(subject.shell().saving).toBe(true)
    const second = subject.save()
    await Promise.all([first, second])

    expect(host.set).toHaveBeenCalledTimes(1)
  })

  it('keeps a newer draft when an earlier save finishes', async () => {
    const { host, subject } = form()
    const pending = Promise.withResolvers<undefined>()
    const set = vi.fn(async (_field: string, value: unknown) => {
      await pending.promise
      host.publish({ value: { timeoutMs: value }, user: { timeoutMs: value } })
    })
    host.scope.set = set
    subject.actions().edit('timeoutMs', '9000')
    const saving = subject.save()
    subject.actions().edit('timeoutMs', '12000')
    pending.resolve(undefined)
    await saving

    expect(set).toHaveBeenCalledExactlyOnceWith('timeoutMs', 9000)
    expect(subject.field('timeoutMs').text).toBe('12000')
    expect(subject.shell()).toMatchObject({ dirty: true, saving: false, failed: false })
  })

  it('settles a failed transport without losing drafts or submitting later fields', async () => {
    const { host, subject } = form()
    host.set.mockRejectedValueOnce(new Error('connection replaced'))
    subject.actions().edit('timeoutMs', '9000')
    subject.actions().edit('baseURL', 'https://other.test/v1')

    await expect(subject.save()).resolves.toBeUndefined()
    expect(host.set).toHaveBeenCalledExactlyOnceWith('timeoutMs', 9000)
    expect(subject.shell()).toMatchObject({ dirty: true, failed: true, saving: false })
    acceptWrites(host)
    await subject.save()
    expect(subject.shell()).toMatchObject({ dirty: false, failed: false, saving: false })
  })

  it('stops a queued save after the namespace loses write access', async () => {
    const { host, subject } = form()
    const pending = Promise.withResolvers<undefined>()
    const set = vi.fn(async (_field: string, value: unknown) => {
      await pending.promise
      host.publish({ value: { timeoutMs: value }, user: { timeoutMs: value }, writable: false })
    })
    host.scope.set = set
    subject.actions().edit('timeoutMs', '9000')
    subject.actions().edit('baseURL', 'https://other.test/v1')
    const saving = subject.save()
    pending.resolve(undefined)
    await saving

    expect(set).toHaveBeenCalledExactlyOnceWith('timeoutMs', 9000)
    expect(subject.shell()).toMatchObject({ dirty: true, failed: true, saving: false })
  })

  it('retains the owner explanation and does not submit a read-only draft', async () => {
    const { host, subject } = form()
    subject.actions().edit('timeoutMs', '9000')
    host.publish({ writable: false, writableReason: 'project' })
    await subject.save()
    expect(host.set).not.toHaveBeenCalled()
    expect(subject.shell()).toMatchObject({ writable: false, writableReason: 'project', dirty: true })
  })

  it('publishes a projection whenever the scope or a draft changes', () => {
    const { host, subject } = form()
    const store = subject.bind(() => subject.field('timeoutMs').text)
    expect(store.getSnapshot()).toBe('60000')

    host.publish({ value: { timeoutMs: 1_000 } })
    expect(store.getSnapshot()).toBe('1000')

    subject.actions().edit('timeoutMs', '2000')
    expect(store.getSnapshot()).toBe('2000')
  })

  it('refuses to address a field the card never declared', () => {
    const { subject } = form()

    expect(() => subject.field('nope')).toThrow('plugin card has no field nope')
  })

  it('renders an absent section value as an empty draft', () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [numberField('timeoutMs'), textField('baseURL')])

    host.publish({ status: 'ready', writable: true, value: {}, base: {}, user: undefined })

    expect(subject.field('timeoutMs').text).toBe('')
    expect(subject.field('baseURL').text).toBe('')
    expect(subject.shell().available).toBe(true)
  })

  it('stays unavailable while the namespace is not served', () => {
    const host = stubSettingsScope<Record<string, unknown>>()
    const subject = new CardForm(host.scope, [numberField('timeoutMs')])

    host.publish({ status: 'unavailable' })

    expect(subject.shell()).toMatchObject({ available: false, writable: false })
  })
})

describe('BashCardController', () => {
  it('projects both fields and saves them in one write pass', async () => {
    const host = stubSettingsScope<BashSettings>()
    acceptWrites(host)
    const controller = new BashCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { timeoutMs: 5_000, maxOutputBytes: 64_000 },
      base: { timeoutMs: 60_000, maxOutputBytes: 64_000 },
      user: { timeoutMs: 5_000 },
    })
    const face = controller.inject()

    expect(face.hooks.bashCard.getSnapshot()).toMatchObject({
      available: true,
      writable: true,
      dirty: false,
      timeoutMs: { text: '5000', overridden: true },
      maxOutputBytes: { text: '64000', overridden: false },
    })

    face.edit('timeoutMs', '9000')
    face.edit('maxOutputBytes', '1024')
    expect(face.hooks.bashCard.getSnapshot().dirty).toBe(true)

    face.save()
    await vi.waitFor(() => { expect(host.set).toHaveBeenCalledTimes(2) })

    expect(host.set.mock.calls).toEqual([['timeoutMs', 9_000], ['maxOutputBytes', 1_024]])
    expect(face.hooks.bashCard.getSnapshot().dirty).toBe(false)
  })

  it('stages a reset and applies it on save', async () => {
    const host = stubSettingsScope<BashSettings>()
    acceptWrites(host)
    const controller = new BashCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { timeoutMs: 5_000 },
      base: { timeoutMs: 60_000 },
      user: { timeoutMs: 5_000 },
    })
    const face = controller.inject()

    face.resetField('timeoutMs')
    expect(face.hooks.bashCard.getSnapshot().timeoutMs.text).toBe('60000')

    face.save()
    await vi.waitFor(() => { expect(host.unset).toHaveBeenCalledWith('timeoutMs') })

    expect(face.hooks.bashCard.getSnapshot()).toMatchObject({
      dirty: false,
      timeoutMs: { text: '60000', overridden: false },
    })
  })

  it('discards staged edits without writing', () => {
    const host = stubSettingsScope<BashSettings>()
    const controller = new BashCardController(host.scope)
    host.publish({ status: 'ready', writable: true, value: { timeoutMs: 5_000 }, user: {} })
    const face = controller.inject()

    face.edit('timeoutMs', '9000')
    face.discard()

    expect(face.hooks.bashCard.getSnapshot().timeoutMs.text).toBe('5000')
    expect(host.set).not.toHaveBeenCalled()
  })
})

describe('AgentLoopCardController', () => {
  it('saves the only field it owns', async () => {
    const host = stubSettingsScope<AgentLoopSettings>()
    acceptWrites(host)
    const controller = new AgentLoopCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { maxParallelToolCalls: 10 },
      base: { maxParallelToolCalls: 10 },
      user: {},
    })
    const face = controller.inject()

    face.edit('maxParallelToolCalls', '4')
    face.save()
    await vi.waitFor(() => { expect(host.set).toHaveBeenCalledWith('maxParallelToolCalls', 4) })

    expect(face.hooks.agentLoopCard.getSnapshot()).toMatchObject({
      dirty: false,
      maxParallelToolCalls: { text: '4', overridden: true },
    })
  })

  it('reports a read-only document so the card can disable its controls', () => {
    const host = stubSettingsScope<AgentLoopSettings>()
    const controller = new AgentLoopCardController(host.scope)

    host.publish({ status: 'ready', writable: false, value: { maxParallelToolCalls: 10 } })

    expect(controller.inject().hooks.agentLoopCard.getSnapshot().writable).toBe(false)
  })
})


/**
 * Three-scope fixture for the web-search card: `messages` is the test's stub;
 * the selection and API scopes stay unready so the switch section hides and
 * the card keeps its single-section behavior.
 */
/**
 * Host-accepting write spies: publish the staged field into the user layer as
 * a landed write would.
 */
function acceptScopeWrites<T>(host: StubSettingsScope<T>): void {
  host.set.mockImplementation((field: string, value: unknown) => {
    const user = { ...(host.scope.getSnapshot().user as Record<string, unknown> | undefined), [field]: value }
    const value_ = { ...(host.scope.getSnapshot().value as Record<string, unknown> | undefined), [field]: value }
    host.publish({ user, value: value_ as T })
    return Promise.resolve()
  })
  host.unset.mockImplementation((field: string) => {
    const user = { ...(host.scope.getSnapshot().user as Record<string, unknown> | undefined) }
    const value_ = { ...(host.scope.getSnapshot().value as Record<string, unknown> | undefined) }
    Reflect.deleteProperty(user, field)
    Reflect.deleteProperty(value_, field)
    host.publish({ user, value: value_ as T })
    return Promise.resolve()
  })
}

function acceptSelection(web: StubMutationScope<{ searchProvider?: string; fetchProvider?: string }>, onWrite?: () => void): void {
  web.mutate.mockImplementation((ops) => {
    onWrite?.()
    const { base, user } = web.scope.getSnapshot()
    const next: Record<string, unknown> = { ...user as Record<string, unknown> | undefined }
    for (const op of ops) {
      if (op.op === 'set') next[op.path[0]!] = op.value
      else Reflect.deleteProperty(next, op.path[0]!)
    }
    web.publish({ user: next, value: { ...base as { searchProvider?: string; fetchProvider?: string }, ...next } })
    return Promise.resolve()
  })
}

function webSearchScopes(host: StubSettingsScope<WebSearchSettings>) {
  // The shipped composition always serves `web` and mounts `web-deepseek-api`
  // beside the Messages provider, so both scopes start ready and writable.
  const web = stubMutationScope<{ searchProvider?: string; fetchProvider?: string }>()
  web.publish({ status: 'ready', writable: true, value: {}, base: { searchProvider: 'deepseek-official', fetchProvider: 'http' }, user: {} })
  const api = stubSettingsScope<{ apiKeyEnv?: string; baseURL?: string; count?: number }>()
  api.publish({ status: 'ready', writable: true, value: {}, user: {} })
  return { scopes: { web: web.scope, messages: host.scope, api: api.scope }, web, api }
}

describe('WebSearchCardController', () => {
  it('reads the credential state for the reference the tab names', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(true)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    const state = () => controller.inject().hooks.webSearchCard.getSnapshot()
    await controller.ensureCredential()
    await vi.waitFor(() => { expect(credentials.describe).toHaveBeenCalled() })

    host.publish({ status: 'ready', writable: true, value: { baseURL: 'https://search.test/v1' }, user: {} })
    await vi.waitFor(() => { expect(state().apiKeyConfigured).toBe(true) })

    expect(state()).toMatchObject({
      baseURL: { text: 'https://search.test/v1', overridden: false },
      apiKey: { text: '', overridden: false },
    })
  })

  it('writes the staged key through the credentials domain, never the settings section', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(false)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    host.publish({ status: 'ready', writable: true, value: {}, user: {} })
    const face = controller.inject()

    face.edit('apiKey', ' ds-secret ')
    expect(face.hooks.webSearchCard.getSnapshot().dirty).toBe(true)
    expect(credentials.set).not.toHaveBeenCalled()

    credentials.describe.mockImplementation(() => Promise.resolve({
      rpcId: 'c-1' as never,
      result: { ok: true as const, value: { credentials: { DEEPSEEK_API_KEY: { configured: true, writable: true } } } },
    }))
    face.save()
    await vi.waitFor(() => { expect(credentials.set).toHaveBeenCalled() })

    expect(credentials.set).toHaveBeenCalledWith({ ref: 'DEEPSEEK_API_KEY', value: 'ds-secret' })
    expect(host.set).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ dirty: false, apiKeyConfigured: true })
    })
  })

  it('keeps the stored key when the draft is left blank', () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(true)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    host.publish({ status: 'ready', writable: true, value: {}, user: {} })
    const face = controller.inject()

    face.edit('apiKey', '   ')

    expect(face.hooks.webSearchCard.getSnapshot().dirty).toBe(false)
    face.save()

    expect(credentials.set).not.toHaveBeenCalled()
  })

  it.each(['refused', 'disconnected'] as const)('retains a rejected replacement when an old key remains configured: %s', async (failure) => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(true)
    const set = vi.fn(async () => {
      if (failure === 'disconnected') throw new Error('offline')
      return { rpcId: 'c-2', result: { ok: false, error: { code: 'credentials-rejected', message: 'read only' } } }
    })
    const controller = new WebSearchCardController(
      webSearchScopes(host).scopes,
      { credentials: { describe: credentials.describe, set } } as never,
    )
    host.publish({ status: 'ready', writable: true, value: {}, user: {} })
    const face = controller.inject()
    await controller.ensureCredential()
    await vi.waitFor(() => { expect(face.hooks.webSearchCard.getSnapshot().apiKeyConfigured).toBe(true) })
    face.edit('apiKey', 'replacement-key')
    face.save()

    await vi.waitFor(() => {
      expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({
        dirty: true, failed: true, saving: false, apiKey: { text: 'replacement-key' }, apiKeyConfigured: true,
      })
    })
  })

  it('ignores an older credential read for the same reference', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(true)
    const older = Promise.withResolvers<Awaited<ReturnType<typeof credentials.describe>>>()
    credentials.describe.mockReturnValueOnce(older.promise)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    void controller.ensureCredential()
    await vi.waitFor(() => { expect(credentials.describe).toHaveBeenCalledOnce() })
    controller.refreshCredential('DEEPSEEK_API_KEY')
    const snapshot = () => controller.inject().hooks.webSearchCard.getSnapshot()
    await vi.waitFor(() => { expect(snapshot().apiKeyConfigured).toBe(true) })
    older.resolve({ rpcId: 'c-1' as never, result: { ok: true, value: { credentials: { DEEPSEEK_API_KEY: { configured: false, writable: true } } } } })
    await older.promise
    expect(snapshot().apiKeyConfigured).toBe(true)
  })

  it('re-reads when the Host reports the watched reference changed', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(false)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    host.publish({ status: 'ready', writable: true, value: {}, user: {} })
    await controller.ensureCredential()
    await vi.waitFor(() => { expect(credentials.describe).toHaveBeenCalled() })
    credentials.describe.mockClear()

    // Another reference is not this card's business.
    controller.refreshCredential('OTHER_KEY')
    expect(credentials.describe).not.toHaveBeenCalled()

    // A key written on another surface reaches this card only through this signal.
    credentials.describe.mockImplementation(() => Promise.resolve({
      rpcId: 'c-1' as never,
      result: { ok: true as const, value: { credentials: { DEEPSEEK_API_KEY: { configured: true, writable: true } } } },
    }))
    controller.refreshCredential('DEEPSEEK_API_KEY')

    await vi.waitFor(() => {
      expect(controller.inject().hooks.webSearchCard.getSnapshot().apiKeyConfigured).toBe(true)
    })
  })

  it('addresses the reference the tab declares rather than the default', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(false)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    host.publish({ status: 'ready', writable: true, value: { apiKeyEnv: 'SEARCH_KEY' }, user: {} })
    const face = controller.inject()

    face.edit('apiKey', 'ds-secret')
    face.save()
    await vi.waitFor(() => { expect(credentials.set).toHaveBeenCalled() })

    expect(credentials.set).toHaveBeenCalledWith({ ref: 'SEARCH_KEY', value: 'ds-secret' })
  })

  it('reports a key the Host did not store as a failed save', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const credentials = credentialsApi(false)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    host.publish({ status: 'ready', writable: true, value: {}, user: {} })
    const face = controller.inject()

    face.edit('apiKey', 'ds-secret')
    face.save()

    await vi.waitFor(() => {
      expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({ failed: true, dirty: true })
    })
  })

  it('keeps the card usable when the credential read fails', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const describe = vi.fn(() => Promise.reject(new Error('offline')))
    const set = vi.fn(() => Promise.reject(new Error('offline')))
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, { credentials: { describe, set } } as never)
    const face = controller.inject()
    await controller.ensureCredential()
    await vi.waitFor(() => { expect(describe).toHaveBeenCalled() })

    host.publish({ status: 'ready', writable: true, value: { baseURL: 'https://search.test/v1' }, user: {} })
    face.edit('apiKey', 'ds-secret')
    face.save()
    await vi.waitFor(() => { expect(set).toHaveBeenCalled() })

    expect(face.hooks.webSearchCard.getSnapshot()).toMatchObject({
      available: true,
      apiKeyConfigured: false,
      baseURL: { text: 'https://search.test/v1' },
    })
  })

  it('ignores a credential read the Host refused', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    const describe = vi.fn(() => Promise.resolve({
      rpcId: 'c-1' as never,
      result: { ok: false as const, error: { code: 'credentials-unavailable', message: 'no provider' } },
    }))
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, { credentials: { describe, set: vi.fn() } } as never)
    await controller.ensureCredential()
    await vi.waitFor(() => { expect(describe).toHaveBeenCalled() })

    expect(controller.inject().hooks.webSearchCard.getSnapshot().apiKeyConfigured).toBe(false)
  })

  it('saves the endpoint and the search budget together', async () => {
    const host = stubSettingsScope<WebSearchSettings>()
    acceptWrites(host)
    const credentials = credentialsApi(true)
    const controller = new WebSearchCardController(webSearchScopes(host).scopes, credentials.api)
    host.publish({ status: 'ready', writable: true, value: {}, base: {}, user: {} })
    const face = controller.inject()

    face.edit('baseURL', 'https://other.test')
    face.edit('maxUses', '3')
    face.save()
    await vi.waitFor(() => { expect(host.set).toHaveBeenCalledTimes(2) })

    expect(host.set.mock.calls).toEqual([['baseURL', 'https://other.test'], ['maxUses', 3]])
    expect(credentials.set).not.toHaveBeenCalled()
  })

  describe('API switch', () => {
    it('retains the explicit question choice across provider changes', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const { scopes, api, web } = webSearchScopes(host)
      acceptWrites(api)
      acceptSelection(web)
      const controller = new WebSearchCardController(scopes, credentialsApi(false).api)
      const face = controller.inject()
      face.setSearchApi(true)
      expect(face.hooks.webSearchCard.getSnapshot().sendOriginalQuestion).toBe(true)
      face.edit('sendOriginalQuestion', 'false')
      face.setSearchApi(false)
      face.setSearchApi(true)
      expect(face.hooks.webSearchCard.getSnapshot().sendOriginalQuestion).toBe(false)
      face.save()
      await vi.waitFor(() => { expect(api.set).toHaveBeenCalledWith('sendOriginalQuestion', false) })
      await controller.dispose()
    })

    it('saves automatic routing independently of manual providers and credentials', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      const credentials = credentialsApi(false)
      const { scopes, web } = webSearchScopes(host)
      acceptSelection(web)
      const value = { searchProvider: 'custom-search', fetchProvider: 'custom-fetch' }
      web.publish({ status: 'ready', writable: true, value, user: value })
      host.publish({ status: 'ready', writable: true, value: { maxUses: 5 } })
      const controller = new WebSearchCardController(scopes, credentials.api)
      const face = controller.inject()
      const state = () => face.hooks.webSearchCard.getSnapshot()
      expect(state().routeSearchByModel).toBe(false)
      face.edit('routeSearchByModel', 'true')
      face.discard()
      expect(state().routeSearchByModel).toBe(false)
      for (const enabled of [true, false]) {
        face.edit('routeSearchByModel', String(enabled))
        face.save()
        await vi.waitFor(() => { expect(state()).toMatchObject({ dirty: false, saving: false, routeSearchByModel: enabled }) })
        expect(web.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['routeSearchByModel'], value: enabled }])
        expect(web.scope.getSnapshot().value).toMatchObject(value)
      }
      await controller.dispose()
    })

    it('stages both provider selections, discards them, and clears them back to the shipped defaults', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      const credentials = credentialsApi(false)
      const { scopes, web } = webSearchScopes(host)
      acceptSelection(web)
      const controller = new WebSearchCardController(scopes, credentials.api)
      host.publish({ status: 'ready', writable: true, value: { baseURL: 'https://messages.test/v1', maxUses: 5 }, user: { baseURL: 'https://messages.test/v1' } })
      const state = () => controller.inject().hooks.webSearchCard.getSnapshot()
      expect(state()).toMatchObject({ apiSwitchAvailable: true, useSearchApi: false })
      const face = controller.inject()
      face.setSearchApi(true)
      expect(state()).toMatchObject({ useSearchApi: true, dirty: true, baseURL: { text: '' } })
      expect(web.mutate).not.toHaveBeenCalled()
      face.discard()
      expect(state().useSearchApi).toBe(false)
      face.setSearchApi(true)
      face.save()
      await vi.waitFor(() => { expect(state()).toMatchObject({ dirty: false, saving: false, failed: false }) })
      expect(web.mutate.mock.calls).toEqual([[[
        { op: 'set', path: ['searchProvider'], value: 'deepseek-search-api' },
        { op: 'set', path: ['fetchProvider'], value: 'deepseek-fetch-api' },
      ]]])
      web.publish({ status: 'ready', writable: true, value: { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' }, user: { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' } })
      expect(state().useSearchApi).toBe(true)
      face.setSearchApi(false)
      face.save()
      await vi.waitFor(() => { expect(state()).toMatchObject({ dirty: false, saving: false, failed: false }) })
      expect(web.mutate).toHaveBeenLastCalledWith([
        { op: 'unset', path: ['searchProvider'] },
        { op: 'unset', path: ['fetchProvider'] },
      ])
      await controller.dispose()
    })

    it('writes explicit Messages selections when the deployment composes the APIs', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      const credentials = credentialsApi(false)
      const web = stubMutationScope<{ searchProvider?: string; fetchProvider?: string }>()
      const composed = { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' }
      web.publish({ status: 'ready', writable: true, value: composed, base: composed, user: {} })
      const api = stubSettingsScope<{ apiKeyEnv?: string; baseURL?: string; count?: number }>()
      api.publish({ status: 'ready', writable: true, value: {}, user: {} })
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      acceptSelection(web)
      acceptScopeWrites(api)
      acceptScopeWrites(host)
      const controller = new WebSearchCardController(
        { web: web.scope, messages: host.scope, api: api.scope }, credentials.api)
      const face = controller.inject()
      const state = () => face.hooks.webSearchCard.getSnapshot()
      expect(state().useSearchApi).toBe(true)
      face.setSearchApi(false)
      face.save()
      await vi.waitFor(() => { expect(state()).toMatchObject({ dirty: false, saving: false, failed: false }) })
      expect(web.mutate.mock.calls).toEqual([[[
        { op: 'set', path: ['searchProvider'], value: 'deepseek-official' },
        { op: 'set', path: ['fetchProvider'], value: 'http' },
      ]]])
      face.setSearchApi(true)
      face.save()
      await vi.waitFor(() => { expect(state()).toMatchObject({ dirty: false, saving: false, failed: false }) })
      expect(web.mutate).toHaveBeenLastCalledWith([
        { op: 'unset', path: ['searchProvider'] },
        { op: 'unset', path: ['fetchProvider'] },
      ])
      await controller.dispose()
    })

    it('keeps both provider drafts after a refused switch and retries them together', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const { scopes, web } = webSearchScopes(host)
      const controller = new WebSearchCardController(scopes, credentialsApi(false).api)
      const face = controller.inject()
      const state = () => face.hooks.webSearchCard.getSnapshot()
      face.setSearchApi(true)
      face.save()
      await vi.waitFor(() => { expect(state()).toMatchObject({ failed: true, dirty: true }) })
      expect(web.scope.getSnapshot().user).toEqual({})
      expect(web.mutate.mock.calls[0]?.[0]).toHaveLength(2)
      acceptSelection(web)
      face.save()
      await vi.waitFor(() => { expect(state()).toMatchObject({ failed: false, dirty: false }) })
      expect(web.mutate.mock.calls[1]).toEqual(web.mutate.mock.calls[0])
      await controller.dispose()
    })

    it('saves the selected API section before the selection that starts using it', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const credentials = credentialsApi(false)
      const { scopes, web, api } = webSearchScopes(host)
      const order: string[] = []
      api.set.mockImplementation((field: string, value: unknown) => { order.push('api'); api.publish({ user: { [field]: value } }); return Promise.resolve() })
      api.unset.mockImplementation(() => { api.publish({ user: {} }); return Promise.resolve() })
      acceptSelection(web, () => { order.push('web') })
      const controller = new WebSearchCardController(scopes, credentials.api)
      const face = controller.inject()
      face.setSearchApi(true)
      face.edit('baseURL', 'https://search-api.test/v1/tools')
      face.save()
      await vi.waitFor(() => { expect(order).toEqual(['api', 'web']) })
      await controller.dispose()
    })

    it('keeps the selection staged when a provider section refuses its save', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const credentials = credentialsApi(false)
      const { scopes, web, api } = webSearchScopes(host)
      // The Host rejects the write: store() reads the user layer and finds nothing stored.
      api.set.mockImplementation(() => Promise.resolve())
      const controller = new WebSearchCardController(scopes, credentials.api)
      const face = controller.inject()
      const state = () => face.hooks.webSearchCard.getSnapshot()
      face.setSearchApi(true)
      face.edit('count', '20')
      face.save()
      await vi.waitFor(() => { expect(state().failed).toBe(true) })
      expect(web.mutate).not.toHaveBeenCalled()
      expect(state()).toMatchObject({ useSearchApi: true, dirty: true, apiSwitchBlocked: true })
      await controller.dispose()
    })

    it('locks the API switch while an invalid edit is staged', async () => {
      const host = stubSettingsScope<WebSearchSettings>()
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const credentials = credentialsApi(false)
      const { scopes } = webSearchScopes(host)
      const controller = new WebSearchCardController(scopes, credentials.api)
      const face = controller.inject()
      const state = () => face.hooks.webSearchCard.getSnapshot()
      expect(state().apiSwitchBlocked).toBe(false)
      face.edit('maxUses', 'many')
      expect(state()).toMatchObject({ invalid: true, apiSwitchBlocked: true })
      face.save()
      expect(host.set).not.toHaveBeenCalled()
      face.discard()
      expect(state().apiSwitchBlocked).toBe(false)
      await controller.dispose()
    })

    it.each(['web', 'api'] as const)('hides the switch and shows Messages settings while %s is not served', async (missing) => {
      const host = stubSettingsScope<WebSearchSettings>()
      host.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const credentials = credentialsApi(false)
      const web = stubMutationScope<{ searchProvider?: string }>()
      const api = stubSettingsScope<{ apiKeyEnv?: string; baseURL?: string; count?: number }>()
      web.publish({ status: 'ready', writable: true, value: { searchProvider: 'deepseek-search-api' }, user: {} })
      api.publish({ status: 'ready', writable: true, value: {}, user: {} })
      const { [missing]: _missing, ...served } = { web, api }
      const scopes = {
        web: (missing === 'web' ? stubMutationScope<{ searchProvider?: string }>() : web).scope,
        messages: host.scope,
        api: (missing === 'api' ? stubSettingsScope<{ apiKeyEnv?: string; baseURL?: string; count?: number }>() : api).scope,
      }
      void served
      const controller = new WebSearchCardController(scopes, credentials.api)
      const state = () => controller.inject().hooks.webSearchCard.getSnapshot()
      await vi.waitFor(() => { expect(state().available).toBe(true) })
      expect(state()).toMatchObject({ apiSwitchAvailable: false, useSearchApi: false })
      await controller.dispose()
    })
  })
})

describe('SubagentLimitsCardController', () => {
  it('validates staged limits, saves them, and restores composed defaults', async () => {
    const host = stubSettingsScope<SubagentLimitsSettings>()
    const face = new SubagentLimitsCardController(host.scope).inject()
    const state = () => face.hooks.subagentLimitsCard.getSnapshot()
    host.publish({ status: 'ready', writable: true, value: { maxDepth: 3, maxActiveSubagents: 8 }, base: { maxDepth: 3, maxActiveSubagents: 8 }, user: {} })
    acceptWrites(host)
    expect(state().maxActiveSubagents.text).toBe('8')
    for (const draft of ['-1', '1.5', '9007199254740992', 'wat', '-0']) {
      face.edit('maxDepth', draft)
      expect(state().invalid).toBe(true)
    }
    face.edit('maxDepth', '0')
    face.edit('maxActiveSubagents', '0')
    expect(state().invalid).toBe(true)
    face.edit('maxActiveSubagents', '12')
    expect(host.set).not.toHaveBeenCalled()
    face.save()
    await vi.waitFor(() => { expect(state().saving).toBe(false) })
    expect(host.scope.getSnapshot().value).toEqual({ maxDepth: 0, maxActiveSubagents: 12 })
    face.resetField('maxDepth')
    face.edit('maxActiveSubagents', '')
    expect(state().invalid).toBe(false)
    face.save()
    await vi.waitFor(() => { expect(state().saving).toBe(false) })
    expect(host.scope.getSnapshot().value).toEqual({ maxDepth: 3, maxActiveSubagents: 8 })
  })
})
