/** Carry a received answer from a serving legacy Runtime through the operator's verified physical publication. */
import { createHash,generateKeyPairSync,randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { GatewayExecutionIdentity } from '../src/execution-identity.ts'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import { getProjectContentBinding,type NodeContentStore } from '../src/node-content-store.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { PostgresConversationStore } from '../src/postgres/conversation-repository.ts'
import { readRuntimeDecisions } from '../src/project-decisions.ts'
import { transaction } from '../src/postgres/database.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'

/** @param context - fixture governance. @param volume - verified target. @param runtimeId - allocated Runtime.
 * @param project - public project. @param userId - current root owner. @returns a probe to run after publication.
 */
export async function prepareMigratingDecision(context:PostgresRuntimeContext,volume:NodeContentStore,runtimeId:RuntimeId,project:number,userId:number){
  const {pool,organizationId,nodeId}=context
  const user=(await pool.query('SELECT id,username::text,display_name FROM harness.users WHERE organization_id=$1 AND public_id=$2',[organizationId,userId])).rows[0]
  const control=async(running:boolean)=>{
    const result=await pool.query<{generation:number;project_id:string}>(`UPDATE harness.instances SET
      generation=generation+CASE WHEN $2 THEN 1 ELSE 0 END,desired_state=CASE WHEN $2 THEN 'running' ELSE 'stopped' END,
      observed_state=CASE WHEN $2 THEN 'ready' ELSE 'stopped' END,runtime_token_hash=CASE WHEN $2 THEN $3::bytea END,
      runtime_token_issued_at=CASE WHEN $2 THEN now() END WHERE runtime_id=$1 RETURNING generation::int,project_id`,[runtimeId,running,Buffer.alloc(32,28)])
    return result.rows[0]!
  }
  const live=await control(true),target={kind:'project' as const,id:project,runtimeId},scope={organizationId,runtimeId}
  const credential={organizationId,target,projectInternalId:live.project_id,generation:live.generation}
  const projectStore=new PostgresConversationStore(pool,volume,nodeId),old=projectStore.forRuntime(scope,credential)
  const acl=new PostgresCollaborationService(context,undefined,volume),execution=new GatewayExecutionIdentity(pool,nodeId,volume)
  const sessionId=randomUUID(),decisionId=randomUUID(),callId=randomUUID(),messageId=randomUUID()
  const questions=[{id:'plan',question:'What next?'}],answers=[{id:'plan',selected:[],custom:'Continue here'}]
  const header={...scope,id:sessionId,creatorUserId:user.id,projectId:live.project_id,visibility:'project' as const,sessionFormatVersion:1,createdAt:1000}
  await old.create(header)
  await execution.register(credential,{sessionId},header)
  const signer=new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey,context.organizationSlug,60000)
  const account=signer.verify(signer.issue({user:{id:userId,username:user.username,displayName:user.display_name,role:'admin',status:'active',homePath:'/owner',mustChangePassword:false,autoReviewEligible:false},
    runtime:{...target,generation:live.generation},scope:{kind:'project',projectId:project,projectName:'Migration',mode:'rw'}}))
  const contentHash=createHash('sha256').update('original question').digest('hex')
  const accepted=await execution.input(credential,account,{sessionId,messageId,kind:'message',contentHash})
  const origin=await execution.enter(credential,{sessionId,messageId,inputId:accepted.inputId,contentHash,currentScopeId:null})
  await old.append(sessionId,randomUUID(),[{seq:0,time:1000,type:'tool/call',data:{callId,name:'ask_user_question',turn:1,step:1,arguments:JSON.stringify({questions})}},
    {seq:1,time:1001,type:'project-question/opened',data:{decisionId,callId,questions,scopeId:origin.scopeId}}])
  const command={kind:'answer' as const,expectedVersion:1,submissionId:randomUUID(),answers}
  await control(false)
  const received=await acl.mutateProjectDecision(userId,runtimeId,project,sessionId,decisionId,command)
  expect((await pool.query('SELECT generation::int,desired_state,observed_state,runtime_token_hash FROM harness.instances WHERE runtime_id=$1',[runtimeId])).rows[0])
    .toEqual({generation:live.generation,desired_state:'stopped',observed_state:'stopped',runtime_token_hash:null})
  await expect(old.runtimeProjectDecisions({decisionId})).rejects.toThrow('writer-required')
  const reply=(await transaction(pool,tx=>readRuntimeDecisions(tx,'harness',{...scope,projectId:live.project_id},{decisionId})))[0]!.reply!
  return async()=>{
    const retained=(await pool.query('SELECT name FROM harness.retained_project_payload($1,$2,$3) name',[organizationId,live.project_id,runtimeId])).rows.map(row=>row.name)
    expect(retained).toEqual(expect.arrayContaining(['project_decisions','project_decision_versions']))
    const moved=await getProjectContentBinding(pool,organizationId,runtimeId)
    expect(moved).toBeDefined()
    const started=await control(true)
    try{
      const writer=projectStore.forRuntime(scope,{...credential,generation:started.generation,contentBinding:moved!})
      expect(await acl.mutateProjectDecision(userId,runtimeId,project,sessionId,decisionId,command)).toEqual(received)
      expect((await writer.runtimeProjectDecisions({decisionId}))[0]).toMatchObject({state:'received',version:2,reply,historical:false})
      await expect(old.append(sessionId,randomUUID(),[{seq:2,time:1002,type:'user/message',surfaceOp:'append',data:reply}])).rejects.toThrow('writer-required')
      expect(await writer.append(sessionId,randomUUID(),[{seq:2,time:1002,type:'user/message',surfaceOp:'append',data:reply}])).toBe('inserted')
      expect((await writer.load(sessionId))?.events[2]?.data).toEqual(reply)
      expect((await writer.runtimeProjectDecisions({decisionId}))[0]).toMatchObject({state:'adopted',version:2,adoptedEventSeq:2,reply})
    }finally{await control(false)}
  }
}
