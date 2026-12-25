/** One live prompt per interactive owner connection. No answer survives the connection or the action. */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ForgeWriteRequest } from '@deepseek-ai/dsh-experimental-forge/types'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { ForgeWriteChannel, ForgeWriteFrame, ForgeWriteId, ForgeWritePrompt } from './types.ts'

interface Waiting {
  readonly prompt: ForgeWritePrompt
  readonly finish: (accepted: boolean) => void
}

interface Listener {
  readonly peer: PeerScope | undefined
  waiting: Waiting | null
  changed: PromiseWithResolvers<void>
}

// The standalone Web gateway authorizes the caller through its Host policy and carries no PeerScope.
function interactive(peer: PeerScope | undefined): boolean {
  if (peer === undefined) return true
  // Installed providers can extend PrincipalMap even when this package builds with just the owner.
  const kind: string = peer.principal.kind
  return kind === 'owner' && peer.interactions === 'answer' && !peer.signal.aborted
}

/** A decision is bound to a live channel, the Peer when present, and an unrepeatable write identifier. */
export class WriteConfirmations {
  private readonly listeners = new Map<ForgeWriteChannel, Listener>()
  private readonly lifetime = new AbortController()

  /**
   * Offer the current write to a new owner confirmation surface.
   * @param peer - connection of the stream.
   * @param signal - ends on unsubscribe.
   * @returns the live channel and its prompt, cleared after each decision.
   */
  async *follow(peer: PeerScope | undefined, signal: AbortSignal): AsyncIterable<ForgeWriteFrame> {
    if (!interactive(peer)) return
    const end = AbortSignal.any(peer === undefined ? [signal, this.lifetime.signal] : [peer.signal, signal, this.lifetime.signal])
    const channel = brandString<ForgeWriteChannel>(randomUUID())
    if (end.aborted) return
    const listener: Listener = { peer, waiting: null, changed: Promise.withResolvers() }
    const close = (): void => {
      if (this.listeners.get(channel) !== listener) return
      this.listeners.delete(channel)
      listener.waiting?.finish(false)
      listener.changed.resolve()
    }
    this.listeners.set(channel, listener)
    end.addEventListener('abort', close, { once: true })
    try {
      while (!end.aborted) {
        const { promise } = listener.changed
        yield { channel, prompt: listener.waiting?.prompt ?? null }
        await promise
        listener.changed = Promise.withResolvers()
      }
    } finally {
      end.removeEventListener('abort', close)
      close()
    }
  }

  /**
   * Request a fresh decision for one concrete CLI invocation. Missing listeners and overlapping requests are denied.
   * @param peer - connection that initiated the action.
   * @param channel - capability issued only on the originating stream.
   * @param url - canonical target on the code host.
   * @param request - effective arguments and authenticated identity.
   * @param signal - cancels this write only.
   * @returns whether this invocation was explicitly approved.
   */
  async ask(
    peer: PeerScope | undefined, channel: ForgeWriteChannel, url: string, request: ForgeWriteRequest, signal: AbortSignal,
  ): Promise<boolean> {
    const active = (): boolean => !signal.aborted
    if (!interactive(peer) || !active()) return false
    const listener = this.listeners.get(channel)
    if (listener?.waiting !== null || listener.peer !== peer) return false
    const answer = Promise.withResolvers<boolean>()
    const cancel = (): void => { finish(false) }
    const finish = (accepted: boolean): void => {
      signal.removeEventListener('abort', cancel)
      listener.waiting = null
      listener.changed.resolve()
      answer.resolve(accepted)
    }
    const prompt = { ...request, url, id: brandString<ForgeWriteId>(randomUUID()) }
    listener.waiting = { prompt, finish }
    signal.addEventListener('abort', cancel, { once: true })
    listener.changed.resolve()
    return await answer.promise && active() && interactive(peer) && this.listeners.get(channel) === listener
  }

  /**
   * Answer once, ignoring stale or foreign identifiers.
   * @param peer - connection of the caller.
   * @param channel - capability issued only on the originating stream.
   * @param id - identifier received on that stream.
   * @param accepted - explicit decision.
   * @returns whether the prompt was pending on that connection.
   */
  answer(peer: PeerScope | undefined, channel: ForgeWriteChannel, id: ForgeWriteId, accepted: boolean): boolean {
    if (!interactive(peer)) return false
    const listener = this.listeners.get(channel)
    if (listener?.peer !== peer) return false
    const waiting = listener?.waiting
    if (waiting?.prompt.id !== id) return false
    waiting.finish(accepted)
    return true
  }

  /** Reject pending actions and stop their streams. */
  dispose(): void {
    this.lifetime.abort()
  }
}
