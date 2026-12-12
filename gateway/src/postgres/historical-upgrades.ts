/** Compatibility steps for exact released SQL bytes. All run inside the migration's own transaction. */
import type { PoolClient } from 'pg'

/** Resolve only collisions in v124's automatic rename, using its node precedence and policy exclusions. */
async function reserveStewardNames(client: PoolClient): Promise<void> {
  await client.query('LOCK TABLE harness.projects IN SHARE ROW EXCLUSIVE MODE')
  // v124 starts with ALTER TABLE, which requires the rename's deferred
  // validation to have run before the schema change.
  await client.query('SET CONSTRAINTS harness.require_project_name_claims IMMEDIATE')
  await client.query(`DO $$
    DECLARE item record; candidate text; suffix int;
    BEGIN
      FOR item IN
        SELECT p.id,p.organization_id,p.name||'·'||n.name AS proposed
        FROM harness.projects p JOIN harness.compute_nodes n ON n.id=coalesce(
          (SELECT i.assigned_node_id FROM harness.instances i WHERE i.organization_id=p.organization_id AND i.project_id=p.id),
          (SELECT m.node_id FROM harness.project_mounts m WHERE m.organization_id=p.organization_id
            AND m.project_id=p.id AND m.status='active' ORDER BY m.node_id LIMIT 1))
        WHERE p.kind='steward' AND p.name NOT LIKE '%·%'
          AND NOT EXISTS (SELECT FROM harness.project_name_policies policy WHERE policy.organization_id=p.organization_id)
      LOOP
        candidate := item.proposed;
        suffix := 0;
        WHILE EXISTS (SELECT FROM harness.projects WHERE organization_id=item.organization_id AND name=candidate::citext) LOOP
          suffix := suffix + 1;
          candidate := item.proposed||'-steward'||CASE WHEN suffix=1 THEN '' ELSE '-'||suffix END;
        END LOOP;
        IF suffix>0 THEN
          UPDATE harness.projects SET name=candidate WHERE id=item.id;
        END IF;
      END LOOP;
    END $$`)
  await client.query('SET CONSTRAINTS harness.require_project_name_claims DEFERRED')
}

/** Unassigned records from deleted users stay read-only. Active users and projects still require an assignment. */
function retainDeletedOwner(sql: string, table: string, column: string, owner: string): string {
  const missing = `FROM harness.${table} WHERE ${column} IS NULL`
  const required = `ALTER TABLE harness.${table} ALTER COLUMN ${column} SET NOT NULL;`
  return sql.replace(missing, `${missing} AND NOT EXISTS (
      SELECT FROM harness.users u WHERE u.id=${table}.${owner} AND u.organization_id=${table}.organization_id
        AND u.deleted_at IS NOT NULL)`)
    .replace(required, () => `DO $$ BEGIN
      IF EXISTS (SELECT ${missing}) THEN
        ALTER TABLE harness.${table} ADD CONSTRAINT ${table}_assigned CHECK (${column} IS NOT NULL) NOT VALID;
      ELSE
        ${required}
      END IF;
    END $$;`)
}

/** Keep positive source evidence through v025's fallback pass for older, unclassified rows. */
function keepAuthoredSearchRows(sql: string): string {
  const envelopes = sql.slice(sql.indexOf('  ltrim(content)'), sql.indexOf('\n);', sql.indexOf('  ltrim(content)')))
  return sql.replace('DROP FUNCTION harness.migration025_event_kind(json);', () => `
    CREATE TEMP TABLE hgw_authored_search ON COMMIT DROP AS
      SELECT s.organization_id,s.root_session_id,q.session_id,q.event_seq,q.content
      FROM harness.conversation_search q JOIN harness.conversation_sessions s ON s.id=q.session_id
      JOIN harness.conversation_events e ON e.session_id=q.session_id AND e.seq=q.event_seq
      WHERE q.role='user' AND e.event_type='user/message' AND (${envelopes})
        AND harness.migration025_event_kind(e.event)='user';
    CREATE UNIQUE INDEX ON hgw_authored_search(session_id,event_seq);
    CREATE INDEX ON hgw_authored_search(organization_id,root_session_id);
    DROP FUNCTION harness.migration025_event_kind(json);`)
    .replace('DELETE FROM harness.conversation_search\nWHERE role', `DELETE FROM harness.conversation_search q
      WHERE NOT EXISTS(SELECT FROM hgw_authored_search h WHERE h.session_id=q.session_id AND h.event_seq=q.event_seq) AND role`)
    .replace('DELETE FROM harness.conversation_archive_search\nWHERE role', `DELETE FROM harness.conversation_archive_search q
      WHERE NOT EXISTS(SELECT FROM hgw_authored_search h WHERE h.organization_id=q.organization_id
        AND h.root_session_id=q.root_session_id AND h.session_id=q.session_id AND h.event_seq=q.event_seq
        AND h.content=q.content) AND role`)
    .replace('UPDATE harness.conversation_archive_records SET title = NULL\nWHERE', `UPDATE harness.conversation_archive_records a SET title = NULL
      WHERE NOT EXISTS(SELECT FROM hgw_authored_search h WHERE h.organization_id=a.organization_id
        AND h.root_session_id=a.root_session_id AND h.content=a.title) AND (`)
    .replace("OR ltrim(title) LIKE '[model changed:%';", "OR ltrim(title) LIKE '[model changed:%');")
}

/**
 * Apply one checked migration while preserving records that predate its write requirements.
 * @param client - the connection holding the migration transaction.
 * @param migration - the unmodified release SQL with its version and digest.
 */
export async function applyReleasedSql(
  client: PoolClient,
  migration: { version: number; checksum: string; sql: string },
): Promise<void> {
  if (migration.version === 124 && migration.checksum === '3c417241d824a76a143e765275317c6dd345f4ebcb159f7d017c736b951aba14') {
    await reserveStewardNames(client)
  }
  if (migration.version === 16 && migration.checksum === '8a6b41e271c8f59f7916d88b835d46ea0b2c92917512f2ed2b6e303be5e60d64') {
    // Older tool truncation could leave an unpaired UTF-16 surrogate. The
    // json column preserves its bytes but field extraction rejects them.
    // Extend only the released backfill's conservative NUL handling.
    await client.query(`CREATE FUNCTION pg_temp.legacy_event_unreadable(payload json) RETURNS boolean
      LANGUAGE plpgsql IMMUTABLE AS $$
      BEGIN
        PERFORM payload->'data';
        RETURN false;
      EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
        RETURN true;
      END $$`)
    const nul = "position(chr(92) || 'u0000' IN e.event::text) > 0"
    await client.query(migration.sql.replaceAll(nul,
      `(${nul} OR (e.event::text ~ (chr(92) || chr(92) || 'u[dD][89a-fA-F]') AND pg_temp.legacy_event_unreadable(e.event)))`))
    await client.query('DROP FUNCTION pg_temp.legacy_event_unreadable(json)')
    return
  }
  if (migration.version === 25 && migration.checksum === 'a58ecfd02c8c9eef81567e7ed3bc5921028205f1e5db0942fbb12998f8ce47ea') {
    await client.query(keepAuthoredSearchRows(migration.sql))
    return
  }
  if (migration.version === 84 && migration.checksum === '7f24b2e5829ae7689a9ea08b916ac661a8cee771dfc9d7c0ea7b4359a6607a79') {
    await client.query(retainDeletedOwner(migration.sql, 'plugin_states', 'runtime_id', 'user_id'))
    return
  }
  if (migration.version === 86 && migration.checksum === '89959d96eb660d38bea8a69337fd8eace1396aafb522e4e8c4995838c89b32a7') {
    const catalog = retainDeletedOwner(migration.sql, 'document_catalog', 'node_id', 'scope_user_id')
    await client.query(retainDeletedOwner(catalog, 'document_projection_checkpoints', 'node_id', 'scope_user_id'))
    return
  }
  if ((migration.version === 97 && migration.checksum === '17a37846a48f4192333e5a61cf9d050108314e049b3e0d5f5ef8e813d1cc7070')
    || (migration.version === 155 && migration.checksum === 'd1792dcea83f16d4e243417a5882c6430cbbdd165720a9e91d5a15c492dbf96c')) {
    // v087 deliberately leaves old work unassigned. Only the archive-id
    // backfill and quarantine may rewrite those rows under the exclusive lock.
    await client.query('LOCK TABLE harness.conversation_archive_file_cleanup IN ACCESS EXCLUSIVE MODE')
    const unresolved = await client.query('SELECT FROM harness.conversation_archive_file_cleanup WHERE node_id IS NULL LIMIT 1')
    if (unresolved.rowCount === 1) {
      await client.query('ALTER TABLE harness.conversation_archive_file_cleanup DROP CONSTRAINT archive_cleanup_computer')
      await client.query(migration.sql)
      await client.query(`ALTER TABLE harness.conversation_archive_file_cleanup
        ADD CONSTRAINT archive_cleanup_computer CHECK(node_id IS NOT NULL) NOT VALID`)
      return
    }
  }
  await client.query(migration.sql)
}
