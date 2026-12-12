/** Durable attachment cleanup for archive purges and direct project Session removal. */
import type { PoolClient } from 'pg'
import type { ConversationArchiveId } from '../archive-identity.ts'

/** Attachment identity read from the same content store as the Session tree. */
export interface ConversationFileProof {
  local_path: string
  sha256: string
  byte_length: string
}

/**
 * Retain one job per path and quarantine all distinct proofs when they disagree.
 * @param client - transaction that owns the tree and deletes its file records.
 * @param schema - content store containing both the archive and its cleanup queue.
 * @param owner - purged archive on the serving node.
 * @param files - attachments selected from that archive's Session tree.
 * @returns when the cleanup jobs have been registered in the caller's transaction.
 */
export async function queueConversationFileCleanup(
  client: PoolClient,
  schema: 'harness' | 'node_content',
  owner: { organizationId: string; nodeId: string; archiveId: ConversationArchiveId },
  files: readonly ConversationFileProof[],
): Promise<void> {
  if (!files.length) return
  if (files.some(file => !file.local_path.length || file.local_path.length > 4_096)) {
    throw new Error('archive content path is outside the cleanup path limit')
  }
  await client.query(`WITH proofs AS (
      SELECT DISTINCT local_path,sha256,byte_length
      FROM unnest($4::text[],$5::text[],$6::bigint[]) AS input(local_path,sha256,byte_length)
    )
    INSERT INTO ${schema}.conversation_archive_file_cleanup AS queued
      (node_id,organization_id,archive_id,local_path,expected_sha256,expected_bytes,next_attempt_at,last_error)
    SELECT $3::uuid,$1,$2,local_path,
      CASE WHEN count(*)=1 THEN min(sha256) END,
      CASE WHEN count(*)=1 THEN min(byte_length) END,
      CASE WHEN count(*)=1 THEN now() ELSE 'infinity'::timestamptz END,
      CASE WHEN count(*)>1 THEN jsonb_build_object('reason','conflicting-attachment-proofs','proofs',
        jsonb_agg(jsonb_build_object('sha256',sha256,'bytes',byte_length::text) ORDER BY sha256,byte_length))::text END
    FROM proofs GROUP BY local_path
    ON CONFLICT (organization_id,archive_id,local_path) DO UPDATE SET
      expected_sha256=NULL,expected_bytes=NULL,next_attempt_at='infinity',lease_until=NULL,last_error=EXCLUDED.last_error
    WHERE queued.node_id=EXCLUDED.node_id AND EXCLUDED.next_attempt_at='infinity'`, [
    owner.organizationId, owner.archiveId, owner.nodeId, files.map(file => file.local_path),
    files.map(file => file.sha256), files.map(file => file.byte_length),
  ])
}
