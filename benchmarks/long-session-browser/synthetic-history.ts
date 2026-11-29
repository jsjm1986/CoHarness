/** Synthetic current-generation history and paced reply for browser measurements. */
import { createAssistantMessage, createSystemMessage, createUserMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm/assistant-stream'
import { Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'

/** Closed turns in the browser history workload. */
export const HISTORY_TURNS = 240
/** Identity private to each isolated scaffold. */
export const SESSION_ID = 'benchmark-browser-history'
const TITLE = 'SYNTHETIC_BROWSER_HISTORY'
/** First streamed text marker. */
export const FIRST = 'SYNTHETIC_REPLY_FIRST'
/** Last streamed text marker. */
export const DONE = 'SYNTHETIC_REPLY_DONE'
/** Paced text chunks per continuation. */
export const DELTAS = 120
/** Replay delay per stream chunk, in milliseconds. */
export const PACE_MS = 16

/** Create mixed prose, code, reasoning and tool history without reading user data.
 * @param turns - Number of historical turns in the fixture.
 * @returns Current Session JSONL accepted by the shared Web seeder.
 */
export function syntheticHistory(turns = HISTORY_TURNS): string {
  const session = Session.create(SessionId(SESSION_ID))
  for (let turn = 1; turn <= turns; turn++) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) session.append('system/message', {
      turn, step: 1, message: createSystemMessage(''),
    }, { surfaceOp: 'append' })
    const user = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Review synthetic change ' + String(turn) + ': 检查增量渲染。 '.repeat(30) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (turn === 1) session.append('session/title', { title: TITLE, messageSeqs: [user.seq], source: { kind: 'fallback' } })
    const callId = ToolCallId('synthetic-tool-' + String(turn))
    const tool = turn % 6 === 0
    const code = turn % 12 === 0
      ? '\n\n```ts\n' + Array.from({ length: 60 }, (_, i) => 'const value' + String(i) + ' = ' + String(i)).join('\n') + '\n```'
      : ''
    const reasoning = 'Compare the synthetic module and test. '.repeat(40)
    const text = 'Synthetic answer ' + String(turn) + '. ' + 'Preserve ordering and validate the output. '.repeat(30) + code
    const args = '{"path":"src/example.ts"}'
    const stream = new AssistantStreamAccumulator()
    let time = 1700000000000 + turn * 10000
    const push = (chunk: StreamChunk): void => { stream.push({ time: time++, chunk }) }
    for (const [index, block] of [{ type: 'reasoning' as const, text: reasoning }, { type: 'text' as const, text }].entries()) {
      push({ type: 'block-start', index, blockType: block.type })
      for (let offset = 0; offset < block.text.length; offset += 12) {
        push({ type: block.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text: block.text.slice(offset, offset + 12) })
      }
      push({ type: 'block-end', index, block })
    }
    if (tool) {
      push({ type: 'block-start', index: 2, blockType: 'tool-call' })
      for (let offset = 0; offset < args.length; offset += 8) {
        push({ type: 'tool-call-delta', index: 2, id: callId, ...offset === 0 ? { name: 'synthetic_tool' } : {}, argumentsDelta: args.slice(offset, offset + 8) })
      }
      push({ type: 'block-end', index: 2, block: { type: 'tool-call', id: callId, name: 'synthetic_tool', arguments: args } })
    }
    push({ type: 'usage', usage: { inputTokens: 4000, outputTokens: 800 } })
    push({ type: 'finish', reason: { kind: tool ? 'tool-calls' : 'stop' } })
    session.append('assistant/message', {
      turn, step: 1, stream: [...stream.snapshot()],
      message: createAssistantMessage({
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        content: [
          { type: 'reasoning', text: reasoning },
          { type: 'text', text },
          ...tool ? [{ type: 'tool-call' as const, id: callId, name: 'synthetic_tool', arguments: args }] : [],
        ],
      }),
      usage: { inputTokens: 4000, outputTokens: 800 },
    }, { surfaceOp: 'append' })
    if (tool) {
      const call = session.append('tool/call', { turn, step: 1, callId, name: 'synthetic_tool', arguments: args })
      session.append('tool/result', { turn, step: 1, message: createToolResultMessage({
        callId, isError: false, content: [{ type: 'text', text: 'Synthetic tool output line.\n'.repeat(160) }],
      }) }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    }
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return [JSON.stringify({ type: 'session', version: SESSION_FORMAT_VERSION, id: '{{sessionId}}', createdAt: 1700000000000, cwd: '{{cwd}}', isSeeded: false, delegationDepth: 0 }), ...session.snapshotEvents().map(event => JSON.stringify(event)), ''].join('\n')
}

/**
 * A 16 KiB TypeScript reply delivered in 256 equal increments. The later comment
 * is visible before the remainder of the fence and triggers the in-stream input probe.
 * @returns assistant deltas, the input checkpoint, and the verbatim code expected in Chat.
 */
export function syntheticCodeReply(): { deltas: string[]; inputMarker: string; selectionMarker: string; code: string } {
  const size = 16_384
  const deltaSize = 64
  const opening = '```ts\n'
  const closing = '\n```\n\n' + DONE
  const bodySize = size - opening.length - closing.length
  const inputMarker = 'SYNTHETIC_REPLY_MIDDLE'
  let body = '// ' + FIRST + '\n'
  let marked = false
  let selectionMarker = ''
  for (let index = 0; ; index++) {
    const entry = 'export function formatEntry' + String(index) + '(id: string): string {\n'
      + '  const label = id.trim()\n  return label.length ? label : "unnamed"\n}\n'
    if (body.length + entry.length + 5 > bodySize) break
    body += entry
    if (selectionMarker === '' && body.length >= 14_000) selectionMarker = 'formatEntry' + String(index)
    if (body.length >= 12_000 && !marked) {
      body += '// ' + inputMarker + '\n'
      marked = true
    }
  }
  const code = body + '//' + '.'.repeat(bodySize - body.length - 2)
  const text = opening + code + closing
  return { code, inputMarker, selectionMarker, deltas: Array.from({ length: size / deltaSize }, (_, index) =>
    text.slice(index * deltaSize, (index + 1) * deltaSize)) }
}

/** Create one paced response; replay owns delays outside the browser.
 * @param increments - Text deltas for the reply, or the short prose continuation when omitted.
 * @returns Stream chunks ending in a visible completion marker.
 */
export function syntheticReply(increments?: readonly string[]): StreamChunk[] {
  const deltas = increments ?? Array.from({ length: DELTAS }, (_, i) => i === 0 ? FIRST + ' ' : i === DELTAS - 1 ? DONE : 'Synthetic response ' + String(i) + '. ')
  return [{ type: 'block-start', index: 0, blockType: 'text' }, ...deltas.map(text => ({ type: 'text-delta' as const, index: 0, text })), { type: 'block-end', index: 0, block: { type: 'text', text: deltas.join('') } }, { type: 'usage', usage: { inputTokens: 4000, outputTokens: 800 } }, { type: 'finish', reason: { kind: 'stop' } }]
}
