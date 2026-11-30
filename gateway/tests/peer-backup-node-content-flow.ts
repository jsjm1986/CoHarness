/** Verify a populated, physically attested project database under the existing node-volume integration fixture. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { verifyAtomicProjectDecision } from './project-decision-atomic-pg.ts'
import type { Queryable } from '../src/postgres/database.ts'
import type { NodeContentBinding, NodeContentStore } from '../src/node-content-store.ts'
import { PeerProjectExporter, validatePeerProject } from '../src/peer-backup-project-export.ts'

/** Assert a scope-specific point retains the assembled project's Session and workspace records. */
export async function verifyProjectRecoveryPoint(
  control: Queryable,
  store: NodeContentStore,
  space: NodeContentBinding,
  root: string,
  decisions: Awaited<ReturnType<typeof verifyAtomicProjectDecision>>,
) {
  const dir = await mkdtemp(join(root, 'peer-project-point-'))
  const binding = {
    policyId: randomUUID(),
    organizationId: space.organizationId,
    scopeId: space.projectId,
    revision: 1,
    sourceNodeId: space.nodeId,
    targetNodeId: randomUUID(),
  }
  const limits = { maxBytes: 8 << 20, maxRows: 10000 }
  const exporter = new PeerProjectExporter({ control, store, ...limits })
  try {
    const capture = await exporter.capture(binding, dir, new AbortController().signal)
    expect(capture.gaps).toEqual(['workspace-and-plugin-files:no-consistent-snapshot'])
    await validatePeerProject(binding, capture, dir, new AbortController().signal, limits)
    const inventory = JSON.parse(await readFile(join(dir, 'project', 'inventory.json'), 'utf8')) as {
      version:number;tables: Array<{ name: string; rows: number }>
    }
    for (const table of ['spaces', 'workspace_catalog', 'conversation_sessions', 'conversation_events']) {
      expect(inventory.tables.find((row) => row.name === table)?.rows).toBeGreaterThan(0)
    }
    expect(inventory.tables.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        'execution_sessions',
        'project_journal',
        'project_journal_materials',
        'project_journal_requests',
        'project_journal_state',
      ]),
    )
    const lines=async(name:string)=>(await readFile(join(dir,'project',name+'.jsonl'),'utf8')).trimEnd().split('\n').map(line=>JSON.parse(line))
    expect(inventory.version).toBe(2)
    expect(await lines('project_decisions')).toEqual(expect.arrayContaining([
      expect.objectContaining({decision_id:decisions.decisionId,session_id:decisions.sessionId,state:'adopted',version:6,adopted_event_seq:3}),
      expect.objectContaining({decision_id:decisions.pendingId,state:'received',version:2,adopted_event_seq:null})]))
    expect(await lines('project_decision_versions')).toEqual(expect.arrayContaining([
      expect.objectContaining({submission_id:decisions.pendingReceipt.submissionId,input_id:decisions.pendingReply.id,participant:decisions.pendingReply.source.participant}),
      expect.objectContaining({decision_id:decisions.decisionId,input_id:decisions.adoptedReply.id,participant:decisions.adoptedReply.source.participant})]))
    expect((await lines('conversation_events')).find(row=>row.session_id===decisions.sessionId && row.seq===3).event.data).toEqual(decisions.adoptedReply)
    const inventoryFile=join(dir,'project','inventory.json')
    const original=await readFile(inventoryFile)
    try{
      await writeFile(inventoryFile,JSON.stringify({...inventory,tables:inventory.tables.filter(table=>table.name!=='project_decision_versions')}))
      await expect(validatePeerProject(binding,capture,dir,new AbortController().signal,limits)).rejects.toMatchObject({code:'peer-backup/unverified-domain'})
    }finally{await writeFile(inventoryFile,original)}
    await expect(
      validatePeerProject({ ...binding, scopeId: randomUUID() }, capture, dir, new AbortController().signal, limits),
    ).rejects.toMatchObject({ code: 'peer-backup/invalid-export' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
