/** Persisted rebuilding metadata accepts only its reviewed management fields, including nested historical review receipts. */
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { expect,it } from 'vitest'
import { GOVERNANCE_REBUILD_SCHEMA_VERSION,governanceRebuildInventory,governanceRebuildSafeColumns,type GovernanceRebuildTable } from '../src/peer-governance-rebuild-manifest.ts'
import { governanceRebuildRecordDigest,parseGovernanceRebuildRecord } from '../src/peer-governance-rebuild-validation.ts'
import { governanceRebuildDefaults } from '../src/governance-rebuild-import.ts'

const org=randomUUID()
function row(table:GovernanceRebuildTable,values:Record<string,unknown>={}){
  return Object.fromEntries(governanceRebuildSafeColumns(table).map(name=>[name,name==='organization_id'?org:values[name]??null]))
}

it('reviews the latest bundled PostgreSQL migration before exporting a recovery point', async () => {
  const files = await readdir(new URL('../deploy/postgres/migrations/', import.meta.url))
  const latest = files.filter(name => /^\d{3}_[a-z0-9_-]+\.sql$/u.test(name)).sort().at(-1)
  expect(GOVERNANCE_REBUILD_SCHEMA_VERSION).toBe(Number(latest?.slice(0, 3)))
  const history = createHash('sha256')
  for (let version = 135; version <= GOVERNANCE_REBUILD_SCHEMA_VERSION; version++) {
    const matches = files.filter(name => name.startsWith(`${version}_`))
    expect(matches).toHaveLength(1)
    const name = matches[0]!
    const sql = await readFile(new URL('../deploy/postgres/migrations/' + name, import.meta.url))
    const checksum = createHash('sha256').update(sql).digest('hex')
    const inventory = governanceRebuildInventory(version, checksum)
    expect(inventory, name).toBeDefined()
    expect(inventory, name).toBe(governanceRebuildInventory(version))
    if (version >= 160) expect(governanceRebuildInventory(version, '0'.repeat(64)), name).toBeUndefined()
    if (version <= 176) history.update(`${version}\t${inventory!.digest}\n`)
  }
  expect(history.digest('hex')).toBe('a6258c61a429dcf34e7f2cac711b785eab42328c770d9f55ef3ce60aeaac181e')
  expect(governanceRebuildInventory(171, '25ef4a26f77ca67b26fe99f6154c22390d293594fc0e7da78e84cf19881c6473')).toBeUndefined()
})

it('resets the assignment-local plugin start guard without changing the 176 recovery inventory', () => {
  const previous = governanceRebuildInventory(176)!
  const current = governanceRebuildInventory(177)!
  const guard = { name: 'plugin_start_guard', disposition: 'reset-and-review' }
  expect(previous.tables.instances).not.toContainEqual(expect.objectContaining({ name: guard.name }))
  expect(current.tables.instances).toContainEqual(guard)
  expect(governanceRebuildSafeColumns('instances', 177)).toEqual(governanceRebuildSafeColumns('instances', 176))
  const instance = row('instances')
  for (const version of [176, 177]) {
    expect(parseGovernanceRebuildRecord({ table: 'instances', row: instance }, org, version).row).toEqual(instance)
    const forged = { ...instance, plugin_start_guard: { phase: 'pending' } }
    expect(() => parseGovernanceRebuildRecord({ table: 'instances', row: forged }, org, version)).toThrow('governance-rebuild-invalid')
  }
})

it('keeps canonical verification at 161 and restores coding view preferences only from 162', () => {
  const coding = '4cc363f4e77fc5d846ffdbc8fa98e20f6090455f1064a26208d8aeadeccd2891'
  const verification = 'a1faedd67c4d3bdb5667cb81bb3e0ed6702cce5e25820dfebb3a008874acd4dd'
  expect(governanceRebuildInventory(161, verification)?.digest).toBe('c73b3624785439676daf454d0083eb3a2fa7c9cabb19592307d2adfd1ee914f0')
  expect(governanceRebuildInventory(161, coding)).toBeUndefined()
  expect(governanceRebuildInventory(162, verification)).toBeUndefined()
  expect(governanceRebuildInventory(162, coding)).toBe(governanceRebuildInventory(162))
  for (const column of ['coding_view_enabled', 'coding_view_migrated_at']) {
    expect(governanceRebuildSafeColumns('user_preferences', 160)).not.toContain(column)
    expect(governanceRebuildSafeColumns('user_preferences', 161)).not.toContain(column)
    expect(governanceRebuildSafeColumns('user_preferences', 162)).toContain(column)
  }
})

it('distinguishes the two 160 inventories by the SQL checksum and rejects an unknown fork', () => {
  const verifier = governanceRebuildInventory(160, 'a1faedd67c4d3bdb5667cb81bb3e0ed6702cce5e25820dfebb3a008874acd4dd')
  expect(verifier?.digest).toBe('c726eea3a97c280d5ebc8b673b9cc04e3ba4732018f89537a22a43e5ef7d6b44')
  expect(governanceRebuildInventory(160)?.digest).toBe('ed9892b92b9a3c8962213867a07b1666bdd27963091a74d07e46c0033b2eb65a')
  expect(governanceRebuildInventory(160, '0'.repeat(64))).toBeUndefined()
  expect(verifier?.tables.verification_hosts?.every(column => column.disposition === 'node-owned')).toBe(true)
  expect(verifier?.tables.node_resource_state).not.toContainEqual(expect.objectContaining({ name: 'rejections' }))
})

it('leaves old inventories untouched and keeps all dedicated verification access local to the node', () => {
  for (const table of ['verification_host_grants', 'verification_hosts'] as const) {
    expect(governanceRebuildInventory(159)?.tables[table]).toBeUndefined()
    expect(governanceRebuildInventory(160)?.tables[table]).toBeUndefined()
    expect(governanceRebuildInventory(161)?.tables[table]?.length).toBeGreaterThan(0)
    expect(governanceRebuildSafeColumns(table)).toEqual([])
  }
})

it('preserves the combined grant in schema 169 and restores each workspace choice separately in 170', () => {
  const checksum = '9f297bace55d397c75410b44e6180b1f4a5ede44cdfded1783d807e883b6e499'
  expect(governanceRebuildInventory(169, checksum)).toBeUndefined()
  expect(governanceRebuildInventory(170, checksum)).toBe(governanceRebuildInventory(170))
  for (const table of ['user_preferences', 'thread_message_runtime_preferences', 'thread_message_project_limits'] as const) {
    const name = table === 'user_preferences' ? 'thread_messages_cross_workspace' : 'cross_workspace'
    expect(governanceRebuildSafeColumns(table, 170)).toEqual([...governanceRebuildSafeColumns(table, 169), name].sort())
  }
})

it('keeps the coding view inventory at 162 and adds only thread message permissions at 163', () => {
  const coding = '4cc363f4e77fc5d846ffdbc8fa98e20f6090455f1064a26208d8aeadeccd2891'
  const messages = 'ee0deebabf155d9ac7c6ae5d7b63376b30c597244729e0d7b022de6e1b20c50b'
  expect(governanceRebuildInventory(162, coding)?.digest).toBe('79f5455523d38760044318af6068fface364fd2e45eb2f65f688d266a545a68c')
  expect(governanceRebuildInventory(162, messages)).toBeUndefined()
  expect(governanceRebuildInventory(163, coding)).toBeUndefined()
  expect(governanceRebuildInventory(163, messages)).toBe(governanceRebuildInventory(163))
  const previous = governanceRebuildSafeColumns('user_preferences', 162)
  const added = ['thread_messages_enabled', 'thread_messages_cross_project', 'thread_messages_collaborators']
  expect(governanceRebuildSafeColumns('user_preferences', 163)).toEqual([...previous, ...added].sort())
  for (const column of added) {
    expect(previous).not.toContain(column)
    expect(governanceRebuildSafeColumns('user_preferences', 161)).not.toContain(column)
  }
})

it('preserves pre-diagnostics inventories and excludes transient resource evidence from governance recovery', () => {
  expect(governanceRebuildInventory(159)?.digest).toBe('5ed230f4baa2e380ea6918073412c75dc015db34c5cd08b69f1f391955cf0f21')
  for (const [table, name] of [['node_resource_requests', 'uncertain_since'], ['node_resource_state', 'rejections']] as const) {
    expect(governanceRebuildInventory(159)?.tables[table]).not.toContainEqual(expect.objectContaining({ name }))
    expect(governanceRebuildInventory(160)?.tables[table]).toContainEqual({ name, disposition: 'ephemeral' })
    expect(governanceRebuildSafeColumns(table)).not.toContain(name)
  }
})

it('preserves the archive cleanup inventory of old recovery points and keeps new file evidence node-owned', () => {
  expect(governanceRebuildInventory(152)?.digest).toBe('42bd411b8e94e854b6f6edbd13dbc328190fc3e886114d347b2bf5a7642f0ca7')
  expect(governanceRebuildInventory(150)).toEqual(governanceRebuildInventory(152))
  expect(governanceRebuildInventory(151)).toEqual(governanceRebuildInventory(152))
  expect(governanceRebuildInventory(153)).toEqual(governanceRebuildInventory(155))
  expect(governanceRebuildInventory(154)).toEqual(governanceRebuildInventory(155))
  const table = 'conversation_archive_file_cleanup'
  for (const name of ['expected_bytes', 'expected_sha256']) {
    expect(governanceRebuildInventory(152)?.tables[table]).not.toContainEqual({ name, disposition: 'node-owned' })
    expect(governanceRebuildInventory(155)?.tables[table]).toContainEqual({ name, disposition: 'node-owned' })
  }
  expect(governanceRebuildSafeColumns(table, 155)).toEqual([])
})

it('retains the shipped schema-135 inventory and excludes transient recovery approvals from new packages',()=>{
  expect(governanceRebuildInventory(135)?.digest).toBe('e9676310059367d8348d7696617006344b6d330c57bc45b4220be1d23683fa7b')
  expect(governanceRebuildInventory(135)?.dispositions).toHaveLength(154)
  expect(governanceRebuildInventory(136)?.dispositions).toHaveLength(156)
  expect(governanceRebuildInventory(137)).toEqual(governanceRebuildInventory(136))
  expect(governanceRebuildInventory(138)).toEqual(governanceRebuildInventory(137))
  expect(governanceRebuildInventory(140)).toEqual(governanceRebuildInventory(139))
  expect(governanceRebuildInventory(141)).toEqual(governanceRebuildInventory(140))
  expect(governanceRebuildInventory(142)).toEqual(governanceRebuildInventory(141))
  expect(governanceRebuildInventory(143)?.digest).toBe('9f441b2c745143ea68d2a7bc9f6457d50570a1e6ab4f36bcf75b77905ada0f93')
  expect(governanceRebuildInventory(144)).toEqual(governanceRebuildInventory(145))
  expect(governanceRebuildInventory(145)).toEqual(governanceRebuildInventory(146))
  expect(governanceRebuildInventory(146)).toEqual(governanceRebuildInventory(147))
  expect(governanceRebuildInventory(148)?.digest).toBe('f60c1eff534df5d72f06e224cba4c2d121a083ef81efa3a63b9e50f5dfe46d02')
  expect(governanceRebuildInventory(149)).toEqual(governanceRebuildInventory(148))
  expect(governanceRebuildInventory(149)?.tables.project_decisions).toBeUndefined()
  expect(governanceRebuildSafeColumns('project_decisions')).toEqual([])
  expect(governanceRebuildSafeColumns('project_decision_versions')).toEqual([])
  expect(governanceRebuildInventory(150)?.tables.project_decision_versions).toContainEqual({name:'participant',disposition:'node-owned'})
  expect(governanceRebuildInventory(148)?.tables.conversation_draft_reservations).toContainEqual({name:'model_selection',disposition:'node-owned'})
  expect(governanceRebuildInventory(147)?.tables.conversation_draft_reservations).not.toContainEqual({name:'model_selection',disposition:'node-owned'})
  for(const version of [134,GOVERNANCE_REBUILD_SCHEMA_VERSION+1])expect(governanceRebuildInventory(version)).toBeUndefined()
  for(const name of ['provider_msg_id','delivered_at','opened_at']){
    expect(governanceRebuildInventory(143)?.tables.push_deliveries).not.toContainEqual({name,disposition:'ephemeral'})
    expect(governanceRebuildInventory(145)?.tables.push_deliveries).toContainEqual({name,disposition:'ephemeral'})
  }
  expect(governanceRebuildSafeColumns('peer_backup_policies',142)).not.toContain('capture_stopped_at')
  expect(governanceRebuildSafeColumns('peer_backup_policies',143)).toEqual(expect.arrayContaining([
    'capture_stopped_at','retirement_point_id','retired_at',
  ]))
  for (const field of ['retirement_pending','receiver_capacity','receiver_capacity_valid_until'])
    expect(governanceRebuildSafeColumns('peer_backup_policies',143)).not.toContain(field)
  for(const table of ['peer_backup_recovery_access','peer_recovery_node_protocols'] as const){
    expect(governanceRebuildSafeColumns(table)).toEqual([])
    expect(()=>parseGovernanceRebuildRecord({table,row:{}},org)).toThrow('governance-rebuild-invalid')
  }
})

it.each(['project_recovery_operations','personal_recovery_operations'] as const)('imports %s from its exact historical fields without changing the source point',table=>{
  const receiver=randomUUID()
  const old=Object.fromEntries(governanceRebuildSafeColumns(table,135).map(name=>[name,name==='organization_id'?org:null]))
  Object.assign(old,{target_node_id:receiver,suspended_environment_keys:[]})
  if(table==='project_recovery_operations')Object.assign(old,{recovery_mode:'disaster',phase:'prepared'})
  const record=parseGovernanceRebuildRecord({table,row:old},org,135)
  expect(governanceRebuildDefaults(record,new Map(),135)).toEqual({repository_node_id:receiver,...(table==='project_recovery_operations'?{phase:'preparing'}:{})})
  expect(record.row).not.toHaveProperty('repository_node_id')
  expect(()=>parseGovernanceRebuildRecord({table,row:old},org)).toThrow('governance-rebuild-invalid')
  expect(()=>parseGovernanceRebuildRecord({table,row:{...old,repository_node_id:receiver}},org,135)).toThrow('governance-rebuild-invalid')
  const current=parseGovernanceRebuildRecord({table,row:{...old,repository_node_id:receiver}},org)
  expect(governanceRebuildDefaults(current,new Map())).toEqual({})
})

it('keeps original grant decisions as reference rows but rejects extra authority, paths and malformed grant values',()=>{
  const table='computer_use_permissions',grant=row(table,{node_id:randomUUID(),user_id:randomUUID(),enabled:true,revision:'4',updated_at:'2026-11-16T00:00:00.000Z'})
  expect(parseGovernanceRebuildRecord({table,row:grant},org).row.enabled).toBe(true)
  const archive=row('governance_rebuild_reconfiguration',{operation_id:randomUUID(),table_name:table,record_digest:governanceRebuildRecordDigest(grant),safe_record:grant})
  expect(parseGovernanceRebuildRecord({table:'governance_rebuild_reconfiguration',row:archive},org).row.safe_record).toEqual(grant)
  for(const changed of [{...grant,enabled:'true'},{...grant,home_path:'/private/account/data'},{...grant,node_id:'private-business-text'},
    {...grant,organization_id:randomUUID()}])expect(()=>parseGovernanceRebuildRecord({table,row:changed},org)).toThrow('governance-rebuild-invalid')
  expect(()=>parseGovernanceRebuildRecord({table:'governance_rebuild_reconfiguration',row:{...archive,record_digest:'0'.repeat(64)}},org)).toThrow('governance-rebuild-invalid')
  expect(()=>parseGovernanceRebuildRecord({table:'governance_rebuild_reconfiguration',row:{...archive,table_name:'governance_rebuild_reconfiguration'}},org)).toThrow('governance-rebuild-invalid')
})

it('preserves sealed execution review metadata without admitting private plugin configuration or unsealed connection names',()=>{
  const sum='1'.repeat(64),item={id:sum,itemDigest:sum,kind:'plugin',status:'eligible',name:'custom-plugin:abcdef123456',artifactSha256:sum,configurationSha256:sum,dependencyClosure:true}
  const table='governance_rebuild_execution_reviews',review=row(table,{items:[item],blockers:[],suspended_environment_keys:['PGPASSWORD']})
  expect(parseGovernanceRebuildRecord({table,row:review},org).row.items).toEqual([item])
  for(const changed of [{...item,name:'file:/private/space/plugin.ts'},{...item,config:{password:'private-value'}},{...item,dependencyClosure:false}])
    expect(()=>parseGovernanceRebuildRecord({table,row:{...review,items:[changed]}},org)).toThrow('governance-rebuild-invalid')
  expect(()=>parseGovernanceRebuildRecord({table,row:{...review,blockers:['/private/workspace'] }},org)).toThrow('governance-rebuild-invalid')
})
