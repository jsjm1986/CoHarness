/** Independent content-to-terminal records keep concurrent browser writes disjoint. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WebTerminalId } from '../types.ts'

const PREFIX = 'dsh.terminal.binding.v2.'

/** Saved recovery targets keyed by Session and globally unique terminal content identity. */
export class TerminalBindings {
  private readonly memory = new Map<string, WebTerminalId>()

  constructor(private readonly ownerKey: (sessionId: SessionId) => string | undefined) {}

  /**
   * Read a saved target, retaining this window's value when storage is unavailable.
   * @param sessionId - owning Session.
   * @param contentId - terminal content identity, shared only by deliberate copies.
   * @returns the existing Host identity, if one has been saved.
   */
  get(sessionId: SessionId, contentId: string): WebTerminalId | undefined {
    const key = this.key(sessionId, contentId)
    if (key === undefined) return undefined
    const known = this.memory.get(key)
    if (known !== undefined) return known
    if (typeof localStorage === 'undefined') return undefined
    try {
      const raw = localStorage.getItem(key)
      if (raw === null) return undefined
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'string' || !/^[\w-]{1,128}$/u.test(value)) return undefined
      this.memory.set(key, value as WebTerminalId)
      return value as WebTerminalId
    } catch (_storageUnavailable) { return undefined }
  }

  /**
   * Save an identity before its Host allocation begins.
   * @param sessionId - owning Session.
   * @param contentId - globally unique terminal content identity.
   * @param id - existing or newly allocated Host identity.
   * @param pending - the Host has not yet confirmed this new tab.
   */
  set(sessionId: SessionId, contentId: string, id: WebTerminalId, pending = false): void {
    const key = this.key(sessionId, contentId)
    if (key === undefined) throw new Error('Terminal ownership is not verified')
    this.memory.set(key, id)
    if (typeof localStorage === 'undefined') return
    try {
      localStorage.setItem(key, JSON.stringify(id))
      if (pending) localStorage.setItem(key + '.pending', id)
      else localStorage.removeItem(key + '.pending')
    } catch (error) { console.error('Terminal binding persistence failed:', error) }
  }

  /**
   * Check the saved id again before offering or completing a pending allocation.
   * @param sessionId - owning Session.
   * @param contentId - sidebar content identity.
   * @param id - id reserved for the original creation.
   * @returns true only while this binding still has the original pending marker.
   */
  pending(sessionId: SessionId, contentId: string, id: WebTerminalId): boolean {
    const key = this.key(sessionId, contentId)
    if (key === undefined || typeof localStorage === 'undefined') return false
    try {
      return localStorage.getItem(key) === JSON.stringify(id) && localStorage.getItem(key + '.pending') === id
    } catch (_storageUnavailable) { return false }
  }

  /**
   * Remove this content's target after its close intent has been saved.
   * @param sessionId - owning Session.
   * @param contentId - closing terminal content identity.
   */
  delete(sessionId: SessionId, contentId: string): void {
    const key = this.key(sessionId, contentId)
    if (key === undefined) return
    this.memory.delete(key)
    if (typeof localStorage === 'undefined') return
    try {
      localStorage.removeItem(key)
      localStorage.removeItem(key + '.pending')
    } catch (error) { console.error('Terminal binding cleanup failed:', error) }
  }

  /** Release cached values when the Client service is disposed. */
  clear(): void { this.memory.clear() }

  private key(sessionId: SessionId, contentId: string): string | undefined {
    const owner = this.ownerKey(sessionId)
    return owner === undefined ? undefined : PREFIX + JSON.stringify([owner, contentId])
  }
}
