/** Exercise the same PostgreSQL commit, permission and retried-receipt protocol in both storage layouts. */
import { createHash, generateKeyPairSync, randomInt, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { escapeIdentifier, escapeLiteral, type Pool } from 'pg'
import { expect, vi } from 'vitest'
import { GatewayExecutionIdentity } from '../src/execution-identity.ts'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import type { NodeContentBinding, NodeContentStore } from '../src/node-content-store.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { PostgresConversationStore, type ConversationEvent } from '../src/postgres/conversation-repository.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import type { ProjectDecisionMutation, ProjectDecisionReceipt } from '../src/project-decisions.ts'

import { verifyDecisionTurns } from './project-decision-turn-flow.ts'

type Person = { id:string; public_id:string }
/** @param context - governance plane. @param content - observer on the owning database. @param schema - project layout.
 * @param store - verified node volume. @param binding - staged or published project. @param owner - originating actor.
 * @param member - different eligible answerer. @param watch - verify an active Runtime watch around the first committed answer. @returns the Session and historical receipt identities.
 */
export async function verifyAtomicProjectDecision(context:PostgresRuntimeContext,content:Pool,schema:'harness'|'node_content',
  store:NodeContentStore,binding:NodeContentBinding,owner:Person,member:Person,
  watch?: (apply:()=>Promise<ProjectDecisionReceipt>, refused:()=>Promise<ProjectDecisionReceipt>)=>Promise<ProjectDecisionReceipt>) {
  const {organizationId,nodeId,pool:control}=context,{runtimeId,projectId}=binding
  const publicProject=Number((await control.query('SELECT public_id FROM harness.projects WHERE id=$1',[projectId])).rows[0].public_id)
  const target={kind:'project' as const,id:publicProject,runtimeId}
  const credential={organizationId,target,projectInternalId:projectId,generation:1,...(schema==='node_content'?{contentBinding:binding}:{})}
  const conversations=new PostgresConversationStore(control,store,nodeId)
  const repository=conversations.forRuntime({organizationId,runtimeId},credential)
  const acl=new PostgresCollaborationService(context,undefined,store)
  const identity=new GatewayExecutionIdentity(control,nodeId,store)
  const sessionId=randomUUID(),decisionId=randomUUID(),callId=randomUUID()
  const ids=[organizationId,runtimeId,decisionId],ownerId=Number(owner.public_id),memberId=Number(member.public_id)
  const asked=[{id:'q',question:'Which route?',options:[{label:'A'},{label:'B'}]}],answers=[{id:'q',selected:['A']}]
  const header={organizationId,runtimeId,id:sessionId,projectId,creatorUserId:owner.id,visibility:'project' as const,createdAt:1000,sessionFormatVersion:1}
  const role=(id:string,mode:'rw'|'ro')=>control.query('UPDATE harness.project_members SET access_mode=$4 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3',[organizationId,projectId,id,mode])
  const account=(userId:number=memberId)=>acl.listProjectDecisions(userId,runtimeId,publicProject,sessionId)
  const mutate=(userId:number,mutation:ProjectDecisionMutation)=>acl.mutateProjectDecision(userId,runtimeId,publicProject,sessionId,decisionId,mutation)
  const runtime=async()=>(await repository.runtimeProjectDecisions({sessionId,decisionId}))[0]!
  const inputCount=async(inputId:string)=>(await content.query(`SELECT count(*)::int n FROM ${schema}.execution_inputs WHERE id=$1`,[inputId])).rows[0].n
  const count=async(batch:string)=>(await content.query(`SELECT count(*)::int n FROM ${schema}.conversation_append_batches WHERE batch_id=$1`,[batch])).rows[0].n
  const status=async()=>(await content.query(`SELECT state,version,adopted_event_seq,adopted_batch_id
    FROM ${schema}.project_decisions WHERE organization_id=$1 AND runtime_id=$2 AND decision_id=$3`,ids)).rows[0]
  await repository.create(header)
  await identity.register(credential,{sessionId},header)
  const signer=new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey,context.organizationSlug,60000)
  const principalFor=(userId:number,username:string,displayName:string)=>signer.verify(signer.issue({
    user:{id:userId,username,displayName,role:'user',status:'active',homePath:'/account',mustChangePassword:false,autoReviewEligible:false},
    runtime:{...target,generation:1},scope:{kind:'project',projectId:publicProject,projectName:'Test project',mode:'rw'},
  }))
  const principal=principalFor(ownerId,'owner','Owner')
  const originalMessage=randomUUID(),hash=createHash('sha256').update('original request').digest('hex')
  const original=await identity.input(credential,principal,{sessionId,messageId:originalMessage,kind:'message',contentHash:hash})
  const captured=await identity.enter(credential,{sessionId,messageId:originalMessage,inputId:original.inputId,contentHash:hash,currentScopeId:null})
  if (!captured.scopeId) throw new Error('The original execution scope was not recorded')
  const event=(seq:number,type:string,data:unknown):ConversationEvent=>({seq,time:1000+seq,type,data})
  const call=event(0,'tool/call',{turn:1,step:1,callId,name:'ask_user_question',arguments:JSON.stringify({questions:asked})})
  const opening=event(1,'project-question/opened',{decisionId,callId,questions:asked,scopeId:captured.scopeId})
  const opened=randomUUID()
  for (const argumentsText of ['{', JSON.stringify({questions:[{id:'q',question:'A different decision?'}]})]) {
    const different=event(0,'tool/call',{turn:1,step:1,callId,name:'ask_user_question',arguments:argumentsText})
    await expect(repository.append(sessionId,opened,[different,opening])).rejects.toThrow('project-decision/invalid')
  }
  await expect(conversations.forRuntime({organizationId,runtimeId},schema==='node_content'?{generation:1,contentBinding:binding}:undefined)
    .append(sessionId,opened,[call,opening])).rejects.toThrow('writer-required')
  const sessionInputs=async()=>(await content.query(`SELECT count(*)::int n FROM ${schema}.execution_inputs
    WHERE organization_id=$1 AND runtime_id=$2 AND session_id=$3`,[organizationId,runtimeId,sessionId])).rows[0].n
  const untrusted=await identity.combine(credential,{sessionId,scopeIds:[captured.scopeId],unverified:true})
  if (!untrusted.scopeId || !untrusted.unverifiedHistory) throw new Error('The historical scope must be unverified')
  const unverified=untrusted.scopeId
  const peerMessage=randomUUID()
  const peerInput=await identity.input(credential,principalFor(memberId,'member','Member'),{sessionId,messageId:peerMessage,kind:'message',contentHash:hash})
  const shared=await identity.enter(credential,{sessionId,messageId:peerMessage,inputId:peerInput.inputId,contentHash:hash,currentScopeId:captured.scopeId})
  expect(shared.primaryActorUserId).toBe(memberId)
  expect(shared.actors.map(actor=>actor.userId).sort((a,b)=>a-b)).toEqual([ownerId,memberId].sort((a,b)=>a-b))
  const originalInputs=await sessionInputs()
  await expect(repository.append(sessionId,opened,[call,{...opening,data:{decisionId,callId,questions:asked,scopeId:unverified}}]))
    .rejects.toThrow('no verified actors')
  await role(owner.id,'ro')
  try {
    await expect(repository.append(sessionId,opened,[call,opening])).rejects.toThrow()
    await expect(repository.append(sessionId,opened,[call,{...opening,data:{decisionId,callId,questions:asked,scopeId:shared.scopeId}}])).rejects.toThrow()
    expect((await repository.load(sessionId))?.events).toEqual([])
    expect(await status()).toBeUndefined()
    expect(await count(opened)).toBe(0)
    expect(await sessionInputs()).toBe(originalInputs)
  } finally { await role(owner.id,'rw') }
  expect(await repository.append(sessionId,opened,[call,opening])).toBe('inserted')
  await role(owner.id,'ro')
  try {
    expect(await repository.append(sessionId,opened,[call,opening])).toBe('duplicate')
    expect(await sessionInputs()).toBe(originalInputs)
  } finally { await role(owner.id,'rw') }
  expect(await account()).toMatchObject([{state:'open',version:1,canWrite:true,canAnswer:true,canManage:false}])
  await acl.setVisibility(ownerId,runtimeId,sessionId,'private')
  expect(await account()).toEqual([])
  await expect(acl.mutateProjectDecision(memberId,runtimeId,publicProject,sessionId,decisionId,{kind:'answer',expectedVersion:1,submissionId:randomUUID(),answers})).rejects.toThrow()
  expect(await account(ownerId)).toMatchObject([{canAnswer:true}])
  await acl.setVisibility(ownerId,runtimeId,sessionId,'project')
  const once={kind:'answer' as const,expectedVersion:1,submissionId:randomUUID(),answers}
  await expect(mutate(memberId,{...once,answers:[{id:'q',selected:['absent']}]})).rejects.toThrow('project-decision/invalid')
  await role(member.id,'ro')
  try {
    expect(await account()).toMatchObject([{canAnswer:false}])
    await expect(mutate(memberId,once)).rejects.toThrow()
  } finally { await role(member.id,'rw') }
  await content.query(`INSERT INTO ${schema}.conversation_archive_records
    (organization_id,runtime_id,root_session_id,node_id,runtime_kind,runtime_public_id,project_id,creator_user_id,state)
    VALUES ($1,$2,$3,$4,'project',$5,$6,$7,'archived')`,[organizationId,runtimeId,sessionId,nodeId,publicProject,projectId,owner.id])
  try {
    expect(await account()).toEqual([])
    expect(await repository.runtimeProjectDecisions({decisionId})).toEqual([])
    await expect(mutate(memberId,once)).rejects.toThrow()
  } finally {
    await content.query(`DELETE FROM ${schema}.conversation_archive_records WHERE organization_id=$1 AND runtime_id=$2 AND root_session_id=$3`,[organizationId,runtimeId,sessionId])
  }
  const submit=()=>mutate(memberId,once)
  const receipt=watch ? await watch(submit,()=>mutate(memberId,{...once,expectedVersion:100})) : await submit()
  const first=(await runtime()).reply!
  expect(receipt).toMatchObject({version:2,state:'received',actorUserId:memberId})
  expect(await inputCount(first.id)).toBe(0)
  expect(await account()).toMatchObject([{canWithdraw:true,canVoid:false,answer:{actorUserId:memberId,actorDisplayName:'Member'}}])
  expect(await account(ownerId)).toMatchObject([{canWithdraw:false,canVoid:false}])
  await role(member.id,'ro')
  try {
    const physicalVersion = async () => schema==='node_content'
      ? (await content.query('SELECT xmin::text FROM node_content.spaces WHERE runtime_id=$1',[runtimeId])).rows[0].xmin : undefined
    const beforeRead=await physicalVersion()
    expect(await mutate(memberId,once)).toEqual(receipt)
    expect(await physicalVersion()).toBe(beforeRead)
    expect(await account()).toMatchObject([{canWrite:false,answer:{actorDisplayName:'Member'}}])
    await expect(mutate(memberId,{...once,answers:[{id:'q',selected:['B']}]})).rejects.toThrow('forbidden')
    await expect(mutate(memberId,{...once,submissionId:randomUUID()})).rejects.toThrow('forbidden')
    await expect(mutate(ownerId,once)).rejects.toThrow('forbidden')
    await acl.setVisibility(ownerId,runtimeId,sessionId,'private')
    try { await expect(mutate(memberId,once)).rejects.toThrow() } finally { await acl.setVisibility(ownerId,runtimeId,sessionId,'project') }
  } finally { await role(member.id,'rw') }
  const voidAnswer={kind:'invalidate' as const,expectedVersion:2,submissionId:randomUUID(),reason:'Answerer lost write permission'}
  await expect(mutate(ownerId,voidAnswer)).rejects.toThrow('forbidden')
  const withdrawn=await mutate(memberId,{kind:'withdraw',expectedVersion:2,submissionId:randomUUID()})
  expect(withdrawn).toMatchObject({version:3,state:'open'})
  expect(await mutate(memberId,once)).toEqual(receipt)
  await expect(mutate(memberId,{...once,answers:[{id:'q',selected:['B']}]})).rejects.toThrow('conflict')
  const again={...once,submissionId:randomUUID(),expectedVersion:3}
  await control.query("UPDATE harness.users SET display_name='' WHERE organization_id=$1 AND id=$2",[organizationId,member.id])
  try { expect(await mutate(memberId,again)).toMatchObject({version:4,state:'received'}) }
  finally { await control.query("UPDATE harness.users SET display_name='Member' WHERE organization_id=$1 AND id=$2",[organizationId,member.id]) }
  expect(await account()).toMatchObject([{answer:{actorDisplayName:'member'}}])
  const second=(await runtime()).reply!
  await role(member.id,'ro')
  try{
    expect(await mutate(memberId,once)).toEqual(receipt)
    expect(await account(ownerId)).toMatchObject([{canVoid:true}])
    expect(await mutate(ownerId,{...voidAnswer,expectedVersion:4})).toMatchObject({version:5,state:'open'})
  }finally{await role(member.id,'rw')}
  expect(await mutate(memberId,again)).toMatchObject({version:4,state:'received'})
  expect(await inputCount(first.id)).toBe(0)
  expect(await inputCount(second.id)).toBe(0)
  const accepted={...once,expectedVersion:5,submissionId:randomUUID()}
  expect(await mutate(memberId,accepted)).toMatchObject({version:6,state:'received'})
  const replyData=(await runtime()).reply!
  expect(replyData.source.participant).toMatchObject({userId:memberId,username:'member',displayName:'Member',role:'user',scope:{projectId:publicProject,mode:'rw'}})
  expect(JSON.parse(replyData.content[0].text).answeredBy).toEqual({userId:memberId,displayName:'Member'})
  const normal=event(2,'session/title',{title:'Unrelated'})
  expect(await repository.append(sessionId,randomUUID(),[normal])).toBe('inserted')
  const candidate=randomUUID(),reply={...event(3,'user/message',replyData),surfaceOp:'append'}
  const useScope=(id:string)=>content.query(`UPDATE ${schema}.project_decisions SET scope_id=$4
    WHERE organization_id=$1 AND runtime_id=$2 AND decision_id=$3`,[...ids,id])
  await useScope(unverified)
  try {
    await expect(repository.append(sessionId,candidate,[reply])).rejects.toThrow('no verified actors')
    expect(await status()).toMatchObject({state:'received',adopted_event_seq:null})
    expect(await inputCount(replyData.id)).toBe(0)
    expect(await count(candidate)).toBe(0)
  } finally { await useScope(captured.scopeId) }

  const changed={...reply,data:{...replyData,content:[{type:'text',text:'{}'}]}}
  await expect(repository.append(sessionId,randomUUID(),[changed])).rejects.toThrow('conflict')
  await expect(repository.append(sessionId,randomUUID(),[{...reply,data:first}])).rejects.toThrow('conflict')
  for(const person of [owner,member]){
    await role(person.id,'ro')
    try{
      await expect(repository.append(sessionId,candidate,[reply])).rejects.toThrow()
      expect(await inputCount(replyData.id)).toBe(0)
      expect(await status()).toMatchObject({state:'received',adopted_event_seq:null})
    }finally{await role(person.id,'rw')}
  }
  const fn=escapeIdentifier('decision_probe_'+randomUUID().replaceAll('-',''))
  // Only the final receipt trigger can see both provisional writes and their execution input before aborting the transaction.
  await content.query(`CREATE FUNCTION ${schema}.${fn}() RETURNS trigger LANGUAGE plpgsql AS $probe$
    BEGIN
      IF EXISTS (SELECT FROM ${schema}.conversation_events WHERE session_id=NEW.session_id AND seq=3)
        AND EXISTS (SELECT FROM ${schema}.execution_inputs WHERE id=${escapeLiteral(replyData.id)}::uuid)
        AND EXISTS (SELECT FROM ${schema}.project_decisions WHERE decision_id=${escapeLiteral(decisionId)}
          AND state='adopted' AND adopted_event_seq=3 AND adopted_batch_id=NEW.batch_id)
      THEN
        IF TG_NARGS=2 THEN PERFORM pg_advisory_xact_lock(TG_ARGV[0]::integer,TG_ARGV[1]::integer); END IF;
        RAISE EXCEPTION 'interrupt after provisional writes';
      END IF;
      RAISE EXCEPTION 'missing provisional write';
    END $probe$`)
  try{
    await content.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON ${schema}.conversation_append_batches FOR EACH ROW
      WHEN (NEW.batch_id=${escapeLiteral(candidate)}::uuid) EXECUTE FUNCTION ${schema}.${fn}()`)
    await expect(repository.append(sessionId,candidate,[reply])).rejects.toThrow('interrupt after provisional writes')
    await content.query(`DROP TRIGGER ${fn} ON ${schema}.conversation_append_batches`)
    const lockKeys = [randomInt(1, 2 ** 30), randomInt(1, 2 ** 30)]
    await content.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON ${schema}.conversation_append_batches FOR EACH ROW
      WHEN (NEW.batch_id=${escapeLiteral(candidate)}::uuid) EXECUTE FUNCTION ${schema}.${fn}('${lockKeys[0]}','${lockKeys[1]}')`)
    const observer = await content.connect()
    let attempt: Promise<unknown> | undefined
    try {
      await observer.query('SELECT pg_advisory_lock($1,$2)', lockKeys)
      attempt = repository.append(sessionId,candidate,[reply]).then(result => ({ result }), error => ({ error }))
      const writerPid = await vi.waitFor(async () => {
        const { rows } = await observer.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event='advisory' AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
        expect(rows).toHaveLength(1)
        return rows[0]!.pid
      }, { timeout: 5000, interval: 10 })
      expect(await status()).toMatchObject({state:'received',adopted_event_seq:null})
      expect(await inputCount(replyData.id)).toBe(0)
      expect((await observer.query(`SELECT seq FROM ${schema}.conversation_events WHERE session_id=$1 AND seq=3`, [sessionId])).rows).toEqual([])
      const stopped = await observer.query<{ stopped: boolean }>('SELECT pg_terminate_backend($1,5000) stopped', [writerPid])
      expect(stopped.rows[0]?.stopped).toBe(true)
      expect(await attempt).toHaveProperty('error')
    } finally {
      try { await observer.query('SELECT pg_advisory_unlock($1,$2)', lockKeys) }
      finally {
        observer.release()
        await attempt
      }
    }
  }finally{await content.query(`DROP FUNCTION ${schema}.${fn}() CASCADE`)}
  expect(await status()).toMatchObject({state:'received',adopted_event_seq:null,adopted_batch_id:null})
  expect(await inputCount(replyData.id)).toBe(0)
  expect((await repository.load(sessionId))?.events).toEqual([call,opening,normal])
  expect(await count(candidate)).toBe(0)
  const race=await Promise.allSettled([repository.append(sessionId,candidate,[reply]),repository.append(sessionId,randomUUID(),[reply])])
  expect(race.map(outcome=>outcome.status).sort()).toEqual(['fulfilled','rejected'])
  const adopted=await status()
  expect(adopted).toMatchObject({state:'adopted',version:6,adopted_event_seq:'3'})
  expect(await conversations.forRuntime(repository.scope,credential).append(sessionId,adopted.adopted_batch_id,[reply])).toBe('duplicate')
  await expect(repository.append(sessionId,adopted.adopted_batch_id,[changed])).rejects.toThrow('different content')
  await expect(repository.append(sessionId,randomUUID(),[{...reply,seq:4}])).rejects.toThrow('conflict')
  await role(member.id,'ro')
  try {
    expect(await conversations.forRuntime(repository.scope,credential).append(sessionId,adopted.adopted_batch_id,[reply])).toBe('duplicate')
    await expect(repository.append(sessionId,adopted.adopted_batch_id,[changed])).rejects.toThrow()
    await expect(repository.append(sessionId,randomUUID(),[{...reply,seq:4}])).rejects.toThrow()
    await expect(conversations.forRuntime(repository.scope,{...credential,generation:2}).append(sessionId,adopted.adopted_batch_id,[reply])).rejects.toThrow('writer-required')
  } finally { await role(member.id,'rw') }
  await expect(conversations.forRuntime(repository.scope,schema==='node_content'?{generation:1,contentBinding:binding}:undefined)
    .append(sessionId,adopted.adopted_batch_id,[reply])).rejects.toThrow('writer-required')
  expect((await repository.load(sessionId))?.events).toEqual([call,opening,normal,reply])
  expect(await mutate(memberId,accepted)).toMatchObject({version:6,state:'received'})
  expect(await inputCount(replyData.id)).toBe(1)
  expect((await repository.runtimeProjectDecisions({})).map(row=>[row.decisionId,row.state,row.continuation]))
    .toEqual([[decisionId,'adopted','pending']])
  const forkId=randomUUID()
  await repository.create({...header,id:forkId,seedLength:4})
  expect(await repository.append(forkId,randomUUID(),[call,opening,normal,reply])).toBe('inserted')
  expect((await repository.load(forkId))?.events).toEqual([call,opening,normal,reply])
  expect(await repository.runtimeProjectDecisions({sessionId:forkId})).toEqual([])
  expect(await account()).toMatchObject([{state:'adopted',adoptedEventSeq:3}])
  const entered=await identity.enter(credential,{sessionId,messageId:replyData.id,inputId:replyData.id,
    contentHash:createHash('sha256').update(JSON.stringify(replyData.content)).digest('hex'),currentScopeId:captured.scopeId})
  expect((await identity.authorize(credential,{sessionId,scopeId:entered.scopeId,capability:'execute'})).actors).toEqual([{userId:ownerId},{userId:memberId}].sort((a,b)=>a.userId-b.userId))
  await role(owner.id,'ro')
  try{await expect(identity.authorize(credential,{sessionId,scopeId:entered.scopeId,capability:'execute'})).rejects.toThrow()}
  finally{await role(owner.id,'rw')}
  const append=(...events:ConversationEvent[])=>repository.append(sessionId,randomUUID(),events)
  await append(event(4,'turn/start',{turn:2}),event(5,'turn/end',{turn:2,reason:{kind:'completed'}}))
  expect((await runtime()).continuation).toBe('pending')
  const mark={decisionId,version:6,adoptedEventSeq:3,turn:3}
  await expect(append(event(6,'project-question/continuation',mark))).rejects.toThrow('continuation-conflict')
  await append(event(6,'turn/start',{turn:3}),event(7,'project-question/continuation',mark),event(8,'step/start',{turn:3,step:1}))
  expect((await runtime()).continuation).toBe('pending')
  const tool=randomUUID()
  await append({...event(9,'assistant/message',{turn:3,step:1,message:{content:[{type:'tool-call',id:tool}]}}),surfaceOp:'append'},
    event(10,'turn/end',{turn:3,reason:{kind:'interrupted'}}))
  expect((await runtime()).continuation).toBe('pending')
  await append(event(11,'turn/start',{turn:4}),event(12,'project-question/continuation',{...mark,turn:4}),
    {...event(13,'assistant/message',{turn:4,step:1,message:{content:[{type:'text',text:'Done'}]}}),surfaceOp:'append'},event(14,'turn/end',{turn:4,reason:{kind:'completed'}}))
  expect((await runtime()).continuation).toBe('completed')
  const pendingId=randomUUID(),pendingCall=randomUUID()
  await append(event(15,'tool/call',{turn:5,step:1,callId:pendingCall,name:'ask_user_question',arguments:JSON.stringify({questions:asked})}),
    event(16,'project-question/opened',{decisionId:pendingId,callId:pendingCall,questions:asked,scopeId:captured.scopeId}))
  await expect(acl.mutateProjectDecision(memberId,runtimeId,publicProject,sessionId,pendingId,once)).rejects.toThrow('conflict')
  const competitors=[memberId,ownerId].map(userId=>({userId,command:{kind:'answer' as const,expectedVersion:1,submissionId:randomUUID(),answers}}))
  const votes=await Promise.allSettled(competitors.map(({userId,command})=>acl.mutateProjectDecision(userId,runtimeId,publicProject,sessionId,pendingId,command)))
  expect(votes.map(vote=>vote.status).sort()).toEqual(['fulfilled','rejected'])
  const winner=votes.find(vote=>vote.status==='fulfilled')
  if (!winner) throw new Error('No accepted project answer')
  const pendingReceipt=winner.value
  const command=competitors.find(item=>item.userId===pendingReceipt.actorUserId)!.command
  expect(await acl.mutateProjectDecision(pendingReceipt.actorUserId,runtimeId,publicProject,sessionId,pendingId,command)).toEqual(pendingReceipt)
  const pending=(await repository.runtimeProjectDecisions({sessionId,decisionId:pendingId}))[0]!
  expect(pending).toMatchObject({state:'received',version:2,continuation:'pending'})
  // Preserve an unrelated ambiguity in the originating step, and leave the other received answer eligible.
  const unknown=randomUUID(),unknownCall=randomUUID(),unsettledCall=randomUUID()
  await append(event(17,'tool/call',{turn:6,step:1,callId:unknownCall,name:'ask_user_question',arguments:JSON.stringify({questions:asked})}),
    event(18,'project-question/opened',{decisionId:unknown,callId:unknownCall,questions:asked,scopeId:captured.scopeId}),
    {...event(19,'tool/result',{turn:6,step:1,error:{code:'TOOL_OUTCOME_UNKNOWN'},message:{toolCallId:unsettledCall,source:{kind:'tool',callId:unsettledCall}}}),surfaceOp:'append'})
  expect((await repository.runtimeProjectDecisions({decisionId:unknown}))[0]).toMatchObject({continuation:'needs-review'})
  expect((await repository.runtimeProjectDecisions({decisionId:pendingId}))[0]).toMatchObject({continuation:'pending'})
  const raced=randomUUID(),racedCall=randomUUID()
  await append(event(20,'tool/call',{turn:7,step:1,callId:racedCall,name:'ask_user_question',arguments:JSON.stringify({questions:asked})}),
    event(21,'project-question/opened',{decisionId:raced,callId:racedCall,questions:asked,scopeId:captured.scopeId}))
  await acl.mutateProjectDecision(memberId,runtimeId,publicProject,sessionId,unknown,{...once,submissionId:randomUUID()})
  const visible=await repository.runtimeProjectDecisions({sessionId})
  expect(visible.map(row=>[row.decisionId,row.state,row.continuation])).toEqual([
    [decisionId,'adopted','completed'],[pendingId,'received','pending'],[unknown,'received','needs-review'],[raced,'open','pending'],
  ])
  expect((await account()).map(row=>row.decisionId)).toEqual(visible.map(row=>row.decisionId))
  expect((await repository.runtimeProjectDecisions({})).map(row=>row.decisionId)).toEqual([pendingId])
  const pendingIndex=(await content.query<{valid:boolean;predicate:string}>(`SELECT indisvalid AS valid,pg_get_expr(indpred,indrelid) AS predicate
    FROM pg_index WHERE indexrelid=to_regclass($1) AND indrelid=to_regclass($2)`,[schema+'.project_decision_pending',schema+'.project_decisions'])).rows[0]!
  expect(pendingIndex.valid).toBe(true)
  for(const token of ['NOT historical','pending','received','adopted']) expect(pendingIndex.predicate).toContain(token)
  const raceCommand={kind:'answer' as const,expectedVersion:1,submissionId:randomUUID(),answers}
  await acl.mutateProjectDecision(memberId,runtimeId,publicProject,sessionId,raced,raceCommand)
  const racedReply=(await repository.runtimeProjectDecisions({decisionId:raced}))[0]!.reply!
  const raceBatch=randomUUID()
  const contested=await Promise.allSettled([
    acl.mutateProjectDecision(memberId,runtimeId,publicProject,sessionId,raced,{kind:'withdraw',expectedVersion:2,submissionId:randomUUID()}),
    repository.append(sessionId,raceBatch,[{...event(22,'user/message',racedReply),surfaceOp:'append'}]),
  ])
  expect(contested.map(operation=>operation.status).sort()).toEqual(['fulfilled','rejected'])
  const didAdopt=contested[1].status==='fulfilled'
  expect((await repository.runtimeProjectDecisions({decisionId:raced}))[0]).toMatchObject(didAdopt?{state:'adopted',version:2,adoptedEventSeq:22}:{state:'open',version:3})
  expect(await inputCount(racedReply.id)).toBe(Number(didAdopt))
  expect(await count(raceBatch)).toBe(Number(didAdopt))
  const repairFolder = schema === 'harness' ? 'postgres/migrations/151' : 'node-content/migrations/020'
  const repair = await readFile(new URL(`../deploy/${repairFolder}_retryable_project_decisions.sql`, import.meta.url), 'utf8')
  await verifyDecisionTurns(didAdopt?23:22,captured.scopeId,events=>append(...events),
    id=>acl.mutateProjectDecision(memberId,runtimeId,publicProject,sessionId,id,{...once,submissionId:randomUUID()}),
    async id=>(await repository.runtimeProjectDecisions({sessionId,decisionId:id}))[0]!,
    async id => {
      const legacy = await content.query(`UPDATE ${schema}.project_decisions SET continuation='needs-review'
        WHERE organization_id=$1 AND runtime_id=$2 AND decision_id=$3 AND continuation='pending'`, [organizationId, runtimeId, id])
      expect(legacy.rowCount).toBe(1)
      expect((await content.query(repair)).rowCount).toBe(1)
      expect((await content.query(repair)).rowCount).toBe(0)
    })
  return {sessionId,decisionId,pendingId,pendingReceipt,pendingReply:pending.reply!,adoptedReply:replyData,credential}
}
