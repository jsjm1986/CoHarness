/** Per-command write policy for explicitly configured GitLab hosts. */

import type { ForgeWriteConfirmation } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import { GitLabApi } from './api.ts'
import type { GlabRunner } from './glab.ts'

/** One authenticated host and the literal arguments and stdin the CLI will receive. */
export type GitLabWritePolicy = (
  host: string, args: readonly string[], input: string | undefined, signal: AbortSignal,
) => Promise<boolean>

const actor = z.object({ id: z.number().int().positive(), username: z.string().min(1) })

/**
 * Bind each mutation to the requesting peer's choice and the current GitLab identity.
 * A previous approval never authorizes a follow-up command, including a retry or a second write in a review.
 * @param glab - the same CLI runner used for the write.
 * @param hosts - the active provider's explicitly listed hosts.
 * @param confirm - interactive answerer of the current action.
 * @returns a policy that denies missing accounts, refusal and changes of identity.
 */
export function gitLabConfirmation(glab: GlabRunner, hosts: readonly string[], confirm: ForgeWriteConfirmation): GitLabWritePolicy {
  const served = new Set(hosts.map(host => host.toLowerCase()))
  const api = new GitLabApi(glab)
  async function current(host: string, signal: AbortSignal): Promise<z.infer<typeof actor> | undefined> {
    const read = await api.rest(host, 'user', signal)
    if (!read.ok) return undefined
    return actor.safeParse(read.body).data
  }
  return async (host, args, input, signal) => {
    if (!served.has(host.toLowerCase())) return false
    const before = await current(host, signal)
    if (before === undefined) return false
    signal.throwIfAborted()
    const accepted = await confirm({
      host, args, account: before.username, accountId: before.id, body: input ?? null,
    }, signal)
    signal.throwIfAborted()
    if (!accepted) return false
    const after = await current(host, signal)
    return after?.id === before.id && after.username === before.username
  }
}
