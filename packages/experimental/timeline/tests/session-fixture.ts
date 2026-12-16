import type { Context } from '@deepseek-ai/cordis'
import type { CreateSessionOptions, Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
export { SessionStore as MemorySessionDataService } from '@deepseek-ai/dsh-session'

type Options = CreateSessionOptions & { id: SessionId; header?: SessionHeader }

export function createUnpublishedSession(ctx: Context, { id, header, ...options }: Options): Session {
  return ctx.sessions.prepare(id, header === undefined ? options : { ...options, meta: header })
}

export function createLiveSession(ctx: Context, { id, ...options }: Options): Session {
  return ctx.sessions.create(id, options)
}
