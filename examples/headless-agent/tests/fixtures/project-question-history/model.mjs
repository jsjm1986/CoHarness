/** Read the decision-related events captured from the PostgreSQL Loader scenario through an SDK Session reader. */
import { readFile } from 'node:fs/promises'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const inject = ['llm', 'sessions', 'sessionPersistence']

/** Seed the original completed Session before the SDK transport admits a new turn. */
export async function apply(ctx) {
  const id = SessionId('project-question-history')
  const storage = ctx.sessionPersistence
  if (await storage.stat(id) === undefined) {
    const events = (await readFile(new URL('events.jsonl', import.meta.url), 'utf8')).trimEnd().split('\n').map(row => JSON.parse(row))
    const writer = await storage.create({ version: SESSION_FORMAT_VERSION, id, createdAt: 1000, cwd: process.cwd(),
      isSeeded: false, delegationDepth: 0 })
    try { await writer.append(events) } finally { await writer.close() }
  }
  class Model extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 32000 }, defaultMaxTokens: 256 }
    }
    async *stream(options, dispatchRequest) {
      await dispatchRequest(async () => {})
      const events = ctx.sessions.get(options.sessionId).snapshotEvents()
      const question = events.find(event => event.type === 'project-question/opened')
      const link = events.find(event => event.type === 'project-question/continuation')
      const adopted = events[link.data.adoptedEventSeq]
      const source = adopted.data.source
      const visible = options.messages.filter(message => message.role === 'user'
        && message.content.some(block => block.type === 'text' && block.text.includes('answer_to_pending_question')))
      const answer = JSON.parse(visible[0].content.find(block => block.type === 'text' && block.text.includes('answer_to_pending_question')).text)
      const result = { visibleAnswers: visible.length, answer: answer.answers[0].custom, author: answer.answeredBy.displayName,
        sameParticipant: source.participant.userId === answer.answeredBy.userId, version: source.projectDecision.version,
        sameDecision: question.data.decisionId === source.projectDecision.id && link.data.decisionId === source.projectDecision.id
          && link.data.version === source.projectDecision.version && question.data.callId === answer.callId,
        signedInput: source.gatewayExecutionInput === adopted.data.id,
        continuedTurn: link.data.turn, newPrompt: options.messages.some(message => message.role === 'user'
          && message.content.some(block => block.type === 'text' && block.text === 'Read the adopted decision.')) }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(result) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['project-history'], new Model()))
  ctx.provide('projectHistoryReady', true)
}
