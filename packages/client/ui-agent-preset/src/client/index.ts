/**
 * Agent-preset surface plugin, browser half — five surfaces over one roster:
 * a General-settings row for the default preset, a chip on the new-session
 * screen for the session about to start, a read-only label in the session
 * header, a settings section that manages the roster (copy, delete,
 * default, and the way into a preset's own files), and a Creator entry in
 * the Plugins page's add menu.
 *
 * A running session keeps the composition it began with (the host refuses to
 * adopt an existing session under a different preset). That is what splits
 * the choice from the display: the General row and the hero chip are both
 * before-the-fact, while the header only reports what a session already runs.
 */

import { symbols } from '@deepseek-ai/cordis'
import type { ClientRemote, ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (the settings invalidation rides the allowlist) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { observeUserDocSave, type ClientContext, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the Plugins page's SlotMap merge (the 'plugins.add.actions' entry).
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
// Type-only: pulls the shell layout's Context merge (ctx.layout) for the
// panel reset a new-session gesture performs.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { AgentPresetLabel } from './AgentPresetLabel.tsx'
import type { AgentPresetLabelInjected } from './AgentPresetLabel.tsx'
import { CreatePluginMenuItem, PluginFromChat } from './CreatePluginMenuItem.tsx'
import type { CreatePluginMenuItemInjected } from './CreatePluginMenuItem.tsx'
import { AgentPresetRow } from './AgentPresetRow.tsx'
import type { AgentPresetRowInjected } from './AgentPresetRow.tsx'
import { AgentPresetSeat } from './AgentPresetSeat.tsx'
import type { AgentPresetSeatInjected } from './AgentPresetSeat.tsx'
import { AgentPresetSection } from './AgentPresetSection.tsx'
import type { AgentPresetSectionInjected } from './AgentPresetSection.tsx'
import { AgentPresetSeatController } from './seat-store.ts'
import type { SeatSessionSummary } from './seat-store.ts'
import { AgentPresetSectionController } from './section-store.ts'
import { en, zh } from './locales.ts'
import { AGENT_PRESET_SETTINGS_NS, AgentPresetSettingsController } from './settings-store.ts'

export type { AgentPresetLabelInjected, AgentPresetLabelProps } from './AgentPresetLabel.tsx'
export type { CreatePluginMenuItemInjected } from './CreatePluginMenuItem.tsx'
export type { AgentPresetRowInjected, AgentPresetRowProps } from './AgentPresetRow.tsx'
export type { AgentPresetSeatInjected, AgentPresetSeatProps } from './AgentPresetSeat.tsx'
export type { AgentPresetSectionInjected, AgentPresetSectionProps } from './AgentPresetSection.tsx'
export type { AgentPresetSeatState, SeatSessionSummary } from './seat-store.ts'
export {
  draftBlocker, type AgentPresetSectionState, type CopyDraft, type PresetRow, type PresetView,
} from './section-store.ts'
export type { AgentPresetOption, AgentPresetSettingsState } from './settings-store.ts'
export { AGENT_PRESET_SETTINGS_NS, writeDefaultPreset } from './settings-store.ts'
export { presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
export type { PresetDisplaySource, PresetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'

type Presets = ClientRemote['agentPresets']

/** A new root uses its own preset and permissions. Only its authorized mention enters the unsent draft. */
async function pluginDraftFromChat(ctx: ClientContext, source: SessionId, lifetime: AbortSignal): Promise<void | 'unavailable'> {
  const { sessions, workspaces } = ctx
  const row = sessions.list.getSnapshot().byId[source]
  const unavailable = () => new Error(ctx.locale.bind('settings.agentPreset')('pluginDraftFailed'))
  if (!row || row.blank || row.origin === 'subagent' || row.executionRestriction) throw unavailable()
  const workspace = workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(source))
  const runtimeTarget = sessions.runtimeIdentityFor?.(source) ?? row.runtime
  if (!runtimeTarget || !sessions.usingRuntime || !workspaces.createRuntimeSession) throw unavailable()
  const project = runtimeTarget.kind === 'project' || row.projectId !== undefined || row.visibility !== undefined
  const options = { agentPreset: 'cordis', ...project && { visibility: 'private' as const } }
  const navigation = sessions.beginNavigation()
  const signal = AbortSignal.any([navigation, lifetime])
  const create = workspaces.createRuntimeSession.bind(workspaces)
  try {
    return await sessions.usingRuntime(runtimeTarget, signal, async (active) => {
      const roster = await ctx.remote.$forTarget(sessions.runtimeTargetFor?.(source)).agentPresets.list()
      active.throwIfAborted()
      if (!roster.ok) throw unavailable()
      if (!roster.value.modeSelectionEnabled || !roster.value.presets.some(item => item.id === 'cordis')) return 'unavailable'
      const target = await create(runtimeTarget, workspace?.workspaceId, active, undefined, options)
      active.throwIfAborted()
      await sessions.using(target, { source: 'controllerOperation', signal: active }, async ({ binding }) => {
        const citation = await ctx.bail('conversation/reference-session', { source, target, signal: active })
        active.throwIfAborted()
        const destination = sessions.list.getSnapshot().byId[target]
        if (!citation || !destination?.blank || destination.agentPreset !== 'cordis'
          || destination.visibility === 'project') throw unavailable()
        const input = ctx.conversation.input.for(binding.ctx)
        if (input.state.getSnapshot().draft) throw unavailable()
        const { label, mention } = citation
        input.setDraft(ctx.locale.bind('settings.agentPreset')('pluginDraftPrompt'))
        if (!input.insertReference({
          source: 'reference', appearance: 'session', label, ref: mention, clipboardText: mention,
        }, { start: 0, end: 0, draftRev: input.state.getSnapshot().draftRev })) throw unavailable()
        ctx.uiWorkspace.openSession(target)
      })
    })
  } finally {
    sessions.finishNavigation(navigation)
  }
}

/** The provider stays stable across reads although Cordis traces each call through its owning Session. */
function rosterSource(value: Presets | undefined): Presets | undefined {
  return (value as (Presets & { [symbols.original]?: Presets }) | undefined)?.[symbols.original] ?? value
}

/** Required services (cordis fiber inject). */
export const inject = [
  'slots', 'locale', 'connection', 'remote', 'remote.agentPresets', 'settingsScope',
]

/**
 * Mount the General-settings row.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const { api } = connection
  const controller = new AgentPresetSettingsController(api, ctx.remote, ctx.settingsScope.describe())
  // One roster, four surfaces. The chip is registered in a later scope, so it
  // subscribes here rather than being reached from this one.
  const rosterReaders = new Set<() => void>()
  let rosterRevision = 0
  const invalidateRoster = (): void => { rosterRevision++ }
  const section = new AgentPresetSectionController(
    ctx.remote,
    api,
    () => {
      const description = connection.hostDescription.getSnapshot()
      return connection.isLoopback
        && description?.executionAuthorityRequired === false
        && description.canOpenPath
    },
    ctx.settingsScope.describe(),
    () => {
      invalidateRoster()
      void controller.load(true)
      for (const read of rosterReaders) read()
    },
  )

  ctx.effect(() => ctx.locale.register('settings.agentPreset', { zh, en }), 'ui-agent-preset: settings row dictionaries')

  const rowInjectedFace: AgentPresetRowInjected = {
    hooks: { agentPreset: controller.store },
    load: () => controller.load(),
    select: (id: string) => controller.select(id),
  }
  const injected = (): AgentPresetRowInjected => rowInjectedFace

  ctx.effect(() => {
    // The roster is a live directory and the default is a settings field, so
    // both an external settings edit and a reconnect can move this row.
    const refresh = (): void => {
      void controller.load()
      // The section reads the same roster and marks the same default, so a
      // change made from either surface converges both.
      if (section.store.getSnapshot().status !== 'idle') void section.load()
    }
    const disposers = [
      ctx.remote.$forTarget().$on('settings/document-updated', (ns) => {
        if (ns !== AGENT_PRESET_SETTINGS_NS) return
        invalidateRoster()
        refresh()
      }),
      ctx.on('connection/reset', (initialConnection) => {
        if (initialConnection === true
          && controller.store.getSnapshot().status === 'idle'
          && section.store.getSnapshot().status === 'idle') return
        // Retained panes track their own handshakes. A reset on this
        // connection must leave other computers' pending reads valid.
        refresh()
      }),
    ]
    const stopPrincipal = connection.onPrincipalChange?.(invalidateRoster)
    return () => { stopPrincipal?.(); for (const dispose of disposers) dispose() }
  }, 'ui-agent-preset: settings refresh')

  // The conversational authoring entries — the settings section's button and
  // the Plugins page's add-menu item — share one launch: stage the
  // self-referential preset and land a new session on it. Bound inside the
  // conversation scope below (the seat and the session flow live there) and
  // unbound with it, so each surface's face reads the current binding per
  // render and simply withholds its entry while no flow exists.
  let creatorDraft: (() => void) | undefined

  // The seat lives inside the conversation scope below, so the sync a
  // Settings write may run against a still-blank session resolves the seat
  // per call rather than at apply time; outside that scope it is absent.
  let seatRef: AgentPresetSeatController | undefined

  /**
   * Capture the exact blank Session one Settings action may update.
   * @returns the sync for the captured Session, or undefined outside one.
   */
  const captureBlankSessionSync = (): ((id: string) => Promise<string | undefined>) | undefined => {
    const seat = seatRef
    const sessionId = seat?.blankSessionId()
    if (seat === undefined || sessionId === undefined) return undefined
    return async (id: string) => {
      if (seatRef !== seat) return undefined
      return await seat.syncBlankSession(sessionId, id)
    }
  }

  // The new-session chip and the header label: one controller, because the
  // staged choice belongs to the flow rather than to any one session.
  ctx.inject(['slots', 'conversation', 'sessions', 'workspaces'], (scope: ClientContext) => {
    const sessions = scope.sessions
    scope.inject(['uiWorkspace', 'remote.sessionReferenceResolver', 'pluginNavigation'], (draft) => {
      const lifetime = new AbortController()
      draft.effect(() => () => { lifetime.abort() }, 'ui-agent-preset: reference lifetime')
      draft.slots.inject('sidebar.workspaces.session.menu.item', () => draft.slots.register({
        name: 'sidebar.workspaces.session.menu.item', id: 'plugin-from-chat', order: 325, locale: 'settings.agentPreset',
        inject: () => ({ createDraft: (id: SessionId) => pluginDraftFromChat(draft, id, lifetime.signal) }),
      }, PluginFromChat))
    })
    const seat = new AgentPresetSeatController(scope.remote, (): SeatSessionSummary | undefined => {
      const state = (sessions.currentScopeList ?? sessions.list).getSnapshot()
      const summary = state.current === undefined ? undefined : state.byId[state.current]
      if (summary !== undefined && sessions.runtimeTargetFor?.(summary.id) !== undefined) return undefined
      return summary === undefined
        ? undefined
        : {
          id: summary.id,
          blank: summary.blank,
          ...summary.agentPreset === undefined ? {} : { agentPreset: summary.agentPreset },
        }
    }, (sessionId, agentPreset) => {
      sessions.noteAgentPreset(sessionId as never, agentPreset)
    })
    seatRef = seat

    // Cache stable injected faces per controller so React effects keyed on
    // `load` do not re-fire duplicate agentPresets.list calls across re-renders.
    const makeSeatFace = (
      selected: AgentPresetSeatController, presetHost = connection.hostDescription,
    ): AgentPresetSeatInjected => ({
      hooks: {
        agentPresetSeat: selected.store,
        presetHost,
      },
      load: () => selected.load(),
      select: (preset: string) => selected.select(preset),
      dismissRefusal: (error) => { selected.dismissRefusal(error) },
      introduced: () => { selected.introduced() },
    })
    const makeLabelFace = (selected: AgentPresetSettingsController): AgentPresetLabelInjected => ({
      hooks: { agentPresets: selected.store },
      load: () => selected.load(),
    })
    const baseSeatFace = makeSeatFace(seat)
    const baseLabelFace = makeLabelFace(controller)

    const panes = new Map<SessionId, {
      seat: AgentPresetSeatController
      labels: AgentPresetSettingsController
      seatFace: AgentPresetSeatInjected
      labelFace: AgentPresetLabelInjected
    }>()
    const pane = (id: SessionId) => {
      const cached = panes.get(id)
      if (cached !== undefined) return cached
      const binding = scope.sessions.binding(id)
      if (binding === undefined) throw new Error('Preset controls require a retained Session')
      const getPresets = (): Presets | undefined => binding.ctx.get('remote.agentPresets') as Presets | undefined
      const paneConnection = connection.forSession?.(id) ?? connection
      const presetHost = binding.hostDescription ?? paneConnection.hostDescription
      const generation = () => presetHost.getSnapshot()
      let pending: {
        owner: Presets
        host: ReturnType<typeof generation>
        revision: number
        result: ReturnType<Presets['list']>
      } | undefined
      let active = true
      const current = (): boolean => active && scope.sessions.binding(id) === binding
      const remote = { agentPresets: {
        ...scope.remote.agentPresets,
        list: async () => {
          if (!current()) throw new Error('Preset Session generation was released')
          const presets = getPresets()
          const owner = rosterSource(presets)
          if (presets === undefined || owner === undefined) throw new Error('Preset namespace is unavailable in this runtime')
          const host = generation()
          const revision = rosterRevision
          if (!pending || pending.owner !== owner || pending.host !== host || pending.revision !== revision) {
            pending = { owner, host, revision, result: presets.list() }
          }
          const flight = pending
          try {
            const result = await flight.result
            if (!current() || generation() !== host
              || revision !== rosterRevision || rosterSource(getPresets()) !== owner) {
              throw new Error('Preset Session generation was released')
            }
            return result
          } finally { if (pending === flight) pending = undefined }
        },
      } }
      const paneSeat = new AgentPresetSeatController(remote, () => {
        if (sessions.binding(id) !== binding) return undefined
        const summary = sessions.list.getSnapshot().byId[id]
        return summary === undefined ? undefined : { id, blank: summary.blank,
          ...(summary.agentPreset === undefined ? {} : { agentPreset: summary.agentPreset }) }
      }, (sessionId, preset) => {
        if (sessions.binding(id) === binding) sessions.noteAgentPreset(sessionId as SessionId, preset)
      })
      const paneLabels = new AgentPresetSettingsController(paneConnection.api, remote, ctx.settingsScope.describe())
      const owned = {
        seat: paneSeat,
        labels: paneLabels,
        seatFace: makeSeatFace(paneSeat, presetHost),
        labelFace: makeLabelFace(paneLabels),
      }
      panes.set(id, owned)
      binding.ctx.effect(() => {
        const stop = sessions.list.subscribe(() => { void owned.seat.apply() })
        return () => { active = false; pending = undefined; stop(); if (panes.get(id) === owned) panes.delete(id) }
      }, 'ui-agent-preset: pane identity')
      return owned
    }
    const seatInjected = (id?: SessionId): AgentPresetSeatInjected =>
      id === undefined || sessions.keyFor === undefined ? baseSeatFace : pane(id).seatFace

    const labelInjected = (id: SessionId): AgentPresetLabelInjected =>
      sessions.keyFor === undefined ? baseLabelFace : pane(id).labelFace

    scope.effect(() => {
      // A session start creates a session or reuses a blank, and either way
      // the chip's pick predates it — so the stage is applied when the
      // session arrives, not when it was made.
      const stop = sessions.list.subscribe(() => { void seat.apply() })
      // The chip opens on the deployment default, so a default changed from
      // the settings surface moves it too — otherwise the screen that starts
      // the next session keeps offering the previous default until a reload,
      // which is exactly the session the setting claims to govern. A staged
      // pick survives: `load()` prefers it over the refreshed fallback.
      const settingsMoved = scope.remote.$on('settings/document-updated', (ns) => {
        if (ns !== AGENT_PRESET_SETTINGS_NS) return
        void seat.load()
        for (const value of panes.values()) { void value.seat.load(); void value.labels.load() }
      })
      // Every tab folds the committed preset into the shared session row; the
      // initiating tab may already have applied the RPC echo, which is idempotent.
      const presetSelected = scope.remote.$on('agent-preset/selected', (sessionId, agentPreset) => {
        sessions.noteAgentPreset(sessionId, agentPreset)
      })
      // A local change can complete without a forwarded settings event.
      // Each mounted chip must read from its own host.
      const readRoster = (): void => {
        seat.refreshIfRequested()
        for (const value of panes.values()) value.seat.refreshIfRequested()
      }
      rosterReaders.add(readRoster)
      // Stage WITHOUT applying — the still-current running session would
      // refuse the swap and drop the stage — then start the session it lands
      // on: the chip's list-change applier composes the fresh Session the
      // bare start creates.
      creatorDraft = () => {
        // Each entry renders only after its own roster load proved the
        // deployment offers preset selection; re-check both stores so a
        // surface the user never opened cannot veto the other's launch.
        const offered = section.store.getSnapshot().showPicker
          || controller.store.getSnapshot().status === 'ready'
        if (!offered) return
        // The introduce cue makes the chip announce the pick the user never
        // made on this screen — the stage happened on another surface.
        seat.stage('cordis', true, { forNextSession: true })
        // The draft lands on the Conversation surface: a global main panel
        // (the Plugins page this entry lives on) would otherwise stay mounted
        // over it — the panel only yields when the session selection changes.
        ctx.get('layout')?.selectPanel(null)
        scope.workspaces.startSession()
      }
      const chip = scope.slots.register({
        name: 'conversation.hero.agentPreset',
        locale: 'settings.agentPreset',
        inject: seatInjected,
      }, AgentPresetSeat)
      const label = scope.slots.register({
        name: 'conversation.session.header.titleMeta',
        id: 'agent-preset',
        locale: 'settings.agentPreset',
        inject: labelInjected,
      }, AgentPresetLabel)
      return () => {
        stop()
        settingsMoved()
        presetSelected()
        rosterReaders.delete(readRoster)
        creatorDraft = undefined
        /* v8 ignore else -- a scope unload runs before the same fiber's next mount, so this cleanup never meets a newer seat */
        if (seatRef === seat) seatRef = undefined
        chip()
        label()
      }
    }, 'ui-agent-preset: new-session chip and header label')

    // The Plugins page's add menu offers the same Creator entry the settings
    // section does: the item disposes with this scope, so its callback reads
    // the current draft binding rather than capturing one.
    scope.slots.inject('plugins.add.actions', () => scope.slots.register({
      name: 'plugins.add.actions',
      id: 'create-plugin',
      locale: 'settings.agentPreset',
      inject: (): CreatePluginMenuItemInjected => ({
        hooks: { agentPresets: controller.store },
        load: () => controller.load(),
        startCreatorDraft: () => { creatorDraft?.() },
      }),
    }, CreatePluginMenuItem))
  })

  const canSaveToDocuments = observeUserDocSave(ctx)
  const sectionInjected = (): AgentPresetSectionInjected => ({
    hooks: { agentPresetSection: section.store, canSaveToDocuments },
    saveToDocuments: (source) => { ctx.get('userDocSave')?.open(source) },
    load: () => section.load(),
    view: (id: string) => section.view(id),
    closeView: () => { section.closeView() },
    beginCopy: (from: string) => { section.beginCopy(from) },
    cancelCopy: () => { section.cancelCopy() },
    setCopyId: (id: string) => { section.setCopyId(id) },
    setCopyName: (name: string) => { section.setCopyName(name) },
    confirmCopy: () => section.confirmCopy(),
    openLocation: (id: string) => section.openLocation(id),
    ...creatorDraft === undefined ? {} : { startCreatorDraft: creatorDraft },
    confirmDelete: (id: string | null) => { section.confirmDelete(id) },
    remove: () => section.remove(),
    makeDefault: (id: string) => section.makeDefault(id, captureBlankSessionSync()),
    setPickerVisible: (showPicker: boolean) => section.setPickerVisible(
      showPicker, captureBlankSessionSync()),
  })

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'agent-preset',
    order: -25,
    locale: 'settings.agentPreset',
    inject: injected,
  }, AgentPresetRow))
  // Ordered after Models: choosing a model is routine, and composing an
  // agent is the deployment-shaping act behind it.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'agent-presets',
    order: 20,
    label: () => ctx.locale.bind('settings.agentPreset')('nav'),
    locale: 'settings.agentPreset',
    inject: sectionInjected,
  }, AgentPresetSection))
}
