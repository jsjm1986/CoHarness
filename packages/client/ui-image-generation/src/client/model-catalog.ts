/** Browser copy of the Host's callable image models. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ImageModelCatalog } from '@deepseek-ai/dsh-image-generation/client'

/** Latest catalog answer; `failed` keeps no stale models on screen. */
export type ImageCatalogState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly catalog: ImageModelCatalog }
  | { readonly status: 'failed' }

/** Reads the catalog on demand and again when the Host reports a change while someone is looking at it. */
export class ImageCatalogController {
  /** Latest catalog read, shared by the settings card and its tests. */
  readonly state: SnapshotStore<ImageCatalogState> = createSnapshotStore<ImageCatalogState>({ status: 'loading' })
  private viewers = 0
  private reads = 0

  /** @param read - one Host catalog read; undefined reports a refused or failed read. */
  constructor(private readonly read: () => Promise<ImageModelCatalog | undefined>) {}

  /**
   * Keep the catalog current while one form is on screen.
   * @returns the disposer of this viewer.
   */
  readonly watch = (): () => void => {
    this.viewers += 1
    void this.load()
    return () => { this.viewers -= 1 }
  }

  /** Read again after a Host change; without a viewer the next form reads for itself. */
  readonly invalidate = (): void => { if (this.viewers > 0) void this.load() }

  /**
   * Read the catalog now.
   * @returns settlement after the answer is published.
   */
  readonly load = async (): Promise<void> => {
    const read = ++this.reads
    const catalog = await this.read()
    // A newer read already describes a later state.
    if (read !== this.reads) return
    this.state.set(catalog === undefined ? { status: 'failed' } : { status: 'ready', catalog })
  }
}
