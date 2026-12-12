/**
 * Backup registry binding each `pg_dump` artifact to its managed-file
 * manifest and the write epoch it was taken under. The registry is what makes
 * a restore auditable: the applier verifies the dump and records the outcome
 * on the same row administrators read.
 */
import { publicNumber, type PostgresRuntimeContext } from './runtime-context.ts'
import { parseManagedSnapshot, type ManagedSnapshot } from '../managed-files.ts'
import { transaction, type Queryable } from './database.ts'
import { lockAdministrator } from './administrator-authority.ts'

export type BackupStatus = 'recording' | 'verified' | 'failed' | 'restored'

/** Administrator-facing backup row; carries no dump contents or secrets. */
export interface BackupRecordView {
  id: string
  path: string
  format: string
  migrationVersion: number
  writeEpoch: string
  sizeBytes: number | null
  sha256: string | null
  managedSnapshot: ManagedSnapshot | null
  status: BackupStatus
  createdBy: number | null
  createdAt: string
  verifiedAt: string | null
  restoredAt: string | null
  error: string | null
}

/** List metadata and versioned manifest presence. Restore validates the complete manifest. */
export type BackupRecordSummary = Omit<BackupRecordView, 'managedSnapshot'> & { hasManagedSnapshot: boolean }

/** A registry request was invalid or addressed a missing backup row. */
export class BackupError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message) }
}

function metadata(row: Record<string, unknown>): Omit<BackupRecordView, 'managedSnapshot'> {
  return {
    id: String(row.id),
    path: String(row.path),
    format: String(row.format),
    migrationVersion: Number(row.migration_version),
    writeEpoch: String(row.write_epoch),
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    sha256: row.sha256 as string | null,
    status: row.status as BackupStatus,
    createdBy: row.created_by === null ? null : publicNumber(row.created_by as string | number, 'backup actor'),
    createdAt: String(row.created_at),
    verifiedAt: row.verified_at as string | null,
    restoredAt: row.restored_at as string | null,
    error: row.error as string | null,
  }
}

function view(row: Record<string, unknown>): BackupRecordView {
  const files = row.managed_files
  return { ...metadata(row), managedSnapshot: Array.isArray(files) ? null : parseManagedSnapshot(files) }
}

const COLUMNS = `b.id,b.path,b.format,b.migration_version,b.write_epoch,b.size_bytes,b.sha256,
  b.status,(SELECT u.public_id FROM harness.users u WHERE u.id=b.created_by) created_by,
  b.created_at,b.verified_at,b.restored_at,b.error`

export class PostgresBackupService {
  /** @param context - database and organization owned by this Gateway */
  constructor(private readonly context: PostgresRuntimeContext) {}

  private withAdministrator<T>(actor: number | undefined, operation: (database: Queryable) => Promise<T>): Promise<T> {
    if (actor === undefined) return operation(this.context.pool)
    return transaction(this.context.pool, async client => {
      await lockAdministrator(client, this.context, actor)
      return operation(client)
    })
  }

  /** List newest backups for the deployment page.
   * @param limit - maximum number of registry rows.
   * @returns display metadata and versioned manifest presence for each backup.
   */
  async list(limit = 50): Promise<BackupRecordSummary[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('backup limit out of range')
    const result = await this.context.pool.query<Record<string, unknown> & { has_managed_snapshot: boolean }>(
      `SELECT ${COLUMNS},COALESCE(b.managed_files->'version'='1'::jsonb,false) has_managed_snapshot
       FROM harness.backup_records b WHERE b.organization_id=$1 ORDER BY b.created_at DESC LIMIT $2`,
      [this.context.organizationId, limit],
    )
    return result.rows.map(row => ({ ...metadata(row), hasManagedSnapshot: row.has_managed_snapshot }))
  }

  /**
   * Read an organization-owned registry row or report404.
   * @param id - selected backup identity.
   * @param actor - authenticated administrator retained through this read; omission permits trusted applier work.
   * @returns the selected backup metadata.
   */
  async get(id: string, actor?: number): Promise<BackupRecordView> {
    return (await this.verificationTarget(id, actor)).record
  }

  /**
   * Pin a verification to the registry revision that supplied the manifest.
   * @param id - organization-owned backup identity.
   * @param actor - optional administrator for the read.
   * @returns the backup and the short-lived revision for this verification attempt.
   */
  verificationTarget(id: string, actor?: number): Promise<{ record: BackupRecordView; revision: string }> {
    return this.withAdministrator(actor, async database => {
      const result = await database.query<Record<string, unknown> & { revision: string }>(
        `SELECT ${COLUMNS},b.managed_files,b.xmin::text revision FROM harness.backup_records b WHERE b.organization_id=$1 AND b.id=$2`,
        [this.context.organizationId, id],
      )
      const row = result.rows[0]
      if (row === undefined) throw new BackupError(404, 'backup-not-found')
      return { record: view(row), revision: row.revision }
    })
  }

  /**
   * Record a finished dump with its managed-file manifest. `migrationVersion`
   * and `writeEpoch` pin the backup to the schema and fencing it was taken
   * under so a restore can report drift instead of guessing. A supplied administrator
   * retains current authority through insertion and the returned row; null permits trusted applier work.
   */
  async record(input: {
    path: string
    migrationVersion: number
    writeEpoch: bigint
    sizeBytes: number
    sha256: string
    managedSnapshot: ManagedSnapshot
    /** Public user number of the administrator, or null for the applier. */
    actor: number | null
  }): Promise<BackupRecordView> {
    return this.withAdministrator(input.actor ?? undefined, async database => {
      let actorUuid: string | null = null
      if (input.actor !== null) {
        const user = await database.query<{ id: string }>(
          'SELECT id FROM harness.users WHERE organization_id=$1 AND public_id=$2',
          [this.context.organizationId, String(input.actor)],
        )
        actorUuid = user.rows[0]!.id
      }
      const inserted = await database.query<Record<string, unknown>>(
        `INSERT INTO harness.backup_records AS b(organization_id,path,migration_version,write_epoch,size_bytes,sha256,managed_files,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLUMNS},b.managed_files`,
        [this.context.organizationId, input.path, input.migrationVersion, input.writeEpoch.toString(),
          input.sizeBytes, input.sha256, JSON.stringify(parseManagedSnapshot(input.managedSnapshot)), actorUuid],
      )
      return view(inserted.rows[0]!)
    })
  }

  /**
   * Record verification success or failure under current supplied administrator authority.
   * @param id - organization-owned backup identity.
   * @param verified - whether the complete artifact passed verification.
   * @param error - failure diagnostic without credentials.
   * @param actor - initiating administrator retained through update and response read; omission permits trusted applier work.
   * @param revision - revision captured before an asynchronous verification, when applicable.
   * @returns the updated registry state. Failed verification clears the current proof but keeps restore history.
   */
  setVerified(id: string, verified: boolean, error?: string, actor?: number, revision?: string): Promise<BackupRecordView> {
    return this.withAdministrator(actor, async database => {
      const updated = await database.query<Record<string, unknown>>(
        `UPDATE harness.backup_records AS b SET status=CASE WHEN NOT $3 THEN 'failed'
           WHEN status='restored' OR restored_at IS NOT NULL THEN 'restored' ELSE 'verified' END,
           verified_at=CASE WHEN $3 THEN now() END, error=$4
         WHERE organization_id=$1 AND id=$2 AND ($5::text IS NULL OR b.xmin::text=$5)
         RETURNING ${COLUMNS},b.managed_files`,
        [this.context.organizationId, id, verified, error ?? null, revision ?? null],
      )
      if (updated.rows[0]) return view(updated.rows[0])
      const current = await database.query('SELECT 1 FROM harness.backup_records WHERE organization_id=$1 AND id=$2',
        [this.context.organizationId, id])
      if (!current.rowCount) throw new BackupError(404, 'backup-not-found')
      throw new BackupError(409, 'backup-state-conflict')
    })
  }
}
