/** Test-only PostgreSQL selection without opening a database connection. */
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'

const message = 'HGW_TEST_DATABASE_URL must select a disposable test database ending in _test, _accept, or _acceptance'

/**
 * Validate the actual driver-selected database rather than a suffix in URI credentials or query fields.
 * @param {string | undefined} value - configured test URI; absence permits a keyless suite to skip.
 * @returns {string | undefined} the validated URI, or undefined when no test database was supplied.
 */
export function postgresTestDatabaseUrl(value) {
  if (value === undefined) return undefined
  try {
    const uri = new URL(value)
    if ((uri.protocol !== 'postgres:' && uri.protocol !== 'postgresql:') || uri.pathname.length < 2) throw new Error(message)
    const database = new Client({ connectionString: value }).database
    if (typeof database !== 'string' || !/(_test|_accept|_acceptance)$/u.test(database)) throw new Error(message)
  } catch {
    throw new Error(message)
  }
  return value
}

/**
 * Give one connection a unique name for fixture assertions on pg_stat_activity.
 * @param {string} databaseUrl - validated test database URI.
 * @param {string} applicationName - name owned by the fixture.
 * @returns {string} URI with the fixture name overriding any inherited name.
 */
export function postgresTestApplicationUrl(databaseUrl, applicationName) {
  const url = new URL(databaseUrl)
  url.searchParams.set('application_name', applicationName)
  return url.href
}

/**
 * Provision one isolated database per destructive spec file over the validated test server.
 * Files that drop or rebuild the harness schema cannot share the lane database: parallel
 * Vitest workers demolish the schema under one another's in-flight queries. Database
 * creation is the server's own atomic namespace allocation; the random suffix keeps the
 * disposable-database marker required of HGW_TEST_DATABASE_URL.
 * @param {string} baseUrl - validated test URI whose server and credentials carry provisioning rights.
 * @returns {Promise<{ url: string, database: string, drop(): Promise<void> }>} isolated connection URI and its owner-side drop.
 */
export async function provisionPostgresTestDatabase(baseUrl) {
  const database = `hgw_${randomUUID().replaceAll('-', '')}_test`
  const provision = new Client({ connectionString: baseUrl })
  await provision.connect()
  try {
    await provision.query(`CREATE DATABASE "${database}"`)
  } finally {
    await provision.end()
  }
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return {
    url: url.href,
    database,
    async drop() {
      const client = new Client({ connectionString: baseUrl })
      await client.connect()
      try {
        await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
      } finally {
        await client.end()
      }
    },
  }
}
