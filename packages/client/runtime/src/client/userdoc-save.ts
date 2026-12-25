/**
 * Cross-plugin contract for saving workspace files, generated text, blobs, or
 * private resource URLs into "My Documents" via a destination-picker dialog.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ObservableSnapshot } from './contract/store.ts'
import type { WorkspaceTransferTarget } from './workspace-file-transfer.ts'

/** Content source handed to {@link UserDocSaveService.open}. */
export type SaveToDocumentsSource =
  | {
    readonly kind: 'workspace-file'
    readonly sessionId: SessionId
    readonly path: string
    readonly runtimeTarget?: WorkspaceTransferTarget
    readonly suggestedName?: string
  }
  | {
    readonly kind: 'text'
    readonly fileName: string
    readonly mediaType: string
    readonly text: string
  }
  | {
    readonly kind: 'blob'
    readonly fileName: string
    readonly mediaType: string
    readonly loadBytes: (signal: AbortSignal) => Promise<Uint8Array>
  }
  | {
    readonly kind: 'url'
    readonly fileName: string
    readonly mediaType?: string
    readonly url: string
  }

/**
 * Browser Cordis service provided by `@deepseek-ai/dsh-client-ui-documents`.
 * Consumers check `ctx.get('userDocSave')` so minimal compositions without the
 * document manager stay functional without importing UI-documents code.
 */
export interface UserDocSaveService {
  /**
   * Open the Save to My Documents dialog so the user can choose a destination
   * space, target folder (or create a new folder), and filename before saving.
   * @param source - content source to transfer into the chosen document folder.
   */
  open(source: SaveToDocumentsSource): void
}

/**
 * Observe whether the optional `userDocSave` Cordis service is currently mounted,
 * updating whenever the service is provided or withdrawn regardless of mount order.
 * @param ctx - Client Cordis context.
 * @returns an observable boolean reflecting `ctx.get('userDocSave') !== undefined`.
 */
export function observeUserDocSave(ctx: Context): ObservableSnapshot<boolean> {
  return {
    getSnapshot: () => ctx.get('userDocSave') !== undefined,
    subscribe: listener => ctx.on('internal/service', (name) => {
      if (name === 'userDocSave') listener()
    }),
  }
}
