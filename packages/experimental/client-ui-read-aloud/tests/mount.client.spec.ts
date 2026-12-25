// @vitest-environment jsdom
/** The reader, playback controls and the optional Remote share one Client lifetime. */
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import type { CloudDestination } from '@deepseek-ai/dsh-experimental-read-aloud/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply as marker } from '../src/index.ts'
import * as plugin from '../src/client/index.ts'
import type { ReadAloudActionInjected } from '../src/client/ReadAloudAction.tsx'
import type { ReadAloudNoticeInjected } from '../src/client/ReadAloudNotice.tsx'
import type { ReadAloudSettingsInjected } from '../src/client/ReadAloudSettings.tsx'
import { createPcmPlayer } from '../src/client/player.ts'

vi.mock('@deepseek-ai/dsh-experimental-read-aloud/remote', () => ({
  default: { package: '@deepseek-ai/dsh-experimental-read-aloud', descriptors: [] },
}))
vi.mock('../src/client/player.ts', () => ({ createPcmPlayer: vi.fn() }))

const cloud: CloudDestination = { providerId: 'voice' as CloudDestination['providerId'], destination: 'https://speech.invalid' }
const session = 'one' as SessionId
const message = 'reply' as MessageId

// The registry erases each component's injection type. Check the controls at their registered slots.
function assertAction(value: Record<string, unknown> | undefined): asserts value is Record<string, unknown> & ReadAloudActionInjected {
  assert(value && typeof value.toggle === 'function')
  assert(value.hooks && typeof value.hooks === 'object' && 'reader' in value.hooks && 'readAloudStatus' in value.hooks)
}

function assertNotice(value: Record<string, unknown> | undefined): asserts value is Record<string, unknown> & ReadAloudNoticeInjected {
  assert(value && typeof value.leave === 'function' && typeof value.dismissNotice === 'function')
  assert(value.hooks && typeof value.hooks === 'object' && 'reader' in value.hooks)
}

function assertSettings(value: Record<string, unknown> | undefined): asserts value is Record<string, unknown> & ReadAloudSettingsInjected {
  assert(value && typeof value.configure === 'function' && typeof value.toggleSample === 'function')
  assert(typeof value.stopSample === 'function' && typeof value.dismissSampleNotice === 'function')
  assert(value.hooks && typeof value.hooks === 'object' && 'reader' in value.hooks && 'readAloudStatus' in value.hooks)
}

async function fixture() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose(); vi.restoreAllMocks() })
  const unmount = vi.fn(async () => {})
  const dispose = vi.fn(async () => {})
  const enqueue = vi.fn(), close = vi.fn()
  vi.mocked(createPcmPlayer).mockReturnValue({ enqueue, bufferedSeconds: () => 0, close })
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount() { return unmount }
    $stream() {
      return { async* [Symbol.asyncIterator]() { yield* [] }, dispose }
    }
  }
  new Remote()
  const grant = async function* (_request: unknown, signal: AbortSignal) {
    yield 'grant'
    if (!signal.aborted) await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }
  const authorize = vi.fn(grant), authorizeSample = vi.fn(grant)
  const audio = async function* () { yield { pcm: 'AAA=' } }
  const synthesize = vi.fn(audio), sample = vi.fn(audio)
  const configure = vi.fn(async (): Promise<unknown> => ({ ok: true }))
  const plan = vi.fn(async (): Promise<unknown> => ({ ok: true, value: {
    seq: 1, segments: [{ start: 0, end: 1 }], voice: 'tone', dispatchBelowMs: 100, sampleRate: 16_000,
  } }))
  ctx.provide('remote.readAloud', { authorize, authorizeSample, synthesize, sample, configure, plan })
  ctx.provide('locale', new LocaleRuntime(ctx))
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: {
    'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
    'conversation.input.overlay': { kind: 'list', scope: 'session' },
    'plugins.item': { kind: 'list', scope: 'root' },
  } } as never, () => null)
  return { ctx, dispose, unmount, enqueue, close, authorize, authorizeSample, plan, configure, synthesize, sample }
}

it('mounts all three slots and releases status, playback and approvals on exit', async () => {
  marker()
  const b = await fixture()
  const active = b.ctx.plugin(plugin)
  await active
  const action = b.ctx.slots.entries('conversation.chat.assistant-actions')[0]?.inject?.(session as never)
  const notice = b.ctx.slots.entries('conversation.input.overlay')[0]?.inject?.(session as never)
  const [preferences] = b.ctx.slots.entries('plugins.item')
  assert(preferences)
  const settings = preferences.inject?.()
  assertAction(action)
  assertNotice(notice)
  assertSettings(settings)
  expect(resolveSlotLabel(preferences.options.label)).toBeTruthy()
  expect(settings.hooks.readAloudStatus).toBe(action.hooks.readAloudStatus)
  expect(notice.hooks.reader).toBe(action.hooks.reader)
  expect(settings.hooks.reader).toBe(action.hooks.reader)
  await settings.configure('tone')
  expect(b.configure).toHaveBeenCalledWith({ voice: 'tone' })
  b.configure.mockResolvedValueOnce({ ok: false, error: new Error('not saved') })
  await expect(settings.configure('tone')).rejects.toThrow('not saved')
  b.plan.mockResolvedValueOnce({ ok: false, error: new Error('missing reply') })
  action.toggle(message)
  await vi.waitFor(() => { expect(b.close).toHaveBeenCalledOnce() })
  expect(b.synthesize).not.toHaveBeenCalled()
  notice.dismissNotice(1)
  action.toggle(message, cloud)
  await vi.waitFor(() => { expect(b.enqueue).toHaveBeenCalledTimes(1) })
  expect(b.authorize).toHaveBeenCalledWith({ ...cloud, sessionId: session, messageId: message, purpose: 'read-reply' }, expect.any(AbortSignal))
  expect(b.synthesize).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session, messageId: message, grant: 'grant' }), expect.any(AbortSignal))
  notice.leave()
  settings.toggleSample({ voice: 'tone', language: 'zh', sampleRate: 16_000, approval: cloud })
  await vi.waitFor(() => { expect(b.enqueue).toHaveBeenCalledTimes(2) })
  expect(b.authorizeSample).toHaveBeenCalledWith({ ...cloud, voice: 'tone', language: 'zh', purpose: 'play-sample' }, expect.any(AbortSignal))
  expect(b.sample).toHaveBeenCalledWith({ voice: 'tone', language: 'zh', grant: 'grant' }, expect.any(AbortSignal))
  settings.stopSample()
  settings.dismissSampleNotice(1)
  await active.dispose()
  expect(b.ctx.slots.entries('plugins.item')).toHaveLength(0)
  expect(b.dispose).toHaveBeenCalledOnce()
  expect(b.unmount).toHaveBeenCalledOnce()
  expect(b.authorize.mock.calls[0]![1].aborted).toBe(true)
  expect(b.authorizeSample.mock.calls[0]![1].aborted).toBe(true)
})

it('withdraws the Remote after a failed UI mount', async () => {
  const b = await fixture()
  vi.spyOn(b.ctx.slots, 'inject').mockImplementationOnce(() => { throw new Error('slot unavailable') })
  await expect(plugin.apply(b.ctx)).rejects.toThrow('slot unavailable')
  expect(b.unmount).toHaveBeenCalledOnce()
})
