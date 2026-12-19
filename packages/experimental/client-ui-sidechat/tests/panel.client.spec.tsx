// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionSummary } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import * as plugin from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'

const header = 'conversation.session.header.actions'
const actions = 'conversation.chat.assistant-actions'
const messageId = 'result' as MessageId

function Frame({ renderSlot, SessionProvider }: PropsRenderSlots<typeof header | typeof actions>) {
  return (
    <>
      <SessionProvider>{() => renderSlot(header, {})}</SessionProvider>
      <SessionProvider sessionId={'side' as SessionId}>{() => renderSlot(actions, { messageId })}</SessionProvider>
    </>
  )
}

async function setup() {
  const runtime = await SlotTestRuntime.create()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(async () => { await runtime.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
  const { ctx, sessions } = runtime
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  locale.setLocale('en')
  const archiveSession = vi.fn(async () => {})
  const unarchiveSession = vi.fn(async () => {})
  const rename = vi.fn(async (title: string) => ({ ok: true as const, value: { title, seq: 1 } }))
  const append = vi.fn(() => true)
  const open = vi.fn((_id: SessionId) => true as const)
  const main = await sessions.add({ id: 'main', summary: { projectId: 7 } })
  const projectionValues: NonNullable<SessionSummary['projectionValues']> & { sideConversation: boolean } = { sideConversation: true }
  const side = await sessions.add({
    id: 'side', session: { rename },
    summary: { parentId: main, projectId: 7, projectionValues },
  }, { current: false })
  const fork = vi.spyOn(sessions, 'fork').mockResolvedValue(side)
  ctx.on('workspace/open-session-aside', open)
  runtime.provide('uiWorkspace', { archiveSession, unarchiveSession })
  runtime.provide('conversation', { captureDraftAppender: () => append })
  const dispose = vi.fn()
  const command = vi.fn((_entry: Parameters<typeof ctx.commandUi.register>[0]) => dispose)
  const shortcut = vi.fn((_entry: Parameters<typeof ctx.shortcuts.register>[0]) => dispose)
  const activity = vi.fn((_entry: Parameters<typeof ctx.sessionPanelActivities.register>[0]) => dispose)
  runtime.provide('commandUi', { register: command })
  runtime.provide('shortcuts', { register: shortcut })
  runtime.provide('sessionPanelActivities', { register: activity })
  await runtime.root.declare({
    [header]: { kind: 'list', scope: 'session' },
    [actions]: { kind: 'list', scope: 'session' },
  }, Frame)
  const feature = await runtime.mount(plugin)
  const view = runtime.renderRoot()
  const button = (name: string) => view.getByRole('button', { name }) as HTMLButtonElement
  const click = async (name: string) => { await act(async () => { button(name).click() }) }
  const [registeredCommand] = command.mock.calls
  const [registeredShortcut] = shortcut.mock.calls
  const [registeredActivity] = activity.mock.calls
  if (!registeredCommand || !registeredShortcut || !registeredActivity) throw new Error('Missing side conversation contribution')
  return {
    sessions, side, main, archiveSession, unarchiveSession, rename, open, append, fork,
    command: registeredCommand[0], shortcut: registeredShortcut[0], activity: registeredActivity[0],
    feature, dispose, view, button, click,
  }
}

it('keeps archive confirmation, undo and navigation bound to the displayed side conversation', async () => {
  const { sessions, side, click, view, archiveSession, unarchiveSession, open, button, fork } = await setup()
  await click(en.title)
  await sessions.updateSummary(side, { running: true })
  expect(button(en.archive).disabled).toBe(true)
  await sessions.updateSummary(side, { running: false })
  await click(en.archive)
  await click(en.cancel)
  expect(archiveSession).not.toHaveBeenCalled()
  await click(en.archive)
  await click(en.confirm)
  expect(archiveSession).toHaveBeenCalledExactlyOnceWith(side)
  await click(en.undo)
  expect(unarchiveSession).toHaveBeenCalledExactlyOnceWith(side)
  await sessions.updateSummary(side, { pendingInteraction: 'approval' })
  expect(button(en.archive).disabled).toBe(true)
  await click('side')
  expect(open).toHaveBeenCalledExactlyOnceWith(side)
  expect(view.queryByRole('dialog')).toBeNull()
  await click(en.title)
  await click(en.command)
  expect(fork).toHaveBeenCalledTimes(1)
  await sessions.updateSummary(side, { projectId: 9 })
  expect(button(en.title).textContent).not.toContain('1')
  await sessions.setCurrent(side)
  expect(view.queryByRole('button', { name: en.title })).toBeNull()
})

it('copies only the child ID and reports a refused clipboard write without exposing the error', async () => {
  const writeText = vi.fn(async () => {})
  const { click, view, side } = await setup()
  const clipboard = { writeText }
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
  onTestFinished(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  await click(en.title)
  await click(en.copy)
  expect(writeText).toHaveBeenCalledExactlyOnceWith(side)
  expect(view.getByRole('status').textContent).toBe(en.copied)
  writeText.mockRejectedValueOnce(new Error('private clipboard error'))
  await click(en.copy)
  expect(view.getByRole('status').textContent).toBe(en.failed)
  await click(en.close)
  expect(view.getByRole('status').textContent).toBe(en.failed)
})

it('trims a proposed title, disables empty names and releases the session after renaming', async () => {
  const { click, view, side, sessions, button, rename } = await setup()
  await click(en.title)
  await click(en.rename)
  const input = view.getByRole('textbox', { name: en.rename })
  const change = (value: string) => {
    act(() => {
      Reflect.set(HTMLInputElement.prototype, 'value', value, input)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  change('   ')
  expect(button(en.save).disabled).toBe(true)
  change('  Branch A  ')
  await click(en.save)
  expect(rename).toHaveBeenCalledExactlyOnceWith('Branch A')
  expect(sessions.retainInfo(side).getSnapshot().retainedBy.controllerOperation).toBeUndefined()
})

it('quotes only visible answer text into the parent draft and hides the action after a project switch', async () => {
  const { click, view, append, sessions, side } = await setup()
  const action = () => view.queryByRole('button', { name: en.insert })
  expect(action()).toBeNull()
  await sessions.updateSnapshot(side, (snapshot) => {
    snapshot.nodes = [{
      kind: 'assistant', seq: 1, step: 0, turn: 1, time: 0, messageId, blocks: [{ kind: 'reasoning', text: 'hidden' }],
    }]
  })
  expect(action()).toBeNull()
  await sessions.updateSnapshot(side, (snapshot) => {
    snapshot.nodes = [{
      kind: 'assistant', seq: 1, step: 0, turn: 1, time: 0, messageId,
      blocks: [{ kind: 'text', text: 'One' }, { kind: 'reasoning', text: 'hidden' }, { kind: 'text', text: '/two' }],
    }]
  })
  await click(en.insert)
  expect(append).toHaveBeenCalledExactlyOnceWith('> One\n> /two')
  expect(view.getByRole('status').textContent).toBe(en.inserted)
  append.mockReturnValueOnce(false)
  await click(en.insert)
  expect(view.getByRole('status').textContent).toBe(en.failed)
  await sessions.updateSummary(side, { projectId: 9 })
  expect(action()).toBeNull()
  await sessions.updateSummary(side, { projectId: 7 })
  expect(action()).not.toBeNull()
  await sessions.updateSummary(side, { executionRestriction: 'recovery-read-only' })
  expect(action()).toBeNull()
  expect(append).toHaveBeenCalledTimes(2)
  await sessions.setCurrent(undefined)
  expect(action()).toBeNull()
})

it('binds the command, shortcut and activity to the parent and releases them on unload', async () => {
  const { command, shortcut, activity, feature, sessions, main, side, fork, dispose } = await setup()
  if (typeof command.label !== 'function' || typeof command.description !== 'function') throw new Error('Missing localized labels')
  expect([command.label(), command.description(), command.available({ sessionId: main })]).toEqual([en.command, en.description, true])
  expect([activity.title(), shortcut.label()]).toEqual([en.title, en.title])
  const aside = document.createElement('div')
  aside.dataset.sidebarChat = ''
  const resolve = (target: Element | null) => shortcut.resolve({ region: 'page', modal: null, target })
  expect(resolve(aside)).toEqual({ status: 'blocked', reason: en.noSession })
  const action = resolve(null)
  if (action.status !== 'handled' || command.ui.kind !== 'action') throw new Error('Expected available side actions')
  await act(async () => { action.run() })
  expect(fork).toHaveBeenCalledExactlyOnceWith({ sessionId: main, forkPurpose: 'sidechat' })
  const { ui } = command
  await act(async () => { ui.run({ sessionId: main }) })
  expect(fork).toHaveBeenCalledTimes(2)
  await sessions.setCurrent(side)
  expect(resolve(null).status).toBe('blocked')
  await sessions.setCurrent(undefined)
  expect(resolve(null).status).toBe('blocked')
  await feature.dispose()
  expect(dispose).toHaveBeenCalledTimes(3)
})
