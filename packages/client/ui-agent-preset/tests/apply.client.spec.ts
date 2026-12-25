/**
 * Registration: the General row, the settings section, the new-session chip,
 * and the header label all come from one apply, and each defers until the slot
 * it fills has been declared. A pushed settings change refreshes the surfaces
 * that are already showing, so a default set from one converges the other.
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { SlotRegistry } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as settingsApply, inject as settingsInject } from '@deepseek-ai/dsh-client-ui-settings/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-agent-preset/client'
import { AgentPresetLabel } from '../src/client/AgentPresetLabel.tsx'
import type { AgentPresetLabelInjected } from '../src/client/AgentPresetLabel.tsx'
import { AgentPresetRow } from '../src/client/AgentPresetRow.tsx'
import type { AgentPresetRowInjected } from '../src/client/AgentPresetRow.tsx'
import { AgentPresetSection } from '../src/client/AgentPresetSection.tsx'
import type { AgentPresetSectionInjected } from '../src/client/AgentPresetSection.tsx'
import { CreatePluginMenuItem } from '../src/client/CreatePluginMenuItem.tsx'
import type { CreatePluginMenuItemInjected } from '../src/client/CreatePluginMenuItem.tsx'
import { AgentPresetSeat } from '../src/client/AgentPresetSeat.tsx'
import type { AgentPresetSeatInjected } from '../src/client/AgentPresetSeat.tsx'
import { AgentPresetSeatController } from '../src/client/seat-store.ts'
import { apply as nodeApply } from '../src/index.ts'
import { DeveloperToolsSettingsSchema } from '@deepseek-ai/dsh-client-ui-settings'

/** Serialized section schema the Host would serve for the `ui-settings` namespace. */
const DEVELOPER_TOOLS_ENVELOPE = DeveloperToolsSettingsSchema.toJSON()

// These specs assert the shipped Chinese copy. The lane has no jsdom `window`,
// so browser-language detection never runs and a fresh LocaleRuntime opens on
// FALLBACK_LOCALE (en); each bench stages zh explicitly on the locale instead.

const ROSTER_ONE = {
  ok: true as const,
  value: {
    presets: [{ id: 'standard', trust: 'system', isDefault: true }],
    authorable: true,
    modeSelectionEnabled: true,
  },
}

/** The roster after this browser copied one preset of its own. */
const ROSTER_AUTHORED = {
  ok: true as const,
  value: {
    presets: [
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'mine', trust: 'user', isDefault: false },
    ],
    authorable: true,
    modeSelectionEnabled: true,
  },
}

/** The same roster with a second preset carrying the default. */
const ROSTER_MOVED = {
  ok: true as const,
  value: {
    presets: [
      { id: 'standard', trust: 'system', isDefault: false },
      { id: 'minimal', trust: 'system', isDefault: true },
    ],
    authorable: true,
    modeSelectionEnabled: true,
  },
}

/** The deployment while mode selection is disabled: the composition default governs. */
const ROSTER_HIDDEN = {
  ok: true as const,
  value: {
    presets: [{ id: 'standard', trust: 'system', isDefault: true }],
    authorable: true,
    modeSelectionEnabled: false,
  },
}

async function bench(
  hostSnapshot: unknown = { canOpenPath: true, executionAuthorityRequired: false },
  options: { failSettingsUpdate?: boolean; deferSettingsUpdate?: Promise<void>; isLoopback?: boolean } = {},
) {
  const ctx = new Context()
  // The host's answer, mutable so a spec can move the default the way the
  // settings surface does and watch who re-reads it.
  let ROSTER:
    typeof ROSTER_ONE | typeof ROSTER_MOVED | typeof ROSTER_AUTHORED | typeof ROSTER_HIDDEN
      = ROSTER_ONE
  const moveDefault = (): void => { ROSTER = ROSTER_MOVED }
  // The namespace's two persisted fields; the roster derives its effective
  // default and its picker flag from them exactly as the Host does.
  let savedDefault = 'standard'
  let selectionEnabled = true
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  // The plugins inject `remote`; forwarded events reach them through the
  // same `$dispatch` handoff the connection sink makes.
  const remote = new TestRemote(ctx) as TestRemote & {
    agentPresets: Record<string, (...args: never[]) => Promise<unknown>>
  }
  const calls: string[] = []
  // The generated agentPresets namespace, mounted the way the assembled Client
  // Remote would expose it: one object under both ctx.remote.agentPresets and
  // the remote.agentPresets service key the plugin injects.
  const agentPresetsNs = {
    list: () => { calls.push('list'); return Promise.resolve(ROSTER) },
    read: () => Promise.resolve({
      ok: true as const,
      value: { agentPreset: 'standard', trust: 'system', content: '' },
    }),
    copy: (_from: string, id: string) => {
      calls.push(`copy:${id}`)
      // The host's roster now contains it, which is the whole point of the
      // copy and what every surface must converge on.
      ROSTER = ROSTER_AUTHORED
      return Promise.resolve({ ok: true as const, value: undefined })
    },
    deletePreset: () => Promise.resolve({ ok: true as const, value: undefined }),
    select: (_sessionId: string, agentPreset: string) => {
      calls.push(`select:${agentPreset}`)
      return Promise.resolve({ ok: true as const, value: agentPreset })
    },
  }
  remote.agentPresets = agentPresetsNs
  ctx.provide('remote.agentPresets', agentPresetsNs as never)
  ctx.provide('connection', {
    api: {
      agentPresets: {
        openDocument: (payload: { agentPreset: string }) => {
          calls.push(`openDocument:${payload.agentPreset}`)
          return Promise.resolve({ rpcId: 'r', result: { ok: true as const, value: { opened: true as const } } })
        },
      },
      settings: {
        // The row reads this to learn whether this browser may write at all.
        describe: () => Promise.resolve({
          rpcId: 'r',
          result: { ok: true as const, value: {
            writable: true,
            hasDocument: true,
            namespaces: [{
              ns: 'ui-settings',
              schema: DEVELOPER_TOOLS_ENVELOPE,
              value: { enabled: false },
              applies: 'live' as const,
              secrets: [],
              revision: 0,
            }],
          } },
        }),
        update: async (payload: { patch: { default?: unknown; modeSelectionEnabled?: unknown } }) => {
          calls.push(`settings:${JSON.stringify(payload.patch)}`)
          await options.deferSettingsUpdate
          if (options.failSettingsUpdate === true) {
            return Promise.resolve({
              rpcId: 'r',
              result: { ok: false as const, error: { code: 'internal', message: 'settings write disconnected', details: {} } },
            })
          }
          if (typeof payload.patch.default === 'string') savedDefault = payload.patch.default
          if (typeof payload.patch.modeSelectionEnabled === 'boolean') {
            selectionEnabled = payload.patch.modeSelectionEnabled
          }
          ROSTER = !selectionEnabled
            ? ROSTER_HIDDEN
            : savedDefault === 'minimal' ? ROSTER_MOVED : ROSTER_ONE
          return Promise.resolve({ rpcId: 'r', result: { ok: true as const, value: {} } })
        },
      },
    },
    isLoopback: options.isLoopback ?? true,
    hostDescription: { getSnapshot: () => hostSnapshot },
  } as never)
  await ctx.plugin({ inject: [...settingsInject], apply: settingsApply }).await()
  return { ctx, slots: ctx.get('slots') as SlotRegistry, calls, moveDefault }
}

/** Call a slot entry's erased inject face; the caller asserts the declared injected type. */
function callInject(entry: { inject?: unknown } | undefined, ...args: unknown[]): unknown {
  if (typeof entry?.inject !== 'function') throw new Error('slot entry declares no inject face')
  return (entry.inject as (...args: unknown[]) => unknown)(...args)
}

function declareRoot(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'root',
    children: {
      'settings.general.item': { kind: 'list', scope: 'root' },
      'settings.section': { kind: 'list', scope: 'root' },
      main: { kind: 'list', scope: 'root' },
      conversation: { kind: 'single', scope: 'root' },
    },
  } as never, () => null)
}

/** The conversation's own declarations, which the chip and label wait for. */
function declareConversation(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'conversation',
    children: {
      'conversation.hero.agentPreset': { kind: 'single', scope: 'session-maybe' },
      'conversation.session.header.titleMeta': { kind: 'list', scope: 'session' },
    },
  } as never, () => null)
}

/** A workspaces double recording new-session starts. */
function workspacesDouble() {
  const starts: unknown[] = []
  return {
    starts,
    startSession: (workspaceId?: unknown) => { starts.push(workspaceId ?? null) },
  }
}

/** A sessions double whose list can be moved and whose changes are pushed. */
function sessionsDouble(state: {
  current?: string
  navigationBlockedSessionId?: string | undefined
  byId: Record<string, { id: string; blank: boolean; agentPreset?: string }>
}) {
  const listeners = new Set<() => void>()
  return {
    list: {
      getSnapshot: () => state,
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
    scopeOf: () => undefined,
    noteAgentPreset: (sessionId: string, agentPreset: string) => {
      const summary = state.byId[sessionId]
      if (summary === undefined || summary.agentPreset === agentPreset) return
      summary.agentPreset = agentPreset
      for (const fn of listeners) fn()
    },
    /** Push a list change the way the runtime's store does. */
    notify: () => { for (const fn of listeners) fn() },
  }
}

describe('ui-agent-preset apply', () => {
  it('keeps an in-flight blank pane roster when only the main connection resets', async () => {
    const { ctx, slots } = await bench()
    const runtime = new Context()
    const response = Promise.withResolvers<typeof ROSTER_ONE>()
    const list = vi.fn(() => response.promise)
    runtime.provide('remote.agentPresets', { list } as never)
    const host = {}
    const binding = { ctx: runtime, hostDescription: { getSnapshot: () => host } }
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    ctx.provide('sessions', {
      ...sessionsDouble({ current: 's1', byId: { s1: { id: 's1', blank: true } } }),
      keyFor: (id: string) => id,
      binding: () => binding,
    } as never)
    try {
      await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
      const chip = callInject(slots.entries('conversation.hero.agentPreset')[0], 's1') as AgentPresetSeatInjected
      const pending = chip.load()
      ctx.emit('connection/reset', false)
      response.resolve(ROSTER_ONE)
      await pending
      expect(list).toHaveBeenCalledTimes(1)
      expect(chip.hooks.agentPresetSeat.getSnapshot()).toMatchObject({
        showPicker: true, current: 'standard', error: null,
      })
    } finally { await runtime.fiber.dispose(); await ctx.fiber.dispose() }
  })

  it('reads a retained pane roster without borrowing the runtime plugin’s injection list and rejects a late released read', async () => {
    const { ctx, slots } = await bench()
    const runtime = new Context()
    const response = Promise.withResolvers<typeof ROSTER_ONE>()
    const read = vi.fn<() => Promise<typeof ROSTER_ONE>>().mockResolvedValue(ROSTER_ONE)
    class PresetNamespace extends Service {
      constructor(provider: Context) { super(provider, 'remote.agentPresets') }
      list(): Promise<typeof ROSTER_ONE> { return read() }
    }
    await runtime.plugin(PresetNamespace).await()
    const child = await runtime.plugin(() => {}).await()
    let hostGeneration = {}
    const binding = { ctx: child.ctx, hostDescription: { getSnapshot: () => hostGeneration } }
    const other = { ctx: (await runtime.plugin(() => {}).await()).ctx }
    let current: typeof binding | undefined = binding
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    ctx.provide('sessions', {
      ...sessionsDouble({ current: 's1', byId: { s1: { id: 's1', blank: false, agentPreset: 'standard' } } }),
      keyFor: (id: string) => id,
      binding: (id: string) => id === 's2' ? other : current,
    } as never)
    try {
      await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
      const label = callInject(slots.entries('conversation.session.header.titleMeta')[0], 's1') as AgentPresetLabelInjected
      await label.load()
      expect(label.hooks.agentPresets.getSnapshot()).toMatchObject({ error: null, options: [{ id: 'standard' }] })
      const chip = callInject(slots.entries('conversation.hero.agentPreset')[0], 's1') as AgentPresetSeatInjected
      const together = Promise.withResolvers<typeof ROSTER_ONE>()
      read.mockClear().mockReturnValue(together.promise)
      const joint = [label.load(), chip.load()]
      expect(read).toHaveBeenCalledTimes(1)
      const otherLabel = callInject(slots.entries('conversation.session.header.titleMeta')[0], 's2') as AgentPresetLabelInjected
      const separate = otherLabel.load()
      expect(read).toHaveBeenCalledTimes(2)
      together.resolve(ROSTER_ONE)
      await separate
      await Promise.all(joint)
      expect(chip.hooks.presetHost).toBe(binding.hostDescription)
      expect(chip.hooks.agentPresetSeat.getSnapshot().options).toEqual([{ id: 'standard', trust: 'system' }])
      read.mockResolvedValue(ROSTER_MOVED)
      await chip.load()
      expect(read).toHaveBeenCalledTimes(3)
      const previous = Promise.withResolvers<typeof ROSTER_ONE>()
      read.mockReturnValueOnce(previous.promise)
      const beforeReconnect = label.load()
      hostGeneration = {}
      await chip.load()
      expect(read).toHaveBeenCalledTimes(5)
      previous.resolve(ROSTER_ONE)
      await beforeReconnect
      expect(label.hooks.agentPresets.getSnapshot().error).toContain('generation was released')
      read.mockReturnValue(response.promise)
      const pending = label.load()
      current = undefined
      response.resolve(ROSTER_MOVED)
      await pending
      expect(label.hooks.agentPresets.getSnapshot().error).toContain('generation was released')
      expect(label.hooks.agentPresets.getSnapshot().options.some(option => option.id === 'minimal')).toBe(false)
    } finally { await runtime.fiber.dispose(); await ctx.fiber.dispose() }
  })

  it('declares the services it uses', () => {
    expect(inject).toEqual(['slots', 'locale', 'connection', 'remote', 'remote.agentPresets', 'settingsScope'])
  })

  it('registers the General row and the settings section', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)

    await ctx.plugin({ inject: [...inject], apply }).await()

    const row = slots.entries('settings.general.item')[0]!
    expect(row.component).toBe(AgentPresetRow)
    expect(row.options).toMatchObject({ id: 'agent-preset', order: -25 })
    const section = slots.entries('settings.section')[0]!
    expect(section.component).toBe(AgentPresetSection)
    expect(section.options).toMatchObject({ id: 'agent-presets', order: 20 })
    // The nav label is a locale-following thunk; owners resolve it at read time.
    expect(resolveSlotLabel(section.options.label)).toBe('Agent 预设')
  })

  it('registers into a declaration that arrives after apply', async () => {
    const { ctx, slots } = await bench()
    await ctx.plugin({ inject: [...inject], apply }).await()

    declareRoot(slots)

    await vi.waitFor(() => { expect(slots.entries('settings.section')).toHaveLength(1) })
  })

  it('hands each surface its own store and actions', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()

    const row = (slots.entries('settings.general.item')[0]!.inject as unknown as () => AgentPresetRowInjected)()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()

    expect(row.hooks.agentPreset).not.toBe(section.hooks.agentPresetSection)
    // Each thunk reaches its own controller: the row's load fills the row's
    // store, and the section's default write does not go through the row.
    await row.load()
    await row.select('standard')
    await section.load()
    await section.makeDefault('standard')
    expect(row.hooks.agentPreset.getSnapshot().options).toEqual([{ id: 'standard', trust: 'system' }])
    expect(section.hooks.agentPresetSection.getSnapshot().rows)
      .toEqual([{ id: 'standard', trust: 'system', isDefault: true }])
  })

  it('routes the section actions to one controller', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()

    await section.load()
    section.beginCopy('standard')
    section.cancelCopy()
    section.beginCopy('standard')
    section.setCopyId('mine')
    section.setCopyName('我的模式')
    await section.confirmCopy()
    await section.view('standard')
    section.closeView()
    section.confirmDelete('mine')
    await Promise.all([section.openLocation('mine'), section.remove()])

    // One controller behind every action: the copy the dialog named is the
    // one the roster re-read reflects, and the delete the section confirmed
    // is the one its remove() sees.
    expect(calls).toContain('copy:mine')
    expect(calls.filter(call => call === 'openDocument:mine').length).toBeGreaterThan(0)
    expect(section.hooks.agentPresetSection.getSnapshot().rows).toHaveLength(2)
  })

  it('refreshes a showing surface when its namespace changes, and ignores others', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()
    const before = calls.length

    ctx.remote.$dispatch('settings/document-updated', ['agent-presets', 1])
    await vi.waitFor(() => { expect(calls.length).toBe(before + 2) })
    const afterRelevant = calls.length

    ctx.remote.$dispatch('settings/document-updated', ['llm-deepseek', 1])
    await Promise.resolve()

    // Both surfaces re-read on their own namespace; an unrelated one moves
    // neither, so this rules out a blanket refresh on every settings write.
    expect(calls.length).toBe(afterRelevant)
  })

  it('re-reads both surfaces when the connection comes back', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()
    const before = calls.length

    ctx.emit('connection/reset')

    // A reconnect can land on a host whose roster changed under the browser.
    await vi.waitFor(() => { expect(calls.length).toBe(before + 2) })
  })

  it('leaves the section alone until it has been opened once', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const before = calls.length

    ctx.remote.$dispatch('settings/document-updated', ['agent-presets', 1])
    await vi.waitFor(() => { expect(calls.length).toBeGreaterThan(before) })

    // Only the General row reloads: a section nobody opened has nothing to
    // converge, and reading the roster for it would be a wasted round trip.
    expect(calls.length - before).toBe(1)
  })

  it('registers the new-session chip and the header label, and drops both on disposal', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    const fiber = ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply })
    await fiber.await()

    const chip = slots.entries('conversation.hero.agentPreset')[0]!
    expect(chip.component).toBe(AgentPresetSeat)
    const label = slots.entries('conversation.session.header.titleMeta')[0]!
    expect(label.component).toBe(AgentPresetLabel)
    expect(label.options).toMatchObject({ id: 'agent-preset' })
    await fiber.dispose()
    expect(slots.entries('conversation.hero.agentPreset')).toHaveLength(0)
    expect(slots.entries('conversation.session.header.titleMeta')).toHaveLength(0)
    expect(slots.entries('settings.section')).toHaveLength(0)
    conversation()
  })

  it('moves the chip when the default changes on the settings surface', async () => {
    const { ctx, slots, moveDefault } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()

    const chip = slots.entries('conversation.hero.agentPreset')[0]!
    const seat = (chip.inject as unknown as () => AgentPresetSeatInjected)()
    await seat.load()
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('standard')

    // The chip opens on the deployment default, and the setting it comes from
    // lives on another screen: without this the next session — the very one
    // the setting governs — would be composed from the previous default until
    // a reload.
    // An unrelated namespace moves nothing: the chip re-reads on its own
    // setting, not on every settings write in the process.
    moveDefault()
    ctx.remote.$dispatch('settings/document-updated', ['llm-deepseek', 1])
    await Promise.resolve()
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('standard')

    ctx.remote.$dispatch('settings/document-updated', ['agent-presets', 1])
    await vi.waitFor(() => {
      expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('minimal')
    })
    conversation()
  })

  it('folds a remote preset commit into the shared session row', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state = {
      current: 's1',
      byId: { s1: { id: 's1', blank: true, agentPreset: 'standard' } },
    }
    ctx.provide('sessions', sessionsDouble(state) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()

    ctx.remote.$dispatch('agent-preset/selected', ['s1', 'minimal'])

    expect(state.byId.s1.agentPreset).toBe('minimal')
  })

  it('restores the picker with coding view off even without a forwarded update', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject], apply }).await()
    try {
      const section = callInject(slots.entries('settings.section')[0]) as AgentPresetSectionInjected
      const seat = callInject(slots.entries('conversation.hero.agentPreset')[0]) as AgentPresetSeatInjected
      await section.load()
      await section.setPickerVisible(false)
      await seat.load()
      expect(seat.hooks.agentPresetSeat.getSnapshot().showPicker).toBe(false)
      await section.setPickerVisible(true)
      expect(section.hooks.agentPresetSection.getSnapshot().showPicker).toBe(true)
      await vi.waitFor(() => {
        expect(seat.hooks.agentPresetSeat.getSnapshot()).toMatchObject({ showPicker: true, current: 'standard' })
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('offers a just-authored preset on the new-session chip', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()

    const chip = slots.entries('conversation.hero.agentPreset')[0]!
    const seat = (chip.inject as unknown as () => AgentPresetSeatInjected)()
    await seat.load()
    expect(seat.hooks.agentPresetSeat.getSnapshot().options.map(option => option.id)).toEqual(['standard'])

    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()
    section.beginCopy('standard')
    section.setCopyId('mine')
    section.setCopyName('我的模式')
    await section.confirmCopy()

    // Authoring copies a directory rather than writing a setting, so nothing
    // on the wire announces it: a preset created to be used must appear on
    // the one screen that starts sessions, without a reload.
    await vi.waitFor(() => {
      expect(seat.hooks.agentPresetSeat.getSnapshot().options.map(option => option.id)).toEqual(['standard', 'mine'])
    })
    conversation()
  })

  it('applies the staged choice to the blank session the flow lands on', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state: {
      current?: string
      byId: Record<string, { id: string; blank: boolean; agentPreset?: string }>
    } = { byId: {} }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const chip = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()

    await chip.load()
    // Picked on the hero screen, where there is no session yet.
    await chip.select('minimal')
    expect(calls).not.toContain('select:minimal')

    state.current = 's1'
    state.byId['s1'] = { id: 's1', blank: true, agentPreset: 'standard' }
    sessions.notify()

    // Connecting a workspace produced the session; the stage reaches it there.
    await vi.waitFor(() => { expect(calls).toContain('select:minimal') })
  })

  it('applies the stage to a session that records no preset of its own', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const sessions = sessionsDouble({
      current: 's1',
      byId: { s1: { id: 's1', blank: true } },
    })
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const chip = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()

    await chip.load()
    await chip.select('minimal')

    // A session created before the deployment composed presets records none;
    // reading that as "already runs it" would drop the pick on the floor.
    expect(calls).toContain('select:minimal')
  })

  it('keeps a staged bootstrap choice until a blank conversation on that Runtime opens', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state: { current?: string; byId: Record<string, { id: string; blank: boolean; agentPreset?: string }> } = { byId: {} }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', { ...sessions,
      runtimeTargetFor: (id: string) => id === 'on-b' ? { kind: 'personal', runtimeId: 'runtime-b' } : undefined,
    } as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    try {
      await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
      const chip = (slots.entries('conversation.hero.agentPreset')[0]!
        .inject as unknown as () => AgentPresetSeatInjected)()
      await chip.load()
      await chip.select('minimal')
      state.byId['on-b'] = { id: 'on-b', blank: true, agentPreset: 'standard' }
      state.current = 'on-b'
      sessions.notify()
      await Promise.resolve()
      expect(calls.filter(call => call.startsWith('select:'))).toEqual([])
      state.byId['on-a'] = { id: 'on-a', blank: true, agentPreset: 'standard' }
      state.current = 'on-a'
      sessions.notify()
      await vi.waitFor(() => { expect(calls.filter(call => call.startsWith('select:'))).toEqual(['select:minimal']) })
    } finally { await ctx.fiber.dispose() }
  })

  it('forgets the stage once it has been spent', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state = {
      current: 's1',
      byId: { s1: { id: 's1', blank: true, agentPreset: 'standard' } },
    }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const chip = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()

    await chip.load()
    await chip.select('minimal')
    const spent = calls.filter(call => call === 'select:minimal').length
    sessions.notify()
    sessions.notify()

    // Every later list movement would re-apply a stage that was not cleared,
    // switching sessions the user never picked for.
    await Promise.resolve()
    expect(calls.filter(call => call === 'select:minimal')).toHaveLength(spent)
  })

  it('gives the header label the same roster the General row reads', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const label = callInject(slots.entries('conversation.session.header.titleMeta')[0]) as AgentPresetLabelInjected
    const row = callInject(slots.entries('settings.general.item')[0]) as AgentPresetRowInjected

    await label.load()

    // One roster behind both: the label resolves a name the settings row's own
    // load already fetched, rather than issuing a second read per session.
    expect(label.hooks.agentPresets).toBe(row.hooks.agentPreset)
    expect(label.hooks.agentPresets.getSnapshot().options).toEqual([{ id: 'standard', trust: 'system' }])
  })

  it('stages the creator preset and starts a session from the section', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    const workspaces = workspacesDouble()
    ctx.provide('workspaces', workspaces as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    const seat = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()

    await section.load()
    // A hidden picker cannot carry a staged pick: the entry refuses rather
    // than landing a choice no visible control reports.
    await section.setPickerVisible(false)
    section.startCreatorDraft?.()
    expect(workspaces.starts).toHaveLength(0)

    await section.setPickerVisible(true)
    section.startCreatorDraft?.()

    // The pick is staged on the chip's own controller — the session the
    // workspace start produces is what the stage lands on — and exactly one
    // new-session flow began.
    expect(section.startCreatorDraft).toBeDefined()
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('cordis')
    expect(workspaces.starts).toHaveLength(1)

    // A cross-screen stage carries the introduce cue; the chip acknowledges
    // it once, and a repeat acknowledgement leaves the snapshot untouched.
    expect(seat.hooks.agentPresetSeat.getSnapshot().introduce).toBe(true)
    seat.introduced()
    const acknowledged = seat.hooks.agentPresetSeat.getSnapshot()
    expect(acknowledged.introduce).toBe(false)
    seat.introduced()
    expect(seat.hooks.agentPresetSeat.getSnapshot()).toBe(acknowledged)
    conversation()
  })

  it('offers the Plugins page add menu a Creator entry bound to the shared draft', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    // The Plugins page declares the add-menu slot its entries fill; the
    // contribution defers until that declaration exists, like every other.
    const page = slots.register({
      name: 'main',
      id: 'plugin-manager',
      children: { 'plugins.add.actions': { kind: 'list', scope: 'root' } },
    } as never, () => null)
    ctx.provide('conversation', {} as never)
    const workspaces = workspacesDouble()
    ctx.provide('workspaces', workspaces as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    const selectPanel = vi.fn()
    ctx.provide('layout', { selectPanel } as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()

    const entry = slots.entries('plugins.add.actions')[0]!
    expect(entry.component).toBe(CreatePluginMenuItem)
    expect(entry.options).toMatchObject({ id: 'create-plugin' })
    const face = callInject(entry) as CreatePluginMenuItemInjected
    await face.load()
    face.startCreatorDraft()
    // The menu shares the section's launch: its own fresh roster read alone
    // proves the deployment offers preset selection, so the draft stages and
    // the session flow begins without Settings ever having been opened.
    // Launching from a main panel first returns the center to the
    // Conversation — the draft composes there.
    expect(selectPanel).toHaveBeenCalledWith(null)
    expect(workspaces.starts).toHaveLength(1)
    conversation()
    page()
  })

  it('keeps a creator choice for the destination while the originating blank Session is held', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state = { current: 'old', navigationBlockedSessionId: undefined as string | undefined,
      byId: { old: { id: 'old', blank: true, agentPreset: 'standard' },
        destination: { id: 'destination', blank: true, agentPreset: 'standard' } } }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()
    section.startCreatorDraft?.()
    state.navigationBlockedSessionId = 'old'
    sessions.notify()
    expect(calls).not.toContain('select:cordis')
    state.navigationBlockedSessionId = undefined
    sessions.notify()
    expect(calls).not.toContain('select:cordis')
    expect(state.byId.old.agentPreset).toBe('standard')
    state.current = 'destination'
    sessions.notify()
    await vi.waitFor(() => { expect(state.byId.destination.agentPreset).toBe('cordis') })
    expect(state.byId.old.agentPreset).toBe('standard')
    conversation()
  })

  it('keeps the applied composition when the roster load lands late', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state: {
      current?: string
      byId: Record<string, { id: string; blank: boolean; agentPreset?: string }>
    } = { byId: {} }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    const seat = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()

    await section.load()
    section.startCreatorDraft?.()
    state.current = 's1'
    state.byId['s1'] = { id: 's1', blank: true }
    sessions.notify()
    await vi.waitFor(() => { expect(calls).toContain('select:cordis') })

    // The chip mounts with the flow's session, so its roster load can land
    // AFTER the stage was consumed; the session's own composition is what
    // the display must keep — not the deployment default.
    state.byId['s1'] = { id: 's1', blank: true, agentPreset: 'cordis' }
    await seat.load()

    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('cordis')
    conversation()
  })

  it('offers no creator draft while the conversation flow is absent', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)

    await ctx.plugin({ inject: [...inject], apply }).await()

    // No conversation scope mounted: the face omits the affordance and the
    // section hides its button rather than staging into nowhere.
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    expect(section.startCreatorDraft).toBeUndefined()
  })

  it('syncs the picker policy and the saved default to the still-blank session', async () => {
    const { ctx, slots, calls } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state = {
      current: 's1',
      byId: { s1: { id: 's1', blank: true, agentPreset: 'standard' } },
    }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    const seat = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()
    await Promise.all([section.load(), seat.load()])

    // The saved default governs while selection is shown: the Settings write
    // reaches the still-blank session rather than only the next one.
    await section.makeDefault('minimal')
    expect(calls.filter(call => call.startsWith('select:'))).toEqual(['select:minimal'])
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('minimal')
    expect(state.byId.s1.agentPreset).toBe('minimal')

    // Hidden: the deployment default governs new sessions, and the still-blank
    // session adopts it — a session that has not started must not run a mode
    // the picker no longer offers.
    await section.setPickerVisible(false)
    expect(calls.filter(call => call.startsWith('select:'))).toEqual([
      'select:minimal', 'select:standard',
    ])
    expect(section.hooks.agentPresetSection.getSnapshot().showPicker).toBe(false)
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('standard')
    expect(state.byId.s1.agentPreset).toBe('standard')

    // Re-enabled: the saved default is what the roster reports again, so the
    // blank session follows it back.
    await section.setPickerVisible(true)
    expect(calls.filter(call => call.startsWith('select:'))).toEqual([
      'select:minimal', 'select:standard', 'select:minimal',
    ])
    expect(section.hooks.agentPresetSection.getSnapshot().showPicker).toBe(true)
    expect(state.byId.s1.agentPreset).toBe('minimal')

    // A session that already started keeps its composition: the sync refuses
    // rather than switching work in progress.
    state.byId.s1.blank = false
    await section.makeDefault('standard')
    expect(calls.filter(call => call.startsWith('select:'))).toEqual([
      'select:minimal', 'select:standard', 'select:minimal',
    ])
    conversation()
  })

  it('drops a blank-session sync captured by a superseded seat', async () => {
    const gate = Promise.withResolvers<undefined>()
    const { ctx, slots, calls } = await bench({ canOpenPath: true }, { deferSettingsUpdate: gate.promise })
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    const state = {
      current: 's1',
      byId: { s1: { id: 's1', blank: true, agentPreset: 'standard' } },
    }
    const sessions = sessionsDouble(state)
    ctx.provide('sessions', sessions as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    const fiber = ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply })
    await fiber.await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()

    const pending = section.makeDefault('minimal')
    // The Settings write is in flight: the blank-session sync has already
    // captured this mount's seat but runs only after the write settles.
    await vi.waitFor(() => {
      expect(calls.some(call => call.startsWith('settings:'))).toBe(true)
    })

    // Disposing the mount drops the seat before the write lands, so the
    // captured sync runs against a seat no longer current and refuses.
    await fiber.dispose()
    gate.resolve(undefined)
    await pending

    // The superseded seat's sync is a no-op — no selection reaches the session.
    expect(calls.filter(call => call.startsWith('select:'))).toEqual([])
    conversation()
  })

  it('ignores a roster reply superseded by a newer load', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    const conversation = declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const seat = (slots.entries('conversation.hero.agentPreset')[0]!
      .inject as unknown as () => AgentPresetSeatInjected)()
    const remote = ctx.get('remote') as unknown as {
      agentPresets: { list: () => Promise<typeof ROSTER_ONE | typeof ROSTER_MOVED> }
    }

    // First load stalls inside the host call; a second load supersedes it and
    // lands the moved roster before the stale reply arrives.
    const stale = Promise.withResolvers<typeof ROSTER_ONE | typeof ROSTER_MOVED>()
    let listCalls = 0
    remote.agentPresets.list = () => listCalls++ === 0 ? stale.promise : Promise.resolve(ROSTER_MOVED)
    const staleLoad = seat.load()
    await seat.load()
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('minimal')
    stale.resolve(ROSTER_ONE)
    await staleLoad
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('minimal')

    // A stale rejection is swallowed the same way: it must not overwrite the
    // newer load's clean state.
    const failed = Promise.withResolvers<typeof ROSTER_ONE | typeof ROSTER_MOVED>()
    remote.agentPresets.list = () => listCalls++ === 2 ? failed.promise : Promise.resolve(ROSTER_MOVED)
    const failedLoad = seat.load()
    await seat.load()
    failed.reject(new Error('stale list died'))
    await failedLoad
    expect(seat.hooks.agentPresetSeat.getSnapshot().error).toBeNull()
    expect(seat.hooks.agentPresetSeat.getSnapshot().current).toBe('minimal')
    conversation()
  })

  it('reloads Host truth after a picker-policy save failure', async () => {
    const { ctx, slots, calls } = await bench({ canOpenPath: true }, { failSettingsUpdate: true })
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()
    expect(section.hooks.agentPresetSection.getSnapshot().showPicker).toBe(true)

    await section.setPickerVisible(false)

    expect(calls.filter(call => call === 'list')).toHaveLength(2)
    expect(section.hooks.agentPresetSection.getSnapshot()).toMatchObject({
      showPicker: true, policySaving: false, error: 'settings write disconnected',
    })
  })

  it('hides the General row while selection is off and brings it back on', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    declareConversation(slots)
    ctx.provide('conversation', {} as never)
    ctx.provide('sessions', sessionsDouble({ byId: {} }) as never)
    ctx.provide('workspaces', workspacesDouble() as never)
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const row = (slots.entries('settings.general.item')[0]!.inject as unknown as () => AgentPresetRowInjected)()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()

    await row.load()
    expect(row.hooks.agentPreset.getSnapshot().status).toBe('ready')

    // The write the row offers stops governing while selection is hidden, so
    // the row folds rather than claim an effect the Host refuses to apply.
    await section.load()
    await section.setPickerVisible(false)
    ctx.remote.$dispatch('settings/document-updated', ['agent-presets', 1])
    await vi.waitFor(() => {
      expect(row.hooks.agentPreset.getSnapshot().status).toBe('unavailable')
    })

    await section.setPickerVisible(true)
    ctx.remote.$dispatch('settings/document-updated', ['agent-presets', 1])
    await vi.waitFor(() => {
      expect(row.hooks.agentPreset.getSnapshot().status).toBe('ready')
    })
  })
})

describe('AgentPresetSeatController reconciliation', () => {
  it('does not capture a non-blank session', () => {
    const controller = new AgentPresetSeatController(
      {} as never,
      () => ({ id: 'started' as never, blank: false }),
    )

    expect(controller.blankSessionId()).toBeUndefined()
  })

  it('does not retarget a different blank session after a Settings write', async () => {
    const select = vi.fn(() => Promise.resolve({ ok: true as const, value: 'minimal' }))
    let current: { id: never; blank: boolean; agentPreset?: string } = {
      id: 'first' as never, blank: true, agentPreset: 'standard',
    }
    const controller = new AgentPresetSeatController(
      { agentPresets: { select } } as never,
      () => current,
      undefined,
    )
    const captured = controller.blankSessionId()
    if (captured === undefined) throw new Error('expected a blank session')
    current = { id: 'second' as never, blank: true, agentPreset: 'standard' }

    await controller.syncBlankSession(captured, 'minimal')

    expect(select).not.toHaveBeenCalled()
  })

  it('drops a staged pick once the roster reports selection hidden', async () => {
    const select = vi.fn(() => Promise.resolve({ ok: true as const, value: 'minimal' }))
    const controller = new AgentPresetSeatController(
      {
        agentPresets: {
          select,
          list: () => Promise.resolve({
            ok: true as const,
            value: {
              presets: [{ id: 'standard', trust: 'system', isDefault: true }],
              authorable: true,
              modeSelectionEnabled: false,
            },
          }),
        },
      } as never,
      () => ({ id: 's1' as never, blank: true }),
      undefined,
    )
    controller.stage('minimal')

    await controller.load()
    await controller.apply()

    // The pick was staged for a control that no longer exists: dropping it is
    // the only honest answer — composing a hidden mode would lie about policy.
    expect(select).not.toHaveBeenCalled()
    expect(controller.store.getSnapshot().showPicker).toBe(false)
    expect(controller.store.getSnapshot().current).toBe('standard')
  })
})

it('hands the owning session to the Remote select the Gateway routes by', async () => {
  const { ctx, slots, calls } = await bench()
  declareRoot(slots)
  declareConversation(slots)
  const state = { current: 's1', byId: { s1: { id: 's1', blank: true, agentPreset: 'standard' } } }
  ctx.provide('sessions', sessionsDouble(state) as never)
  ctx.provide('conversation', {} as never)
  ctx.provide('workspaces', workspacesDouble() as never)
  const remote = ctx.get('remote') as unknown as { agentPresets: { select: (sessionId: string, preset: string) => Promise<unknown> } }
  const select = vi.fn(remote.agentPresets.select)
  remote.agentPresets.select = select
  try {
    await ctx.plugin({ inject: [...inject, 'conversation', 'sessions', 'workspaces'], apply }).await()
    const seat = (slots.entries('conversation.hero.agentPreset')[0]!.inject as unknown as () => AgentPresetSeatInjected)()
    await seat.load()
    void seat.select('minimal')
    await vi.waitFor(() => { expect(select).toHaveBeenCalled() })
    // The session id is the routing token: the Gateway client's agent scope
    // turns it into forSession(...) and lands the call on the owning runtime.
    expect(select).toHaveBeenCalledWith('s1', 'minimal')
    expect(calls).toContain('select:minimal')
  } finally { await ctx.fiber.dispose() }
})

it('treats a missing, off-loopback, or managed host description as no native-open support', async () => {
  for (const [snapshot, isLoopback] of [
    [null, true],
    [{ canOpenPath: true, executionAuthorityRequired: true }, true],
    [{ canOpenPath: true, executionAuthorityRequired: false }, false],
  ] as const) {
    const { ctx, slots } = await bench(snapshot, { isLoopback })
    declareRoot(slots)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const section = (slots.entries('settings.section')[0]!.inject as unknown as () => AgentPresetSectionInjected)()
    await section.load()
    expect(section.hooks.agentPresetSection.getSnapshot()).toMatchObject({ status: 'ready', hasDocument: false })
    await ctx.fiber.dispose()
  }
})

describe('ui-agent-preset node half', () => {
  it('the node apply is an inert loader seat', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})
