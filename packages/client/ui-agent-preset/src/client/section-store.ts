/**
 * Agent-preset management controller: the roster as a list, a copy dialog as
 * the only way a preset is created, and a read-only viewer over the shipped
 * compositions.
 *
 * The browser edits no composition text. A new preset is a host-side copy of
 * an existing one (`{ from, id, name? }` is all that crosses the wire), and
 * everything after creation happens in the preset's own files — which is why
 * the page's other job is getting the user TO those files: open the directory
 * where the host has a desktop, show its path where it does not.
 *
 * The host stays the single fact source. Every mutation writes through the
 * wire and the page re-reads the roster afterwards, because a copy changes
 * more than the row it targeted.
 */

import type { ClientRemote, IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsWritableReason } from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  beginRosterRead, messageOf, readRoster, writeDefaultPreset, writeModeSelectionEnabled,
} from './settings-store.ts'

/** Ids a preset directory may be named, mirroring the host's own rule. */
const PRESET_ID = /^[a-z0-9][a-z0-9-]*$/

/** One preset row the page renders. */
export interface PresetRow {
  /** Preset id and directory name; the display name falls back to it. */
  id: string
  /** Display name the preset published, absent when it published none. */
  name?: string
  /** One sentence on what the preset is for. */
  description?: string
  /** Whether the preset ships with the deployment or was authored locally. */
  trust: 'system' | 'user'
  /** Whether a session that names no preset gets this one. */
  isDefault: boolean
  /**
   * Why the preset cannot compose a session, absent when it can. A broken
   * row renders marked and unselectable — its directory still occupies the
   * id, so deleting it (or fixing the files) is the way out, and this page
   * is where both of those live.
   */
  broken?: string
}

/** The copy dialog: a new id and optional display name over a fixed source. */
export interface CopyDraft {
  /** The preset being copied. */
  from: string
  /** Display name of the source, for the dialog title. */
  fromTitle: string
  /** New preset id being typed; the directory name, so it is required. */
  id: string
  /** Display name being typed; empty falls back to the id. */
  name: string
  /** Whether the copy is in flight. */
  saving: boolean
  /** The last copy failure, cleared by the next edit. */
  error: string | null
}

/** The read-only composition viewer over one shipped preset. */
export interface PresetView {
  /** The preset whose composition is shown. */
  id: string
  /** Display name, for the dialog title. */
  title: string
  /** Composition text exactly as stored. */
  content: string
}

/** Page snapshot. */
export interface AgentPresetSectionState {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
  /** Whole-load failure text; a copy failure stays on the dialog. */
  error: string | null
  /** Whether the deployment configures a root new presets can be written to. */
  authorable: boolean
  /** Whether the host can open a preset directory on a native desktop. */
  hasDocument: boolean
  /** Whether new-session surfaces expose preset selection. */
  showPicker: boolean
  /** Whether a mode-selection policy write is in flight. */
  policySaving: boolean
  /**
   * Whether this browser may write the namespace's fields. `settings.describe`
   * reports a project-managed or read-only provider as `writable: false`; the
   * policy switch and the default pick then refuse locally rather than offer
   * a write the gateway will decline.
   */
  policyWritable: boolean
  /** Why the namespace declined writes, when {@link policyWritable} is false. */
  policyWritableReason: SettingsWritableReason | undefined
  /** Every preset the deployment currently supplies. */
  rows: readonly PresetRow[]
  /** The open copy dialog, or null. */
  copy: CopyDraft | null
  /** The open read-only viewer, or null. */
  view: PresetView | null
  /** The preset awaiting delete confirmation. */
  pendingDelete: string | null
  /** Whether a delete is in flight. */
  deleting: boolean
  /**
   * Preset directories shown as text because the host has no desktop opener
   * — the answer `openDocument` gives instead of opening.
   */
  revealedPaths: Readonly<Record<string, string>>
}

const INITIAL: AgentPresetSectionState = {
  status: 'idle',
  error: null,
  authorable: false,
  hasDocument: false,
  showPicker: false,
  policySaving: false,
  // Assumed until `load()` asks; the page renders nothing interactive before
  // its first ready snapshot anyway.
  policyWritable: true,
  policyWritableReason: undefined,
  rows: [],
  copy: null,
  view: null,
  pendingDelete: null,
  deleting: false,
  revealedPaths: {},
}

/**
 * Why this copy cannot be submitted yet, as a locale key, or undefined when
 * it can. Client-side only: the host re-checks the id and its answer is what
 * the dialog reports on failure.
 * @param draft - the open copy dialog.
 * @param rows - the roster, for the collision check.
 * @returns the blocking reason's locale key, or undefined when submittable.
 */
export function draftBlocker(
  draft: CopyDraft,
  rows: readonly PresetRow[],
): 'idRequired' | 'idInvalid' | 'idTaken' | undefined {
  if (draft.id === '') return 'idRequired'
  if (!PRESET_ID.test(draft.id)) return 'idInvalid'
  // A copy never overwrites: landing on a name already in use would replace
  // something the user did not open.
  if (rows.some(row => row.id === draft.id)) return 'idTaken'
  return undefined
}

/** Reads the roster and drives the copy dialog, viewer, and location reveals. */
export class AgentPresetSectionController {
  /** Page snapshot the renderer subscribes to. */
  readonly store: SnapshotStore<AgentPresetSectionState> = createSnapshotStore(INITIAL)

  constructor(
    private readonly remote: Pick<ClientRemote, 'agentPresets'>,
    private readonly api: Pick<IApiClient, 'agentPresets' | 'settings'>,
    /**
     * Whether the connected host can open a preset directory on a native
     * desktop (host.describe's canOpenPath, read per load).
     */
    private readonly canOpenDocument: () => boolean,
    /** The shared mirror's describe face: the namespace's writability source. */
    private readonly describeFace: SettingsDescribeFace,
    /**
     * Called after this page changes the roster DIRECTORY, so the other
     * surfaces reading the same roster re-read it. A settings field moving is
     * already announced by the host through the forwarded
     * `settings/document-updated`; a directory copied or deleted here is not,
     * and the new-session chip has no other way to learn a preset it should
     * offer now exists.
     */
    private readonly rosterChanged: () => void = () => {},
  ) {}

  private set(patch: Partial<AgentPresetSectionState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  private patchCopy(patch: Partial<CopyDraft>): void {
    const { copy } = this.store.getSnapshot()
    if (copy === null) return
    this.set({ copy: { ...copy, ...patch } })
  }

  private loadGeneration = 0

  /**
   * Load the roster. An empty roster means the deployment composes no
   * presets, which is a valid deployment rather than a failure — the section
   * reports `unavailable` and renders nothing.
   * @param afterChange - supersede a read that could predate a confirmed roster change.
   * @returns once the snapshot reflects the host.
   */
  async load(afterChange = false): Promise<void> {
    if (!afterChange && this.store.getSnapshot().status === 'loading') return
    const generation = ++this.loadGeneration
    const current = () => this.loadGeneration === generation
    const roster = await beginRosterRead(this.remote, this.store, current)
    if (roster === undefined || !current()) return
    const { presets, authorable, modeSelectionEnabled: showPicker } = roster
    const hasDocument = this.canOpenDocument()
    // The roster says what may be shown; the shared mirror says whether this
    // browser may write the namespace's fields (selection policy and saved
    // default alike — both live under `agent-presets`).
    await this.describeFace.ensure()
    if (!current()) return
    const authority = this.describeFace.getSnapshot().view
    const namespace = authority?.namespaces.find(view => view.ns === 'agent-presets')
    const policyWritable = namespace?.writable ?? authority?.writable ?? false
    const writablePatch = { policyWritableReason: namespace?.writableReason }
    if (presets.length === 0) {
      // Nothing to manage leaves nothing to keep a dialog open over.
      this.set({
        status: 'unavailable',
        rows: [],
        authorable,
        hasDocument,
        showPicker,
        policyWritable,
        ...writablePatch,
        copy: null,
        view: null,
      })
      return
    }
    // A reveal outlives a reload but not its preset: a path for a row the
    // roster no longer lists would be a claim about a directory that is gone.
    const revealed = this.store.getSnapshot().revealedPaths
    const kept = Object.fromEntries(
      Object.entries(revealed).filter(([id]) => presets.some(preset => preset.id === id)))
    this.set({
      status: 'ready',
      error: null,
      authorable,
      hasDocument,
      showPicker,
      policyWritable,
      ...writablePatch,
      rows: presets.map(preset => ({ ...preset })),
      revealedPaths: kept,
    })
  }

  /**
   * Read back the Host-effective default after a policy write. The fresh
   * read — not the published snapshot — is the authority: `load()` joins an
   * in-flight roster read (the `settings/document-updated` broadcast starts
   * one), which can answer with state from before this write.
   * @param showPicker - the picker visibility the write should have reached.
   * @returns the effective default id, or undefined when the host disagrees.
   */
  private async confirmEffectiveDefault(showPicker: boolean): Promise<string | undefined> {
    await this.load()
    if (this.store.getSnapshot().status === 'error') await this.load()
    const roster = await readRoster(this.remote)
    if (!roster.ok || roster.value.modeSelectionEnabled !== showPicker) return undefined
    return roster.value.presets.find(preset => preset.isDefault)?.id
  }

  /**
   * Show or hide new-session preset selection without changing the saved
   * default. The Host roster resolves that saved default while selection is
   * shown and the deployment default while it is hidden.
   * @param showPicker - whether the new-session picker should be exposed.
   * @param syncBlankSession - optional current-blank-session sync kept inside the saving state.
   * @returns once the Host state and optional blank-session sync settle.
   */
  async setPickerVisible(
    showPicker: boolean,
    syncBlankSession?: (id: string) => Promise<string | undefined>,
  ): Promise<void> {
    const state = this.store.getSnapshot()
    if (state.status !== 'ready' || state.policySaving || !state.policyWritable) return
    if (state.showPicker === showPicker) return
    this.set({ policySaving: true, error: null })
    try {
      const failure = await writeModeSelectionEnabled(this.api, showPicker)
      if (failure !== undefined) {
        await this.load()
        this.set({ error: failure })
        return
      }
      const effectiveDefault = await this.confirmEffectiveDefault(showPicker)
      if (effectiveDefault === undefined) return
      const syncFailure = await syncBlankSession?.(effectiveDefault)
      if (syncFailure !== undefined) this.set({ error: syncFailure })
    } catch (error: unknown) {
      await this.load()
      this.set({ error: messageOf(error) })
    } finally {
      this.set({ policySaving: false })
    }
  }

  /**
   * Open one shipped preset's composition in the read-only viewer.
   * @param id - the preset to view.
   * @returns once the composition loaded or the failure is on the page.
   */
  async view(id: string): Promise<void> {
    if (!this.store.getSnapshot().authorable) return
    this.set({ error: null })
    try {
      const response = await this.remote.agentPresets.read(id)
      if (!response.ok) {
        this.set({ error: response.error.message })
        return
      }
      const { name, content } = response.value
      this.set({ view: { id, title: name ?? id, content } })
    } catch (error) {
      this.set({ error: messageOf(error) })
    }
  }

  /** Close the read-only viewer. */
  closeView(): void {
    this.set({ view: null })
  }

  /**
   * Open the copy dialog over one preset.
   * @param from - the preset the copy will start from.
   */
  beginCopy(from: string): void {
    const row = this.store.getSnapshot().rows.find(candidate => candidate.id === from)
    this.set({
      error: null,
      copy: { from, fromTitle: row?.name ?? from, id: '', name: '', saving: false, error: null },
    })
  }

  /** Close the copy dialog, discarding whatever was typed. */
  cancelCopy(): void {
    this.set({ copy: null })
  }

  /**
   * Name the preset the copy creates.
   * @param id - the id typed into the dialog.
   */
  setCopyId(id: string): void {
    this.patchCopy({ id, error: null })
  }

  /**
   * Name the copy's display name.
   * @param name - the display name typed into the dialog.
   */
  setCopyName(name: string): void {
    this.patchCopy({ name, error: null })
  }

  /**
   * Submit the copy, re-read the roster, then take the user to the new
   * preset's files — the directory opens where the host has a desktop, and
   * its path appears on the new row where it does not.
   * @returns once the copy settled and the page reflects it.
   */
  async confirmCopy(): Promise<void> {
    const draft = this.store.getSnapshot().copy
    if (draft === null || draft.saving) return
    if (!this.store.getSnapshot().authorable) return
    if (draftBlocker(draft, this.store.getSnapshot().rows) !== undefined) return
    this.patchCopy({ saving: true, error: null })
    try {
      const name = draft.name.trim()
      // Every declared parameter is passed even when optional: the Remote
      // face checks arity against the declaration and rejects a short call.
      // An empty display name goes as `undefined` — absent rather than
      // empty, so the host falls back to the id.
      const response = await this.remote.agentPresets.copy(
        draft.from, draft.id, name === '' ? undefined : name)
      if (!response.ok) {
        this.patchCopy({ saving: false, error: response.error.message })
        return
      }
      this.set({ copy: null })
      await this.load(true)
      this.rosterChanged()
      // A preset is its files from here on (the dialog collected nothing
      // else), so landing in them is the completion, not a follow-up.
      await this.openLocation(draft.id)
    } catch (error) {
      this.patchCopy({ saving: false, error: messageOf(error) })
    }
  }

  /**
   * Open one preset's directory on the host desktop, or reveal its path on
   * the row where the deployment has no opener to hand it to.
   * @param id - the preset whose files the user wants.
   * @returns once the host answered and the page reflects it.
   */
  async openLocation(id: string): Promise<void> {
    if (!this.store.getSnapshot().authorable) return
    try {
      const response = await this.api.agentPresets.openDocument({ agentPreset: id })
      if (!response.result.ok) {
        this.set({ error: response.result.error.message })
        return
      }
      if (response.result.value.opened) return
      const { path } = response.result.value
      this.set({ revealedPaths: { ...this.store.getSnapshot().revealedPaths, [id]: path } })
    } catch (error) {
      this.set({ error: messageOf(error) })
    }
  }

  /**
   * Ask for confirmation before deleting one preset.
   * @param id - the preset to delete, or null to dismiss the confirmation.
   */
  confirmDelete(id: string | null): void {
    if (this.store.getSnapshot().deleting) return
    this.set({ pendingDelete: id })
  }

  /**
   * Delete the preset awaiting confirmation, then re-read the roster.
   *
   * A session already composed from it keeps running: its composition was
   * mounted at creation and nothing re-reads the file.
   * @returns once the delete settled and the page reflects it.
   */
  async remove(): Promise<void> {
    const { pendingDelete, deleting } = this.store.getSnapshot()
    if (pendingDelete === null || deleting) return
    if (!this.store.getSnapshot().authorable) return
    this.set({ deleting: true, error: null })
    try {
      const response = await this.remote.agentPresets.deletePreset(pendingDelete)
      if (!response.ok) {
        this.set({ deleting: false, pendingDelete: null, error: response.error.message })
        return
      }
      this.set({ deleting: false, pendingDelete: null })
      await this.load(true)
      this.rosterChanged()
    } catch (error) {
      this.set({ deleting: false, pendingDelete: null, error: messageOf(error) })
    }
  }

  /**
   * Make one preset the default for sessions created later. Running sessions
   * keep the composition they began with, so this never disturbs work.
   * @param id - the preset to make default.
   * @param syncBlankSession - optional current-blank-session sync kept inside the policy lock.
   * @returns once the write and optional blank-session sync settle.
   */
  async makeDefault(
    id: string,
    syncBlankSession?: (id: string) => Promise<string | undefined>,
  ): Promise<void> {
    const state = this.store.getSnapshot()
    if (!state.showPicker || state.policySaving || !state.policyWritable) return
    this.set({ policySaving: true, error: null })
    try {
      const failure = await writeDefaultPreset(this.api, id)
      if (failure !== undefined) {
        this.set({ error: failure })
        return
      }
      const effectiveDefault = await this.confirmEffectiveDefault(true)
      if (effectiveDefault === undefined) return
      const syncFailure = await syncBlankSession?.(effectiveDefault)
      if (syncFailure !== undefined) this.set({ error: syncFailure })
    } catch (error: unknown) {
      this.set({ error: messageOf(error) })
    } finally {
      this.set({ policySaving: false })
    }
  }
}
