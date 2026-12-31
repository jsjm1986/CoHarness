/** Read-only admission for macOS release activation and automatic rollback. */
import { access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installedRelease, managedRelease, requireMigrationDirectory, requireSwitchPermit } from './release-admission.ts'
import { resolvePostgresRuntimeContext } from './postgres/runtime-context.ts'
import type { GatewayConfig } from './config.ts'
import { readNodeContentDatabaseUrl } from './node-content-credentials.ts'
import { checkedNodeContentVersions, NODE_CONTENT_MIGRATION_LOCK_KEY, nodeContentMigrations } from './node-content-manifest.ts'
import { createPostgresPool, transaction, verifyReleaseMigrationLedger } from './postgres/database.ts'

class ReleaseSchemaError extends Error {}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

interface ReleaseDatabase {
  control: string
  nodeStaleMs: number
  organization: string
  node: string
  content?: NonNullable<GatewayConfig['nodeContent']> & { url: string }
}

async function releaseDatabase(release: string, launchEnvironment: NodeJS.ProcessEnv): Promise<ReleaseDatabase> {
  const gateway = join(release, 'gateway')
  process.chdir(gateway)
  const compiled = await exists(join(gateway, 'lib/index.js'))
  const moduleFile = (name: string) => join(gateway, compiled ? 'lib' : 'src', `${name}.${compiled ? 'js' : 'ts'}`)
  const env: NodeJS.ProcessEnv = { ...launchEnvironment, HGW_RELEASE_ROOT: release }
  const managed = moduleFile('node-config-store')
  const effective = await exists(managed)
    ? await (await import(pathToFileURL(managed).href) as typeof import('./node-config-store.ts')).loadManagedNodeEnvironment(env)
    : env
  const { loadConfig } = await import(pathToFileURL(moduleFile('config')).href) as typeof import('./config.ts')
  const { databaseUrlFromFile } = await import(pathToFileURL(moduleFile('postgres/database')).href) as typeof import('./postgres/database.ts')
  const cfg = loadConfig(effective)
  if (managedRelease(release)) requireMigrationDirectory(release, cfg.deployMigrationsDir)
  if (cfg.nodeContent === undefined && effective.HGW_NODE_CONTENT_DATABASE_URL_FILE?.trim()) {
    throw new ReleaseSchemaError('release does not resolve the configured node content database')
  }
  return {
    control: await databaseUrlFromFile(effective), nodeStaleMs: cfg.nodeStaleMs,
    organization: cfg.organizationSlug,
    node: cfg.computeNodeName,
    ...(cfg.nodeContent && { content: { ...cfg.nodeContent, url: await readNodeContentDatabaseUrl(cfg.nodeContent.databaseUrlFile) } }),
  }
}

function sameDatabases(previous: ReleaseDatabase, fallback: ReleaseDatabase): boolean {
  return previous.control === fallback.control && previous.organization === fallback.organization && previous.node === fallback.node
    && previous.content?.url === fallback.content?.url && previous.content?.volumeId === fallback.content?.volumeId
    && previous.content?.dataDirectory === fallback.content?.dataDirectory
}

type Approved = ReturnType<typeof installedRelease>

async function verifyContentSchema(content: NonNullable<ReleaseDatabase['content']>, directory: string, approved?: Approved): Promise<boolean> {
  const files = await nodeContentMigrations(directory)
  const pool = createPostgresPool(content.url, { max: 1, traceRole: 'content' })
  try {
    return await transaction(pool, async tx => {
      await tx.query('SET TRANSACTION READ ONLY')
      const lock = await tx.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS locked', [NODE_CONTENT_MIGRATION_LOCK_KEY])
      if (!lock.rows[0]?.locked || await checkedNodeContentVersions(tx, files) !== files.length) return false
      if (approved) {
        const { host } = approved.policy
        if (!host.content || host.content.dataDirectory !== content.dataDirectory || host.content.volumeId !== content.volumeId) return false
        return (await tx.query(`SELECT FROM node_content.volume v JOIN pg_database d ON d.oid=v.database_oid
          WHERE v.singleton AND v.volume_id=$1 AND d.datname=current_database() AND v.organization_id=$2
          AND v.node_id=$3 AND v.cluster_id::text=$4 AND d.datname=$5 AND NOT pg_is_in_recovery()`,
        [content.volumeId, host.organizationId, host.nodeId, host.content.clusterId, host.content.database])).rowCount === 1
      }
      return (await tx.query(`SELECT FROM node_content.volume v JOIN pg_database d ON d.oid=v.database_oid
        WHERE v.singleton AND v.volume_id=$1 AND d.datname=current_database()`, [content.volumeId])).rowCount === 1
    })
  } finally { await pool.end() }
}

/**
 * Verify every governance endpoint used by an approved process without invoking a migration writer.
 * @param pool - effective database endpoint.
 * @param root - verified installation root.
 * @param approved - current host and release approval.
 * @param organization - effective organization slug.
 * @param node - effective node name.
 * @returns existing organization and node identifiers.
 */
export async function verifyFixedGovernance(pool: ReturnType<typeof createPostgresPool>, root: string, approved: Approved,
  organization: string, node: string) {
  const { host } = approved.policy
  if (!(await verifyReleaseMigrationLedger(pool, join(root, 'gateway/deploy/postgres/migrations'), true))) {
    throw new ReleaseSchemaError('approved governance ledger must be exact')
  }
  const context = await resolvePostgresRuntimeContext(pool, organization, node)
  if (context.organizationId !== host.organizationId || context.nodeId !== host.nodeId
    || (await pool.query('SELECT 1 WHERE current_database()=$1 AND NOT pg_is_in_recovery()', [host.database])).rowCount !== 1) {
    throw new ReleaseSchemaError('unexpected governance database or organization/node')
  }
  return context
}

/** @param root - verified installation root.
 * @param approved - target host approval.
 * @param content - effective local content configuration, absent only on an approved control-only host.
 */
export async function verifyFixedContent(root: string, approved: Approved, content: GatewayConfig['nodeContent']) {
  if (!content && !approved.policy.host.content) return
  if (!content || !approved.policy.host.content || !(await verifyContentSchema({
    ...content, url: await readNodeContentDatabaseUrl(content.databaseUrlFile),
  }, join(root, 'gateway/deploy/node-content/migrations'), approved))) {
    throw new ReleaseSchemaError('unexpected node content volume, identity or ledger')
  }
}

async function main([mode, candidate, fallback]: string[]): Promise<void> {
  if ((mode !== 'activate' && mode !== 'rollback') || candidate === undefined || fallback === undefined) {
    throw new ReleaseSchemaError('invalid release schema check arguments')
  }
  const strict = managedRelease(candidate) || managedRelease(fallback)
  const approved = strict ? installedRelease(fallback, process.env.HGW_RELEASE_AUTHORITY) : undefined
  const proposed = strict ? installedRelease(candidate, process.env.HGW_RELEASE_AUTHORITY) : undefined
  const selected = await releaseDatabase(fallback, process.env)
  const source = candidate === fallback ? selected : await releaseDatabase(candidate, process.env)
  if (!sameDatabases(source, selected)) {
    throw new ReleaseSchemaError('fallback selects different database or node settings')
  }
  const pool = createPostgresPool(selected.control, { max: 1 })
  try {
    if (approved && proposed) {
      const context = await verifyFixedGovernance(pool, fallback, approved, selected.organization, selected.node)
      const { PostgresMaintenanceService } = await import('./postgres/maintenance-service.ts')
      const maintenance = new PostgresMaintenanceService(context, selected.nodeStaleMs)
      const owner = mode === 'activate' ? approved : proposed
      const state = await maintenance.releaseSwitchEpochs(source.nodeStaleMs)
      if (!state) throw new ReleaseSchemaError('writers must be quiesced in maintenance with a current report from the selected node')
      requireSwitchPermit(owner, state.maintenanceEpoch)
      await verifyFixedContent(fallback, approved, selected.content)
      if (selected.content) {
        const after = await maintenance.releaseSwitchEpochs(source.nodeStaleMs)
        if (!after || after.maintenanceEpoch !== state.maintenanceEpoch || after.writeEpoch !== state.writeEpoch) {
          throw new ReleaseSchemaError('writer evidence changed during content verification')
        }
        requireSwitchPermit(owner, after.maintenanceEpoch)
      }
      return
    }
    const directory = join(fallback, 'gateway/deploy/postgres/migrations')
    if (!(await verifyReleaseMigrationLedger(pool, directory, mode === 'rollback'))) {
      throw new ReleaseSchemaError('governance migration ledger does not match the release or a migration is in progress')
    }
  } finally { await pool.end() }
  if (selected.content !== undefined) {
    const directory = join(fallback, 'gateway/deploy/node-content/migrations')
    if (!(await verifyContentSchema(selected.content, directory).catch(() => false))) {
      throw new ReleaseSchemaError('node content migration ledger does not match the release or could not be verified')
    }
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  await main(process.argv.slice(2)).catch(error => {
    const reason = error instanceof ReleaseSchemaError ? error.message : 'database configuration or migration ledger could not be verified'
    console.error(`harness-gateway release schema check: ${reason}`)
    process.exitCode = 1
  })
}
