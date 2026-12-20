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
  const required = source === 'resource' ? [
    'node_resource_requests.mark_resource_uncertain.mark_resource_uncertain',
  ] : [
    'verification_hosts.reserve_verification_machine.separate_verification_host',
    'ssh_targets.disallow_verification_ssh.separate_verification_host',
    'compute_nodes.disallow_verification_node.separate_verification_host',
    'verification_hosts.verification_machine_changes.notify_verification_changed',
    'verification_host_grants.verification_grant_changes.notify_verification_changed',
  ]
  await client.query(source === 'resource'
    ? 'LOCK TABLE harness.node_resource_state, harness.node_resource_requests IN SHARE MODE'
    : 'LOCK TABLE harness.verification_hosts, harness.verification_host_grants, harness.ssh_targets, harness.compute_nodes IN SHARE MODE')
  const rows = await client.query<{ identity: string }>(`SELECT c.relname || '.' || t.tgname || '.' || p.proname AS identity
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE c.relnamespace='harness'::regnamespace AND p.pronamespace=c.relnamespace
      AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal`)
  const present = new Set(rows.rows.map(row => row.identity))
  if (!required.every(key => present.has(key))) throw new Error('PostgreSQL schema 160 lacks required admission triggers')

  // Both pinned files delimit each routine body with exactly one pair of dollar quotes, in this order.
  const routines = source === 'resource'
    ? ['mark_resource_uncertain/0', 'resource_credit_reason/2', 'request_node_resource/20', 'request_node_resource/19', 'read_node_resource_admissions/9']
    : ['verification_address/1', 'separate_verification_host/0', 'notify_verification_changed/0']
  const bodies = appliedSql.split('$$').filter((_, i) => i % 2 === 1)
  const installed = await client.query<{ identity: string; body: string }>(`SELECT proname || '/' || pronargs AS identity, prosrc AS body
    FROM pg_proc WHERE pronamespace='harness'::regnamespace AND NOT prosecdef AND proname || '/' || pronargs = ANY($1::text[])`, [routines])
  if (bodies.length !== routines.length || installed.rows.length !== routines.length ||
    routines.some((key, i) => !installed.rows.some(row => row.identity === key && row.body === bodies[i]))) {
    throw new Error('PostgreSQL schema 160 admission function mismatch')
  }

  const index = source === 'resource' ? 'harness.node_resource_nested' : 'harness.verification_host_address'
  const relation = source === 'resource' ? 'harness.node_resource_requests' : 'harness.verification_hosts'
  const valid = await client.query(`SELECT 1 FROM pg_index WHERE indexrelid=to_regclass($1)
    AND indrelid=to_regclass($2) AND indisvalid AND indisready AND indisunique=$3`, [index, relation, source === 'verification'])
  if (valid.rowCount !== 1) throw new Error('PostgreSQL schema 160 admission index mismatch')
}
