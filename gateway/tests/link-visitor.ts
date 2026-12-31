import { randomUUID } from 'node:crypto'
import { ExternalUsers } from '../src/external-users.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'

/** Start one dedicated visitor login for link tests.
 * @param context - Isolated organization's database.
 * @returns A verified external identity and its separate login service.
 */
export async function registerVisitor(context: PostgresRuntimeContext) {
  const users = new ExternalUsers(context,{ sessionTtlMs: 3_600_000,loginAdmission:{ maxActive:1,maxQueued:1 } })
  const form = new URLSearchParams({ username: randomUUID(),password:randomUUID(),identity:'register' })
  const created = await users.signIn(form,'127.0.0.1')
  if (typeof created === 'string') throw new Error(created)
  const visitor = await users.resolve(undefined,created.token)
  if (!visitor) throw new Error('Registration did not issue a visitor login')
  return { users,visitor,form,token:created.token }
}
