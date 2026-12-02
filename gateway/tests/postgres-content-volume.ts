/** Private databases for native node-content fixtures, where one database belongs to exactly one volume. */
import { randomUUID } from 'node:crypto'
import { createPostgresPool } from '../src/postgres/database.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'

/**
 * Allocate a database for one volume on a configured disposable PostgreSQL server.
 * @param template - validated test database on the same server as the volume proof directory.
 * @returns the private database URL and its asynchronous cleanup.
 */
export async function createTestContentVolume(template: string): Promise<{ url: string; [Symbol.asyncDispose](): Promise<void> }> {
  postgresTestDatabaseUrl(template)
  const admin = createPostgresPool(template, { max: 1 })
  const name = 'hgw_volume_' + randomUUID().replaceAll('-', '') + '_test'
  const url = new URL(template)
  url.pathname = '/' + name
  url.searchParams.delete('dbname')
  url.searchParams.delete('database')
  try {
    await admin.query(`CREATE DATABASE "${name}"`)
  } catch (error) {
    await admin.end()
    throw error
  }
  return {
    url: url.href,
    async [Symbol.asyncDispose]() {
      try { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`) }
      finally { await admin.end() }
    },
  }
}
