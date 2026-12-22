/** Browser availability/choice state and the launch carrier for the split button. */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { OPEN_IN_APP_APPS_ROUTE, OPEN_IN_APP_OPEN_ROUTE, type OpenInAppAppsPayload, type OpenInAppOpenPayload } from './shared.ts'

/** A pending read, a retryable error, or a confirmed list in Host order. */
export type AppCatalog = readonly string[] | null | 'failed'

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>

/**
 * Owns the page’s shared availability read, the persisted last choice, and
 * the launch POST. Availability and choice publish through uSES-safe sources
 * so every Session header shares one truth.
 */
export class OpenInAppController {
  /** Current availability and read status. */
  readonly apps: SnapshotStore<AppCatalog> = createSnapshotStore<AppCatalog>(null)
  /** Last chosen app id, or empty before the first choice, shared across sessions and browser restarts. */
  readonly choice: SnapshotStore<string> = createSnapshotStore<string>('', {
    persist: { name: 'dsh.open-in-app.choice' },
  })

  private loading: Promise<void> | undefined

  /**
   * @param fetcher - HTTP carrier for the apps read and the launch POST.
   */
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  /**
   * Share concurrent reads. Cache a confirmed list, including an empty one.
   * A failed read can be retried on the same page.
   * @returns after availability is published.
   */
  load(): Promise<void> {
    this.loading ??= this.run().finally(() => {
      if (this.apps.getSnapshot() === 'failed') this.loading = undefined
    })
    return this.loading
  }

  /**
   * Remember one picked app id.
   * @param appId - catalog id from the availability list.
   */
  choose(appId: string): void {
    this.choice.set(appId)
  }

  /**
   * Launch one installed app on a workspace directory.
   * @param appId - catalog id from the availability list.
   * @param path - the session's absolute workspace directory.
   * @returns after the host acknowledged the launch; rejects on any failure.
   */
  async launch(appId: string, path: string): Promise<void> {
    const body: OpenInAppOpenPayload = { app: appId, path }
    const response = await this.fetcher(OPEN_IN_APP_OPEN_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`open failed: HTTP ${String(response.status)}`)
  }

  private async run(): Promise<void> {
    this.apps.set(null)
    let apps: AppCatalog = 'failed'
    try {
      const response = await this.fetcher(OPEN_IN_APP_APPS_ROUTE, {
        headers: { accept: 'application/json' },
      })
      if (response.ok) {
        const payload = await response.json() as OpenInAppAppsPayload
        if (Array.isArray(payload.apps)) apps = payload.apps.filter(id => typeof id === 'string')
      } else if (response.status === 403) {
        // 403 means the host deployment refuses local desktop launching; hide the button instead of offering retry.
        apps = []
      }
    } catch {
      // Network and JSON decoding failures leave the catalog available for retry.
    }
    this.apps.set(apps)
  }
}
