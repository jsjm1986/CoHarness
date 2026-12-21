/** One accepted preference drives every developer-tool consumer. */
import { settingsFieldControlState, type ObservableSnapshot, type SettingsScope } from '@deepseek-ai/dsh-client-runtime/client'
import type { DeveloperToolsSettings } from '../developer-tools-settings.ts'

/** Coding views stay hidden until the account or standalone Host supplies an accepted preference. */
export class DeveloperToolsPreference {
  /** Accepted enablement, observable through renderer-bound hooks. */
  readonly enabled: ObservableSnapshot<boolean>
  /** Whether the current settings scope accepts changes to this preference. */
  readonly writable: ObservableSnapshot<boolean>

  /**
   * @param scope - settings-owned namespace controller.
   */
  constructor(private readonly scope: SettingsScope<DeveloperToolsSettings>) {
    this.writable = {
      getSnapshot: () => {
        const { status, writable } = settingsFieldControlState(scope, 'enabled')
        return status === 'ready' && writable
      },
      subscribe: listener => scope.subscribe(listener),
    }
    this.enabled = {
      getSnapshot: () => scope.getSnapshot().value?.enabled ?? false,
      subscribe: (listener) => {
        let previous = this.enabled.getSnapshot()
        return scope.subscribe(() => {
          const next = this.enabled.getSnapshot()
          if (next === previous) return
          previous = next
          listener()
        })
      },
    }
  }

  /**
   * Persist a coding view choice with ordered writes.
   * @param enabled - requested developer-tool mode.
   * @returns settlement after acceptance. Rejects if storage changes or the write fails.
   */
  async setEnabled(enabled: boolean): Promise<void> {
    const source = settingsFieldControlState(this.scope, 'enabled').mode
    await this.scope.set('enabled', enabled)
    const { mode, write } = settingsFieldControlState(this.scope, 'enabled')
    if (mode !== source || write.status === 'blocked' || write.status === 'error') {
      throw new Error('Developer tools preference was not saved')
    }
  }
}
