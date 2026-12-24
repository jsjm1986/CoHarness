/** Project-participant and share-recipient labels for user and steering Chat bubbles. */

/** Participant label projected from durable message source metadata. */
export interface MessageSender {
  readonly name: string
  readonly admin: boolean
  /** The author entered through a guest share link, so the name is self-declared. */
  readonly guest: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/**
 * Project a Chat sender label from durable `user/message` source metadata.
 * @param source - message source recorded on the conversation node.
 * @returns display name with admin and guest flags, or undefined when absent.
 */
export function messageSender(source: unknown): MessageSender | undefined {
  const participant = record(record(source)?.participant)
  if (participant === undefined) return undefined
  // A share recipient acts under the sharer's account; the grant names the author.
  const share = record(participant.share)
  if (share !== undefined) {
    const actor = trimmed(share.actorDisplayName)
    return actor === undefined ? undefined : { name: actor, admin: false, guest: share.audience === 'guest' }
  }
  const name = trimmed(participant.displayName) ?? trimmed(participant.username)
  if (name === undefined) return undefined
  return { name, admin: participant.role === 'admin', guest: false }
}

/**
 * Detect the durable model-visible attribution notice preceding a project message.
 * @param source - message source recorded on the conversation node or event.
 * @returns true when Chat must omit the notice from the transcript.
 */
export function isCollaborationAttributionNotice(source: unknown): boolean {
  const candidate = record(source)
  return candidate?.kind === 'collaboration-context'
    && candidate.form === 'notice'
}
