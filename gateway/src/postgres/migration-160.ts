/** SQL identities shared by the maintenance applier and sealed governance inventories. */
export const RESOURCE_160 = {
  version: 160, name: '160_resource_diagnostics.sql',
  checksum: '5ce1d19ff700382133d17ccfe190b19a77be5db2a17a65e8d8c1a04144e1f8ac',
} as const

/** The verification preview executed the exact SQL now distributed at 161. */
export const VERIFICATION_160 = {
  version: 160, name: '160_verification_hosts.sql',
  checksum: 'a1faedd67c4d3bdb5667cb81bb3e0ed6702cce5e25820dfebb3a008874acd4dd',
} as const

/** Verify both canonical entries before using the verification-only exception.
 * @param migrations - complete ordered migration files or installed ledger.
 * @returns whether the canonical 160 and 161 have their reviewed names and SQL checksums.
 */
export function hasVerificationLineage(migrations: readonly { version: number; name: string; checksum: string }[]): boolean {
  const resource = migrations[159], verification = migrations[160]
  return resource?.version === RESOURCE_160.version && resource.name === RESOURCE_160.name && resource.checksum === RESOURCE_160.checksum
    && verification?.version === 161 && verification.name === '161_verification_hosts.sql' && verification.checksum === VERIFICATION_160.checksum
}

/** Check that the already-applied migration still enforces admission before skipping its SQL.
 * @param client - deployment transaction holding the maintenance locks.
 * @param source - recognized historical ledger.
 * @param appliedSql - reviewed SQL whose checksum matched the historical ledger.
 * @throws If the installed admission objects differ from the recognized migration.
 */
export async function verify160Objects(client: import('./database.ts').Queryable, source: 'resource' | 'verification', appliedSql: string): Promise<void> {
  // The supported PostgreSQL 17 deparser qualifies application objects under pg_catalog.
  // Trigger names alone do not identify their timing, events, column filters or WHEN conditions.
  const required = source === 'resource' ? [
    "CREATE TRIGGER mark_resource_uncertain BEFORE UPDATE OF state ON harness.node_resource_requests FOR EACH ROW WHEN (((old.state = 'active'::text) AND (new.state = 'uncertain'::text))) EXECUTE FUNCTION harness.mark_resource_uncertain()",
  ] : [
    'CREATE TRIGGER disallow_verification_node BEFORE INSERT OR UPDATE OF name ON harness.compute_nodes FOR EACH ROW EXECUTE FUNCTION harness.separate_verification_host()',
    'CREATE TRIGGER disallow_verification_ssh BEFORE INSERT OR UPDATE OF host ON harness.ssh_targets FOR EACH ROW EXECUTE FUNCTION harness.separate_verification_host()',
    'CREATE TRIGGER reserve_verification_machine BEFORE INSERT OR UPDATE OF host ON harness.verification_hosts FOR EACH ROW EXECUTE FUNCTION harness.separate_verification_host()',
    'CREATE TRIGGER verification_machine_changes AFTER DELETE OR UPDATE ON harness.verification_hosts FOR EACH ROW EXECUTE FUNCTION harness.notify_verification_changed()',
    'CREATE TRIGGER verification_grant_changes AFTER DELETE OR UPDATE ON harness.verification_host_grants FOR EACH ROW EXECUTE FUNCTION harness.notify_verification_changed()',
  ]
  await client.query(source === 'resource'
    ? 'LOCK TABLE harness.node_resource_state, harness.node_resource_requests IN SHARE MODE'
    : 'LOCK TABLE harness.verification_hosts, harness.verification_host_grants, harness.ssh_targets, harness.compute_nodes IN SHARE MODE')
  const previous = await client.query<{ path: string }>("SELECT current_setting('search_path') AS path")
  await client.query('SET LOCAL search_path = pg_catalog')
  if (source === 'verification') {
    const disabled = await client.query(`SELECT 1 FROM pg_attribute a
      JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid='harness.verification_hosts'::regclass AND a.attname='enabled'
        AND a.atttypid='boolean'::regtype AND a.attnotnull AND a.attgenerated=''
        AND pg_get_expr(d.adbin,d.adrelid)='false'`)
    if (disabled.rowCount !== 1) throw new Error('PostgreSQL schema 160 requires verification_hosts.enabled boolean NOT NULL DEFAULT false')
  }
  const rows = await client.query<{ definition: string }>(`SELECT pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE c.relnamespace='harness'::regnamespace AND t.tgenabled='O' AND NOT t.tgisinternal`)
  const present = new Set(rows.rows.map(row => row.definition))
  if (!required.every(key => present.has(key))) throw new Error('PostgreSQL schema 160 lacks required admission triggers')

  // Both pinned files delimit each routine body with exactly one pair of dollar quotes, in this order.
  const routines = source === 'resource'
    ? ['mark_resource_uncertain/0', 'resource_credit_reason/2', 'request_node_resource/20', 'request_node_resource/19', 'read_node_resource_admissions/9']
    : ['verification_address/1', 'separate_verification_host/0', 'notify_verification_changed/0']
  const bodies = appliedSql.split('$$').filter((_, i) => i % 2 === 1)
  const installed = await client.query<{ identity: string; body: string }>(`SELECT proname || '/' || pronargs AS identity, prosrc AS body
    FROM pg_proc WHERE pronamespace='harness'::regnamespace AND NOT prosecdef AND proname || '/' || pronargs = ANY($1::text[])
      AND proconfig IS NOT DISTINCT FROM CASE WHEN $2 THEN ARRAY['search_path=pg_catalog'] ELSE NULL END
      AND ((proname='verification_address' AND proisstrict AND provolatile='i')
        OR (proname<>'verification_address' AND NOT proisstrict AND provolatile='v'))`, [routines, source === 'resource'])
  if (bodies.length !== routines.length || installed.rows.length !== routines.length ||
    routines.some((key, i) => !installed.rows.some(row => row.identity === key && row.body === bodies[i]))) {
    throw new Error('PostgreSQL schema 160 admission function mismatch')
  }

  const index = source === 'resource' ? 'harness.node_resource_nested' : 'harness.verification_host_address'
  const definition = source === 'resource'
    ? "CREATE INDEX node_resource_nested ON harness.node_resource_requests USING btree (organization_id, node_id, runtime_kind, runtime_public_id, generation, kind, session_id) INCLUDE (state) WHERE ((state <> 'queued'::text) AND (session_id IS NOT NULL))"
    : 'CREATE UNIQUE INDEX verification_host_address ON harness.verification_hosts USING btree (organization_id, harness.verification_address(host))'
  const valid = await client.query(`SELECT 1 FROM pg_index WHERE indexrelid=to_regclass($1)
    AND indisvalid AND indisready AND indislive AND pg_get_indexdef(indexrelid)=$2`, [index, definition])
  if (valid.rowCount !== 1) throw new Error('PostgreSQL schema 160 admission index mismatch')
  await client.query("SELECT set_config('search_path',$1,true)", [previous.rows[0]!.path])
}
