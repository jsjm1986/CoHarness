/**
 * The globally named `send_message` and `interrupt_agent` tools plus the
 * `subagent:identity` prompt context: thin model-facing adapters over
 * `ctx.subagents.sendMessage()`, `ctx.subagents.resolveName()`, and
 * `ctx.subagents.interrupt()`. They perform no lifecycle routing of their own —
 * residency, cold resume, and interrupt authorization belong to the subagent
 * service — and they live apart from the provider-bound
 * `@deepseek-ai/dsh-tool-subagent` instances so multiple delegation tools share
 * one control API.
 * @module @deepseek-ai/dsh-tool-subagent-control
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { ROOT_AGENT_NAME, SubagentError } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { markAdjacentAgentSendMessageTool } from '@deepseek-ai/dsh-subagent/internal'

/** Explicit external addresses extend send_message without widening subagent-tree access. */
export interface ChatRoute {
  readonly guidance: string
  /**
   * Register the companion waiting tool in the same preset as send_message.
   * @param scope - agent tool scope.
   */
  install(scope: Context): void
  /**
   * Submit a task or return its result to a verified sender.
   * @param address - explicit chat address from the tool call.
   * @param message - message body to deliver.
   * @param exec - authorized execution, including the calling agent and cancellation.
   * @returns stable delivery identifier.
   */
  send(address: string, message: string, exec: ToolRunContext): Promise<string>
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Resolve the optional chat transport used by the standard send_message tool.
     * @mode bail
     */
    'subagent/chat-route'(): ChatRoute | undefined
  }
}

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents', 'agents', 'systemPrompt']

/**
 * Register the `send_message` and `interrupt_agent` tools and the agent
 * identity prompt context.
 * @param ctx - context carrying the tool registry, subagent service, live
 *   Agent registry, and prompt assembly.
 */
export function apply(ctx: Context): void {
  const sendMessage = markAdjacentAgentSendMessageTool(defineTool({
    name: 'send_message',
    description:
      'Send a message to an agent. A working agent receives it at its next step; an idle agent starts a new turn with it. '
      + 'This call returns no answer from the agent — only confirmation that the message was delivered. '
      + 'A failure means the message was NOT delivered.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name or session ID of another agent in your subagent tree.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the agent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `message delivered to agent ${args.agent}`,
      }],
    },
    async execute(args, exec) {
      const sender = exec.agent
      if (!sender) {
        throw new Error('send_message requires a calling agent (exec.agent was undefined)')
      }
      if (args.agent.startsWith('chat:') || args.agent.startsWith('queue:') || args.agent.startsWith('reply:')) {
        const route = ctx.bail('subagent/chat-route')
        if (route) return { messageId: await route.send(args.agent, args.message, exec) }
      }
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      const targetId = await ctx.subagents.resolveName(sender, args.agent, exec.signal)
      const messageId = await ctx.subagents.sendMessage(
        sender,
        targetId,
        message,
        { signal: exec.signal },
      )
      return { messageId }
    },
  }))
  ctx.tools.register(sendMessage)
  ctx.bail('subagent/chat-route')?.install(ctx)

  ctx.systemPrompt.context({
    name: 'subagent:identity',
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    required: true,
    interpolate: false,
    text: ({ agent, scope, toolSet }) => {
      if (agent === undefined) return ''
      try {
        const names = ctx.subagents.namesOf(agent)
        let identity = names.parent === undefined
          ? `You are the root agent. Your name is ${JSON.stringify(names.self)}.`
          : `You are a subagent delegated by agent ${JSON.stringify(names.parent)}.\n`
            + `Your name is ${JSON.stringify(names.self)}.\n`
            + `The root agent of your collaboration tree is ${JSON.stringify(ROOT_AGENT_NAME)}.`
        const guidance: string[] = []
        if (ctx.tools.getBinding(sendMessage.name, scope, toolSet) === sendMessage) {
          guidance.push('To message other agents, use send_message({ agent: "<agent-name>", message: "..." }).')
          if (names.parent === undefined) {
            const route = ctx.bail('subagent/chat-route')
            if (route) guidance.push(route.guidance)
          }
        }
        // list_agents lives in a sibling plugin, so availability checks key by name.
        if (ctx.tools.getBinding('list_agents', scope, toolSet) !== undefined) {
          guidance.push('Use list_agents({}) to find your collaborator agents and their names.')
        }
        if (guidance.length > 0) identity += '\n\n' + guidance.join('\n')
        return identity
      } catch (error: unknown) {
        if (!(error instanceof SubagentError) || error.code !== 'UNAUTHORIZED') throw error
        return `Your agent id is ${JSON.stringify(agent.id)}. Your subagent tree root is unavailable. `
          + 'Continue independent work; subagent discovery and messaging require an active root.'
      }
    },
  })

  ctx.tools.register(defineTool({
    name: 'interrupt_agent',
    description:
      'Request cancellation of a background agent\'s current turn by its name. The target may be your '
      + 'direct child or a deeper agent created under you. Only the current turn stops: messages already '
      + 'queued for the agent stay parked until a later send_message, agents it started keep running, and '
      + 'the agent itself stays available for follow-ups. This call returns as soon as the stop request is '
      + 'accepted, so the target may keep running briefly; interrupting an agent that already finished is '
      + 'an accepted no-op.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name of an agent created under you: your direct child or a deeper descendant.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `interrupt requested for agent ${args.agent}`,
      }],
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new Error('interrupt_agent requires a calling agent (exec.agent was undefined)')
      }
      const targetId = await ctx.subagents.resolveName(caller, args.agent, exec.signal)
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      ctx.subagents.interrupt(targetId, { kind: 'ancestor', agent: caller })
      return { accepted: true }
    },
  }))
}
