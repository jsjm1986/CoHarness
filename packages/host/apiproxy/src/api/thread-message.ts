/**
 * Identify consultation branches when filtering the directory and applying Host restrictions.
 * @param id - Session identifier assigned by the delivery service.
 * @returns Whether this is a reserved read-only branch identity.
 */
export function isConsultation(id: string): boolean {
  return /^consult-[0-9a-f]{64}$/u.test(id)
}

/**
 * Identify the two text blocks of a forwarded prompt for display and preview.
 * The first block identifies the sender to the model. The second is the body.
 * This distinction grants no permissions and cannot replace sender authorization.
 * @param source - durable message source or pending prompt identity.
 * @param content - original message blocks in log order.
 * @returns sender kind for a marked two-part delivery, otherwise undefined.
 */
export function threadMessageKind(source: unknown, content: readonly unknown[]): 'MESSAGE' | 'NEW_TASK' | undefined {
  if (content.length !== 2 || typeof source !== 'object' || source === null || !('rpcId' in source)
    || typeof source.rpcId !== 'string' || !source.rpcId.startsWith('thread-message-')) return undefined
  const [header, payload] = content
  if (typeof header !== 'object' || header === null || !('text' in header) || typeof header.text !== 'string'
    || !header.text.startsWith('【来自其他对话】') || typeof payload !== 'object' || payload === null
    || !('text' in payload) || typeof payload.text !== 'string') return undefined
  if (source.rpcId.startsWith('thread-message-MESSAGE-')) return 'MESSAGE'
  if (source.rpcId.startsWith('thread-message-NEW_TASK-')) return 'NEW_TASK'
  return undefined
}
