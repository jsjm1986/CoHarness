/** Exercise the owner, administrator and stale publisher against separate governance and project databases. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Pool } from 'pg'
import { expect } from 'vitest'
import type { ConversationArchiveId } from '../src/archive-identity.ts'
import { NodeArchiveRouter } from '../src/node-archive-router.ts'
import { ArchiveFileStaging } from '../src/archive-file-staging.ts'
import { ConversationArchiveService } from '../src/postgres/conversation-archive-service.ts'
import { PostgresConversationStore } from '../src/postgres/conversation-repository.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import type { NodeContentBinding, NodeContentStore } from '../src/node-content-store.ts'

export async function verifyPublishedArchive(ctx:PostgresRuntimeContext, content:Pool, store:NodeContentStore,b:NodeContentBinding,
  user:{id:string;public_id:string},sessionId:string,workspace:string):Promise<void> {
  const {rows:[project]}=await ctx.pool.query<{public_id:string}>('SELECT public_id::text FROM harness.projects WHERE organization_id=$1 AND id=$2',[b.organizationId,b.projectId])
  const operator=(await ctx.pool.query<{id:string;public_id:string}>(`INSERT INTO harness.users(organization_id,username,display_name,home_path)
    VALUES($1,$2,'Archive operator','/operator') RETURNING id,public_id::text`,[ctx.organizationId,randomUUID()])).rows[0]!
  await ctx.pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'admin')",[ctx.organizationId,operator.id])
  await ctx.pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)",[operator.id])
  await content.query("UPDATE node_content.spaces SET publication_state='published' WHERE organization_id=$1 AND runtime_id=$2",[b.organizationId,b.runtimeId])
  const archive=new NodeArchiveRouter(ctx,30,store), actor=Number(operator.public_id)
  const target={kind:'project' as const,id:Number(project!.public_id),runtimeId:b.runtimeId}
  const subject={organizationId:b.organizationId,projectInternalId:b.projectId,contentBinding:b,target,generation:1}
  const runtime=archive.forCredential(subject), title='local-only '+randomUUID(), text='original\u0000entry '+randomUUID()
  const snapshot={runtime:target,revision:1,archivedSessionIds:[sessionId],sessions:[{sessionId,header:{},title,messageCount:1}],
    search:[{sessionId,seq:10,role:'user' as const,content:text,occurredAt:1234}]}
  expect(await runtime.syncRuntimeSnapshot(snapshot,target)).toEqual([])
  const matching=await archive.adminList({query:text,limit:10},actor)
  expect(matching).toHaveLength(1)
  const id=matching[0]!.archiveId
  expect(matching[0]).toMatchObject({title,rootSessionId:sessionId,creator:{id:Number(user.public_id)},runtime:{runtimeId:b.runtimeId}})
  await expect(archive.adminList({query:text},Number(user.public_id))).rejects.toThrow()
  expect((await archive.exportDetail(id,actor))?.events).toHaveLength(1)
  expect((await archive.status(id,actor))?.archiveId).toBe(id)
  expect(await runtime.hasPendingCommands(target)).toBe(false)
  await archive.setState(id,'trash',actor,'archive-'+randomUUID())
  const [trash]=await runtime.syncRuntimeSnapshot({...snapshot,revision:2},target)
  expect(trash?.action).toBe('trash')
  expect(await runtime.acknowledgeCommand(trash!.id,2,undefined,target)).toBe(true)
  await archive.setState(id,'archived',actor)
  const [restore]=await runtime.syncRuntimeSnapshot({...snapshot,revision:3},target)
  expect(restore?.action).toBe('restore')
  expect(await runtime.acknowledgeCommand(restore!.id,3,undefined,target)).toBe(true)
  await expect(archive.forCredential({...subject,generation:0}).syncRuntimeSnapshot(snapshot,target)).rejects.toThrow()
  await expect(new ConversationArchiveService(ctx).syncSnapshot({runtime:target,rootSessionId:sessionId,syncRevision:1,title})).rejects.toMatchObject({code:'23514'})
  expect((await ctx.pool.query('SELECT FROM harness.conversation_archive_records WHERE organization_id=$1 AND runtime_id=$2',[b.organizationId,b.runtimeId])).rowCount).toBe(0)
  expect((await ctx.pool.query('SELECT FROM harness.conversation_archive_search WHERE organization_id=$1 AND runtime_id=$2',[b.organizationId,b.runtimeId])).rowCount).toBe(0)
  const retired=(await content.query<{archive_id:string}>(`INSERT INTO node_content.conversation_archive_records(organization_id,runtime_id,root_session_id,state)
    VALUES($1,$2,$3,'purged') RETURNING archive_id`,[b.organizationId,b.runtimeId,randomUUID()])).rows[0]!.archive_id
  const state=await mkdtemp(join(dirname(workspace),'hgw-archive-stage-'))
  try {
    const files=new ArchiveFileStaging(state), owner=new NodeArchiveRouter(ctx,30,store,files)
    for(const committed of [false,true]) {
      const attachment=join(workspace,`${randomUUID()}.bin`), bytes='retired project attachment'
      await writeFile(attachment,bytes)
      await content.query(`INSERT INTO node_content.conversation_archive_file_cleanup(organization_id,node_id,archive_id,local_path,expected_sha256,expected_bytes)
        VALUES($1,$2,$3,$4,$5,$6)`,[b.organizationId,b.nodeId,retired,attachment,createHash('sha256').update(bytes).digest('hex'),bytes.length])
      const interrupted=new NodeArchiveRouter(ctx,30,{read:store.read.bind(store),readVolume:store.readVolume.bind(store),
        async write(binding,operation,generation){
          await store.write(binding,async tx=>{
            const result=await operation(tx)
            if(!committed)throw new Error('interrupted file cleanup')
            return result
          },generation)
          throw new Error('interrupted file cleanup')
        }},new ArchiveFileStaging(state))
      await expect(interrupted.cleanupDue()).rejects.toThrow('interrupted file cleanup')
      await expect(stat(attachment)).rejects.toMatchObject({code:'ENOENT'})
      await writeFile(attachment,'new project attachment')
      expect(await owner.cleanupDue()).toBe(committed?0:1)
      await expect(readFile(attachment,'utf8')).resolves.toBe('new project attachment')
    }

    const discarded = randomUUID(), attachment = join(workspace, `${randomUUID()}.bin`)
    const data = 'project attachment with conflicting proofs', digest = createHash('sha256').update(data).digest('hex')
    await writeFile(attachment, data)
    const scope = { organizationId: b.organizationId, runtimeId: b.runtimeId }
    const conversations = new PostgresConversationStore(ctx.pool, store).forRuntime(scope, subject)
    await conversations.create({ ...scope, id: discarded, projectId: b.projectId, creatorUserId: user.id,
      sessionFormatVersion: 1, createdAt: 1000, visibility: 'project', cwd: workspace })
    const direct = randomUUID(), directPath = join(workspace, direct + '.bin')
    await conversations.create({ ...scope, id: direct, projectId: b.projectId, creatorUserId: user.id,
      sessionFormatVersion: 1, createdAt: 1000, visibility: 'project', cwd: workspace })
    await writeFile(directPath, data)
    try {
      await content.query(`INSERT INTO node_content.content_files(organization_id,runtime_id,project_id,owner_user_id,session_id,kind,local_path,sha256,byte_length,media_type)
        VALUES($1,$2,$3,$4,$5,'attachment',$6,$7,$8,'text/plain')`,
      [b.organizationId, b.runtimeId, b.projectId, user.id, direct, directPath, digest, Buffer.byteLength(data)])
      await conversations.removeTree(b.organizationId, direct)
      await expect(readFile(directPath, 'utf8')).resolves.toBe(data)
      expect((await ctx.pool.query('SELECT FROM harness.conversation_archive_file_cleanup WHERE local_path=$1', [directPath])).rowCount).toBe(0)
      expect(await owner.cleanupDue()).toBe(1)
      await expect(stat(directPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await owner.cleanupDue()).toBe(0)
    } finally {
      await rm(directPath, { force: true })
    }
    const discardedSnapshot = { runtime: target, revision: 4, archivedSessionIds: [discarded], sessions: [{ sessionId: discarded, header: {} }] }
    await runtime.syncRuntimeSnapshot(discardedSnapshot, target)
    const { archive_id: discardedArchive } = (await content.query<{ archive_id: ConversationArchiveId }>(`SELECT archive_id
      FROM node_content.conversation_archive_records WHERE organization_id=$1 AND runtime_id=$2 AND root_session_id=$3`,
    [b.organizationId, b.runtimeId, discarded])).rows[0]!
    try {
      await content.query(`INSERT INTO node_content.content_files(organization_id,runtime_id,project_id,owner_user_id,session_id,kind,local_path,sha256,byte_length,media_type)
        VALUES($1,$2,$3,$4,$5,'attachment',$6,$7,$8,'text/plain'),($1,$2,$3,$4,$5,'attachment',$6,$7,$9,'text/plain')`,
      [b.organizationId, b.runtimeId, b.projectId, user.id, discarded, attachment, digest, Buffer.byteLength(data), Buffer.byteLength(data) + 1])
      expect(await archive.purge(discardedArchive, actor)).toBe(true)
      const [purge] = await runtime.syncRuntimeSnapshot({ ...discardedSnapshot, revision: 5 }, target)
      expect(purge?.action).toBe('purge')
      expect(await runtime.acknowledgeCommand(purge!.id, 5, undefined, target)).toBe(true)
      expect(await owner.cleanupDue()).toBe(0)
      await expect(readFile(attachment, 'utf8')).resolves.toBe(data)
      expect((await content.query(`SELECT local_path,next_attempt_at='infinity' quarantined,attempts,last_error::jsonb evidence
        FROM node_content.conversation_archive_file_cleanup WHERE organization_id=$1 AND runtime_id=$2 AND archive_id=$3`,
      [b.organizationId, b.runtimeId, discardedArchive])).rows).toEqual([{
        local_path: attachment, quarantined: true, attempts: 0,
        evidence: { reason: 'conflicting-attachment-proofs', proofs: [
          { sha256: digest, bytes: String(Buffer.byteLength(data)) }, { sha256: digest, bytes: String(Buffer.byteLength(data) + 1) },
        ] },
      }])
    } finally {
      await content.query('DELETE FROM node_content.conversation_archive_records WHERE organization_id=$1 AND runtime_id=$2 AND archive_id=$3',
        [b.organizationId, b.runtimeId, discardedArchive])
      await rm(attachment, { force: true })
    }
  } finally { await rm(state,{recursive:true,force:true}) }
}
