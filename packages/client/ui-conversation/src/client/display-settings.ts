import {
  createSnapshotStore, settingsFieldControlState,
  type SettingsControlState, type SettingsScope, type SnapshotStore,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { ConversationSettings } from '../submission-settings.ts'
import { CHAT_CONTENT_WIDTH_RANGE, DEFAULT_CHAT_CONTENT_WIDTH } from '../submission-settings.ts'

/** Render-facing conversation display preference snapshot. */
export interface ConversationDisplaySettingsSnapshot {
  readonly chatContentWidth: number
  readonly chatFullWidth: boolean
  readonly settings: SettingsControlState
}

/** Settings-backed display preferences shared by the shell and General row. */
export class ConversationDisplaySettings {
  private readonly store: SnapshotStore<ConversationDisplaySettingsSnapshot>
  private readonly unsubscribe: (() => void) | undefined
  private pendingWidth: number | undefined
  private pendingFullWidth: boolean | undefined
  private disposed = false

  /** @param scope - settings scope for the conversation namespace. */
  constructor(private readonly scope?: SettingsScope<ConversationSettings>) {
    this.store = createSnapshotStore(this.snapshot(scope))
    if (scope !== undefined) {
      this.unsubscribe = scope.subscribe(() => { this.adopt(scope) })
      this.adopt(scope)
    }
  }

  /**
   * Read the current display preference snapshot.
   * @returns the current width, fill preference, and settings write state.
   */
  getSnapshot(): ConversationDisplaySettingsSnapshot { return this.store.getSnapshot() }

  /**
   * Subscribe to display preference and write-state changes.
   * @param listener - called after a preference or write-state change.
   * @returns an unsubscribe function.
   */
  subscribe(listener: () => void): () => void { return this.store.subscribe(listener) }

  /**
   * Read the current transcript width.
   * @returns the current width, clamped to the supported range.
   */
  width(): number { return this.getSnapshot().chatContentWidth }

  /**
   * Persist a transcript width after clamping it to the supported range.
   * Preview the pixel choice immediately. Leave fill mode in storage only
   * after the latest width is accepted. A failed second write retains the
   * accepted width and restores the saved fill preference for retry.
   * @param value - requested width in pixels.
   */
  setWidth(value: number): void {
    const width = clamp(value, CHAT_CONTENT_WIDTH_RANGE.min, CHAT_CONTENT_WIDTH_RANGE.max)
    const filling = this.getSnapshot().chatFullWidth
    if (width === this.width() && !filling) return
    this.pendingWidth = width
    if (filling) this.pendingFullWidth = false
    this.store.set({ ...this.getSnapshot(), chatContentWidth: width, chatFullWidth: false })
    if (this.scope === undefined) {
      this.pendingWidth = undefined
      this.pendingFullWidth = undefined
      return
    }
    void this.scope.set('chatContentWidth', width)
  }

  /**
   * Persist the fill-width preference; the pixel width stays stored for when
   * fill is turned off.
   * @param value - whether the transcript fills the pane.
   */
  setFullWidth(value: boolean): void {
    if (value === this.getSnapshot().chatFullWidth) return
    this.pendingFullWidth = value
    this.store.set({ ...this.getSnapshot(), chatFullWidth: value })
    if (this.scope === undefined) {
      this.pendingFullWidth = undefined
      return
    }
    void this.scope.set('chatFullWidth', value)
  }

  /** Release the settings subscription. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe?.()
  }

  private adopt(scope: SettingsScope<ConversationSettings>): void {
    if (this.disposed) return
    const value = scope.getSnapshot().value
    let settings = settingsFieldControlState(scope, 'chatContentWidth')
    const remoteWidth = clamp(
      value?.chatContentWidth ?? DEFAULT_CHAT_CONTENT_WIDTH,
      CHAT_CONTENT_WIDTH_RANGE.min,
      CHAT_CONTENT_WIDTH_RANGE.max,
    )
    const remoteFullWidth = value?.chatFullWidth ?? false
    if (settings.write.status === 'idle') {
      if (this.pendingWidth === remoteWidth) {
        this.pendingWidth = undefined
        // Only the last queued write publishes its outcome. Queue the dependent
        // edit after acceptance and keep the preview until both writes settle.
        if (this.pendingFullWidth === false && remoteFullWidth) {
          void scope.set('chatFullWidth', false)
          return
        }
      }
      if (this.pendingFullWidth === remoteFullWidth) this.pendingFullWidth = undefined
      // A different preference can publish the final settlement for this source.
      if (this.getSnapshot().settings.write.status === 'saving'
        && (this.pendingWidth !== undefined || this.pendingFullWidth !== undefined)) {
        settings = {
          ...settings,
          write: { status: 'error', code: 'display-settings-mismatch', message: 'Saved display settings differ from the selection.' },
        }
      }
    }
    if (settings.write.status === 'error' || settings.write.status === 'blocked') {
      this.pendingWidth = undefined
      this.pendingFullWidth = undefined
    }
    this.store.set({
      chatContentWidth: settings.write.status === 'saving' && this.pendingWidth !== undefined
        ? this.pendingWidth
        : remoteWidth,
      chatFullWidth: settings.write.status === 'saving' && this.pendingFullWidth !== undefined
        ? this.pendingFullWidth
        : remoteFullWidth,
      settings,
    })
  }

  private snapshot(scope?: SettingsScope<ConversationSettings>): ConversationDisplaySettingsSnapshot {
    return {
      chatContentWidth: DEFAULT_CHAT_CONTENT_WIDTH,
      chatFullWidth: false,
      settings: scope === undefined
        ? { status: 'ready', writable: true, writableReason: undefined, write: { status: 'idle' } }
        : settingsFieldControlState(scope, 'chatContentWidth'),
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? Math.round(value) : min))
}
