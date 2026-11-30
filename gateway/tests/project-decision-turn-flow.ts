/** Project decisions in shared steps and in one continuation turn use exact dispatch/result identity. */
import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { ConversationEvent } from '../src/postgres/conversation-repository.ts'
import type { RuntimeProjectDecision } from '../src/project-decisions.ts'

/** @param next - next contiguous Session sequence. @param scopeId - originating verified scope.
 * @param append - writer's PostgreSQL append. @param answer - accept one answer for an open question.
 * @param read - read a single current decision through the current writer. @param repairLegacy - migrate an old review status in the owning database.
 */
export async function verifyDecisionTurns(
  next: number,
  scopeId: string,
  append: (events: ConversationEvent[]) => Promise<unknown>,
  answer: (id: string) => Promise<unknown>,
  read: (id: string) => Promise<RuntimeProjectDecision>,
  repairLegacy: (id: string) => Promise<void>,
) {
  let seq = next
  const event = (type: string, data: unknown, surfaceOp?: string): ConversationEvent => ({
    type,
    data,
    seq: seq++,
    time: 1000 + seq,
    ...(surfaceOp ? { surfaceOp } : {}),
  })
  const questions = [{ id: 'q', question: 'Which route?', options: [{ label: 'A' }] }]
  const question = (turn: number, step: number) => {
    const decisionId = randomUUID(),
      callId = randomUUID()
    return {
      decisionId,
      callId,
      events: [
        event('tool/call', { turn, step, callId, name: 'ask_user_question', arguments: JSON.stringify({ questions }) }),
        event('project-question/opened', { decisionId, callId, questions, scopeId }),
      ],
    }
  }
  const toolResult = (turn: number, step: number, id: string) =>
    event(
      'tool/result',
      {
        turn,
        step,
        message: {
          role: 'tool',
          toolCallId: id,
          source: { kind: 'tool', callId: id },
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        },
      },
      'append',
    )
  await append([event('turn/start', { turn: 100 })])
  const first = question(100, 1),
    second = question(100, 2),
    ambiguous = question(100, 3),
    otherCall = randomUUID()
  await append([
    ...first.events,
    ...second.events,
    ...ambiguous.events,
    event('tool/call', { turn: 100, step: 3, callId: otherCall, name: 'write', arguments: '{}' }),
    toolResult(100, 2, otherCall),
    event('turn/end', { turn: 100, reason: { kind: 'interrupted' } }),
  ])
  expect((await read(first.decisionId)).continuation).toBe('pending')
  expect((await read(second.decisionId)).continuation).toBe('pending')
  expect((await read(ambiguous.decisionId)).continuation).toBe('needs-review')

  const adoption: Array<{ decisionId: string; version: number; adoptedEventSeq: number }> = []
  for (const { decisionId } of [first, second]) {
    await answer(decisionId)
    const received = await read(decisionId)
    const reply = event('user/message', received.reply, 'append')
    await append([reply])
    adoption.push({ decisionId, version: received.version, adoptedEventSeq: reply.seq })
  }
  await append([
    event('turn/start', { turn: 101 }),
    ...adoption.map(link => event('project-question/continuation', { ...link, turn: 101 })),
  ])
  const uncertain = randomUUID()
  await append([
    event('tool/call', { turn: 101, step: 1, callId: uncertain, name: 'write', arguments: '{}' }),
    toolResult(101, 2, uncertain),
    event('turn/end', { turn: 101, reason: { kind: 'error', error: { message: 'tool outcome unavailable', code: 'UNKNOWN' } } }),
  ])
  for (const { decisionId } of adoption) expect((await read(decisionId)).continuation).toBe('needs-review')
  for (const [turn, success] of [[110, true], [120, false]] as const) {
    await append([event('turn/start', { turn }), event('step/start', { turn, step: 1 })])
    const previous = question(turn, 1)
    await append([...previous.events, toolResult(turn, 1, previous.callId), event('turn/end', { turn, reason: { kind: 'completed' } })])
    await answer(previous.decisionId)
    const received = await read(previous.decisionId)
    const adopted = event('user/message', received.reply!, 'append')
    const nextTurn = turn + 1
    await append([adopted, event('turn/start', { turn: nextTurn }), event('project-question/continuation', {
      decisionId: previous.decisionId, version: received.version, adoptedEventSeq: adopted.seq, turn: nextTurn,
    }), event('step/start', { turn: nextTurn, step: 1 })])
    const successor = question(nextTurn, 1)
    await append([...successor.events, toolResult(nextTurn, success ? 1 : 2, successor.callId),
      event('turn/end', { turn: nextTurn, reason: { kind: 'completed' } })])
    expect((await read(previous.decisionId)).continuation).toBe(success ? 'completed' : 'needs-review')
    expect(await read(successor.decisionId)).toMatchObject({ state: 'open', continuation: 'pending' })
  }
  await append([event('turn/start', { turn: 130 }), event('step/start', { turn: 130, step: 1 })])
  const retryable = question(130, 1)
  await append([...retryable.events, toolResult(130, 1, retryable.callId), event('turn/end', { turn: 130, reason: { kind: 'completed' } })])
  await answer(retryable.decisionId)
  const retryReceived = await read(retryable.decisionId)
  const retryAdopted = event('user/message', retryReceived.reply!, 'append')
  await append([retryAdopted])
  for (const [attemptTurn, reason] of [
    [131, { kind: 'blocked' }],
    [132, { kind: 'aborted', reason: { kind: 'user' } }],
    [133, { kind: 'error', error: { message: 'transient 503', code: 'UNKNOWN' } }],
    [134, { kind: 'aborted', reason: { kind: 'disposed' } }],
  ] as const) {
    await append([
      event('turn/start', { turn: attemptTurn }),
      event('project-question/continuation', {
        decisionId: retryable.decisionId, version: retryReceived.version, adoptedEventSeq: retryAdopted.seq, turn: attemptTurn,
      }),
      event('turn/end', { turn: attemptTurn, reason }),
    ])
    expect((await read(retryable.decisionId)).continuation).toBe('pending')
    if (reason.kind === 'aborted' || reason.kind === 'error') {
      await repairLegacy(retryable.decisionId)
      expect(await read(retryable.decisionId)).toMatchObject({ state: 'adopted', continuation: 'pending', adoptedEventSeq: retryAdopted.seq })
      for (const { decisionId } of adoption) expect((await read(decisionId)).continuation).toBe('needs-review')
    }
  }
  await append([
    event('turn/start', { turn: 135 }),
    event('project-question/continuation', {
      decisionId: retryable.decisionId, version: retryReceived.version, adoptedEventSeq: retryAdopted.seq, turn: 135,
    }),
    event('assistant/message', { turn: 135, step: 1, message: { content: [{ type: 'text', text: 'Done.' }] } }, 'append'),
    event('turn/end', { turn: 135, reason: { kind: 'completed' } }),
  ])
  expect((await read(retryable.decisionId)).continuation).toBe('completed')
  await verifyPtcOrigin(seq, scopeId, append, read)
}

async function verifyPtcOrigin(
  start: number, scopeId: string, append: (events: ConversationEvent[]) => Promise<unknown>,
  read: (id: string) => Promise<RuntimeProjectDecision>,
) {
  const turn = 200, step = 1, root = randomUUID(), child = root + ':ptc:1', decisionId = randomUUID()
  const questions = [{ id:'route', question:'Choose a route', multiSelect:true }]
  const args = { questions:[{ id:'route', question:'Choose a route', multi_select:true }] }
  type Entry = Pick<ConversationEvent,'type'|'data'|'surfaceOp'>
  const beginning: Entry[] = [{type:'turn/start',data:{turn}},{type:'step/start',data:{turn,step}}]
  const native: Entry = { type: 'tool/call', data: { turn, step, callId:root, name:'run_code', arguments:'{}' } }
  const startCall = { rootCallId:root, parentCallId:root, subCallId:child, name:'ask_user_question', arguments:args }
  const dispatch = (data: unknown): Entry => ({ type:'tool/ptc-dispatch-start', data })
  const opening = (callId:string): Entry => ({ type:'project-question/opened',data:{decisionId,callId,questions,scopeId} })
  const batch = (entries:Entry[]) => entries.map((entry,index)=>({...entry,seq:start+index,time:2000+start+index}))
  const misleading = {type:'assistant/message',data:{turn,step,message:{content:[{type:'text',text:JSON.stringify(startCall)}]}},surfaceOp:'append'}
  const wrongRoot = {type:'tool/call',data:{turn,step,callId:root,name:'read',arguments:'{}'}}
  const nested = child + ':ptc:1'
  const inner = { rootCallId:root,parentCallId:child,subCallId:nested,name:'ask_user_question',arguments:args }
  const stopped = {type:'tool/result',surfaceOp:'append',data:{turn,step,message:{toolCallId:root,source:{kind:'tool',callId:root},content:[]}}}
  for (const entries of [
    [dispatch(startCall),opening(child)],
    [native,misleading,opening(child)],
    [wrongRoot,dispatch(startCall),opening(child)],
    [{...native,data:{turn:turn+1,step,callId:root,name:'run_code'}},dispatch(startCall),opening(child)],
    [{...native,data:{turn,step:step+1,callId:root,name:'run_code'}},dispatch(startCall),opening(child)],
    [native,dispatch({...startCall,rootCallId:randomUUID()}),opening(child)],
    [native,dispatch({...startCall,parentCallId:randomUUID()}),opening(child)],
    [native,dispatch({...startCall,name:'read'}),opening(child)],
    [native,dispatch({...startCall,arguments:{questions:[]}}),opening(child)],
    [native,dispatch(inner),opening(nested)],
    [native,dispatch(startCall),{type:'tool/ptc-dispatch',data:startCall},opening(child)],
    [native,dispatch(startCall),stopped,opening(child)],
    [native,dispatch(startCall),{type:'step/start',data:{turn,step:2}},opening(child)],
  ]) {
    await expect(append(batch([...beginning,...entries]))).rejects.toThrow('project-decision/invalid')
  }
  const regularId=randomUUID(), regularCall=root+':ptc:2'
  const regular={type:'project-question/opened',data:{decisionId:regularId,callId:regularCall,questions,scopeId}}
  const registered=batch([...beginning,native,dispatch({...startCall,subCallId:regularCall}),regular,
    dispatch({...startCall,name:'run_code',arguments:{}}),dispatch(inner),opening(nested)])
  await append(registered)
  expect(await read(regularId)).toMatchObject({callId:regularCall,state:'open',continuation:'pending'})
  expect(await read(decisionId)).toMatchObject({callId:nested,state:'open',continuation:'pending'})
  const seq=start+registered.length
  await append([{...stopped,data:{...stopped.data,error:{code:'TOOL_OUTCOME_UNKNOWN'}},seq,time:2000+seq}])
  expect((await read(decisionId)).continuation).toBe('needs-review')
  expect((await read(regularId)).continuation).toBe('needs-review')
}
