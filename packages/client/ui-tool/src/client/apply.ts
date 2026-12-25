/** Register the Tool call tree, details renderer, and built-in atomic views. */
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { observeUserDocSave, type ClientContext, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ToolCallTree } from './tool/ToolCallTree.tsx'
import { ToolDetails } from './tool/ToolDetails.tsx'
import { bindToolCallArgumentsPartial } from './tool/tool-call-arguments-partial.ts'
import { CONVERSATION_NS as NS } from './locale.ts'
import { askQuestionToolview } from './tool/toolviews/ask-question-row.tsx'
import { bashToolviewSample } from './tool/toolviews/bash-sample.tsx'
import { detailsToolview } from './tool/toolviews/details-row.tsx'
import { fileMutationToolview } from './tool/toolviews/file-mutation-row.tsx'
import { readToolview } from './tool/toolviews/read-row.tsx'
import { readImageToolview } from './tool/toolviews/read-image-row.tsx'
import { searchToolview } from './tool/toolviews/search-row.tsx'
import { todoToolview } from './tool/toolviews/todo-row.tsx'
import { webToolview } from './tool/toolviews/web-row.tsx'

/** Required services: the slot registry and the Host description used for POSIX `~`. */
export const inject = ['slots', 'connection', 'sessions']

/**
 * Mount the whole-Tool renderers and built-in atomic Tool registrations.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const toolInject = (sessionId: SessionId) => {
    const target = ctx.sessions.runtimeTargetFor?.(sessionId)
    const transport = target === undefined ? connection : connection.forTarget?.(target)
    if (transport === undefined) throw new Error('Tool Runtime description is unavailable')
    return { hooks: { hostDescription: transport.hostDescription } }
  }
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'tool-call',
    locale: NS,
    children: {
      'tool.call.toolview': {
        kind: 'keyed',
        scope: 'session',
        inject: { hooks: { toolCallArgumentsPartial: bindToolCallArgumentsPartial } },
      },
    },
    inject: toolInject,
  }, ToolCallTree))

  const canSaveToDocuments = observeUserDocSave(ctx)
  ctx.slots.inject('conversation.details.tool', () => ctx.slots.register({
    name: 'conversation.details.tool',
    locale: NS,
    inject: (sessionId: SessionId) => ({
      hooks: { ...toolInject(sessionId).hooks, canSaveToDocuments },
      saveToDocuments: (source: Parameters<NonNullable<ReturnType<typeof ctx.get<'userDocSave'>>>['open']>[0]) => {
        ctx.get('userDocSave')?.open(source)
      },
    }),
  }, ToolDetails))

  ctx.plugin(bashToolviewSample)
  ctx.plugin(readToolview)
  ctx.plugin(readImageToolview)
  ctx.plugin(fileMutationToolview)
  ctx.plugin(searchToolview)
  ctx.plugin(webToolview)
  ctx.plugin(todoToolview)
  ctx.plugin(detailsToolview)
  ctx.plugin(askQuestionToolview)
}
