/** Source and replacement observations for the encrypted project recovery test. */
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect } from 'vitest'
import { transaction, type Queryable } from '../src/postgres/database.ts'
import type { NodeContentBinding } from '../src/node-content-store.ts'
import { changeProjectDecision, readAccountDecisions, readRuntimeDecisions } from '../src/project-decisions.ts'

/** @param source - populated source transaction. @param b - source allocation. @param session - existing project Session.
 * @param actorId - internal account identity. @param actor - public identity. @returns checks of both restored versions and the adopted message.
 */
export async function seedPeerDecisionReceipts(source:Queryable,b:NodeContentBinding,session:string,actorId:string,actor:number) {
  const pair=['received','adopted'] as const, asked=[{id:'route',question:'Where?'}], answers=[{id:'route',selected:[],custom:'Here'}]
  const participant={userId:actor,username:'restore-admin',displayName:'Administrator',role:'admin',scope:{kind:'project',projectId:1,projectName:'Recovery',mode:'rw'}}
  const decisions=pair.map(state=>({id:randomUUID(),call:randomUUID(),submission:randomUUID(),input:randomUUID(),state}))
  let seq=1
  const events:Array<{type:string;seq:number;time:number;data:unknown;surfaceOp?:string}>=[]
  for(const d of decisions){
    const opened=seq++
    events.push({type:'project-question/opened',seq:opened,time:1000+opened,data:{decisionId:d.id,callId:d.call,questions:asked}})
    if(d.state==='adopted')events.push({type:'user/message',seq:seq++,time:1003,surfaceOp:'append',data:{id:d.input,role:'user',
      source:{kind:'user-question-reply',callId:d.call,outcome:'answered',participant,gatewayExecutionInput:d.input,projectDecision:{id:d.id,version:2}},
      content:[{type:'text',text:JSON.stringify({kind:'answer_to_pending_question',tool:'ask_user_question',callId:d.call,
        questions:asked,answers,answeredBy:{userId:actor,displayName:participant.displayName}})}]}})
    await source.query(`INSERT INTO node_content.project_decisions
      (organization_id,runtime_id,project_id,decision_id,session_id,root_session_id,call_id,questions,opened_seq,version,state,adopted_event_seq,adopted_batch_id)
      VALUES ($1,$2,$3,$4,$5,$5,$6,$7::json,$8,2,$9,$10,$11)`,[b.organizationId,b.runtimeId,b.projectId,d.id,session,d.call,JSON.stringify(asked),opened,d.state,
      d.state==='adopted'?seq-1:null,d.state==='adopted'?randomUUID():null])
    await source.query(`INSERT INTO node_content.project_decision_versions
      (organization_id,runtime_id,decision_id,version,submission_id,actor_id,actor_public_id,action,answers,participant,input_id)
      VALUES ($1,$2,$3,2,$4,$5,$6,'answer',$7::json,$8::json,$9)`,[b.organizationId,b.runtimeId,d.id,d.submission,actorId,actor,JSON.stringify(answers),JSON.stringify(participant),d.input])
  }
  for(const event of events)await source.query(`INSERT INTO node_content.conversation_events
    (organization_id,runtime_id,session_id,seq,event_type,occurred_at,event,payload_bytes,query_fields)
    VALUES ($1,$2,$3,$4,$5,now(),$6::json,$7,'{}')`,[b.organizationId,b.runtimeId,session,event.seq,event.type,JSON.stringify(event),Buffer.byteLength(JSON.stringify(event))])
  await source.query('UPDATE node_content.conversation_sessions SET next_seq=$3,event_count=$3 WHERE runtime_id=$1 AND id=$2',[b.runtimeId,session,seq])
  return async(target:Pool,historical:boolean)=>{
    for(const d of decisions){
      const row=(await target.query(`SELECT d.state,d.historical,d.adopted_event_seq,v.actor_id,v.participant,v.input_id,v.submission_id
        FROM node_content.project_decisions d JOIN node_content.project_decision_versions v USING(organization_id,runtime_id,decision_id,version)
        WHERE d.organization_id=$1 AND d.runtime_id=$2 AND d.session_id=$3 AND d.decision_id=$4`,[b.organizationId,b.runtimeId,session,d.id])).rows[0]
      expect(row).toEqual({state:d.state,historical,adopted_event_seq:d.state==='adopted'?'3':null,actor_id:actorId,participant,input_id:d.input,submission_id:d.submission})
    }
    expect((await target.query('SELECT event FROM node_content.conversation_events WHERE runtime_id=$1 AND session_id=$2 AND seq=3',[b.runtimeId,session])).rows[0]?.event).toEqual(events.at(-1))
    if (historical) {
      const reader={actorId,canWrite:true,administrator:true}
      const account=await transaction(target,tx=>readAccountDecisions(tx,'node_content',b,{sessionId:session},reader,async()=>true))
      expect(account.map(row=>row.state)).toEqual(pair)
      for (const row of account) expect(row).toMatchObject({historical:true,canAnswer:false,canWithdraw:false,canVoid:false,canWrite:false,canManage:false})
      expect(await transaction(target,tx=>readRuntimeDecisions(tx,'node_content',b,{sessionId:session}))).toEqual([])
      await expect(transaction(target,tx=>changeProjectDecision(tx,'node_content',b,session,decisions[0]!.id,
        {actorId,userId:actor,canWrite:true,canManage:true},{kind:'withdraw',submissionId:randomUUID(),expectedVersion:2},
        async()=>{throw new Error('A restored answer cannot acquire a new signature')},async()=>true))).rejects.toThrow('project-decision/forbidden')
    }
  }
}
