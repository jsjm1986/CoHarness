/**
 * Named backend registry of the storage hub.
 * @module @deepseek-ai/dsh-storage/src/registry
 */

import type { StorageBackend } from './backend.ts'
import { StorageError } from './error.ts'

/**
 * Mutable name → backend table. Multiple backends stay mounted side by side;
 * which backend serves which consumer is the consumer's configuration
 * (e.g. the domain layer's route table), never a hub-global choice.
 */
export class BackendRegistry {
  private readonly backends = new Map<string, StorageBackend>()
  private readonly drains = new WeakMap<StorageBackend, Set<() => Promise<void>>>()

  /**
   * Register a named backend. Registration is an effect: the returned
   * disposer removes the name. Disposal does NOT close the backend — the
   * owning plugin closes it after unregistering.
   * @param name - Backend name, e.g. `json` or `sqlite`.
   * @param backend - The backend instance.
   * @returns the disposer that unregisters the name.
   */
  register(name: string, backend: StorageBackend): () => void {
    if (this.backends.has(name)) {
      throw new StorageError('duplicate-backend', `storage backend '${name}' is already registered`)
    }
    this.backends.set(name, backend)
    return () => {
      // Remove only this registration's contribution: after dispose + re-register,
      // a stale disposer firing again must not remove the successor.
      if (this.backends.get(name) === backend) {
        this.backends.delete(name)
      }
    }
  }

  /**
   * Keep one consumer's cleanup reachable during backend withdrawal.
   * The consumer detaches the callback only after releasing the backend.
   * @param backend - Exact backend instance the consumer uses.
   * @param drain - Stops consumer admission and waits for accepted work.
   * @returns the disposer that removes this callback.
   */
  trackDrain(backend: StorageBackend, drain: () => Promise<void>): () => void {
    let callbacks = this.drains.get(backend)
    if (callbacks === undefined) {
      callbacks = new Set()
      this.drains.set(backend, callbacks)
    }
    callbacks.add(drain)
    return () => { callbacks.delete(drain) }
  }

  /**
   * Wait for the consumers of an unregistering backend to release it.
   * @param backend - Exact backend instance about to close.
   * @returns resolution after every drain, or rejection with their failures.
   */
  async drain(backend: StorageBackend): Promise<void> {
    const callbacks = this.drains.get(backend)
    if (callbacks === undefined) return
    const settled = await Promise.allSettled([...callbacks].map(callback => Promise.resolve().then(callback)))
    const failures: unknown[] = []
    for (const result of settled) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length > 0) throw new AggregateError(failures, 'storage consumers failed to drain')
  }

  /**
   * Resolve a backend by name.
   * @param name - Registered backend name.
   * @returns the backend.
   */
  get(name: string): StorageBackend {
    const backend = this.backends.get(name)
    if (!backend) {
      throw new StorageError(
        'backend-not-found',
        `storage backend '${name}' is not registered (registered: ${[...this.backends.keys()].join(', ') || 'none'})`,
      )
    }
    return backend
  }

  /**
   * Registered backend names, for diagnostics.
   * @returns a snapshot array of names.
   */
  names(): string[] {
    return [...this.backends.keys()]
  }
}
