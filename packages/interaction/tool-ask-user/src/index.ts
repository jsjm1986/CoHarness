/**
 * Model-facing Consumer of the `ctx.userQuestions` capability seam.
 * The tool pauses until a UI provider returns a human answer, then feeds that
 * answer back into the agent loop as an ordinary tool result.
 *
 * @module @deepseek-ai/dsh-tool-ask-user
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { registerTimedAskUser, skippedAnswerGuidance } from './timed.ts'
import '@deepseek-ai/dsh-user-questions'

/** Cordis row selecting the tool schema and its default foreground wait. */
export interface Config {
  /** Tool definition selected by this Cordis row. Defaults to the blocking legacy tool. */
  mode?: 'legacy' | 'timed'
  /** Foreground wait before automatic continuation. Defaults to 120 seconds. */
  timeout?: number
}

export const Config: z<Config> = z.object({
  mode: z.union(['legacy', 'timed']).default('legacy'),
  timeout: z.union([-1, z.number().step(1).min(1).max(2_147_483)]).default(120),
})

export const name = 'tool-ask-user'
export const inject = ['tools', 'userQuestions']

const description = 'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. '
  + skippedAnswerGuidance

const parameters = {
  questions: {
    type: 'array',
    required: true,
    description: 'Questions to ask the user before continuing.',
    items: {
      type: 'object',
      additionalProperties: true,
      properties: {
        id: { type: 'string', required: true, description: 'Stable id for this question; echoed in the answer.' },
        question: { type: 'string', required: true, description: 'The specific question to ask the user.' },
        header: {
          type: 'string',
          description: 'Optional short heading for the question, such as "Confirm" or "Choose Mode".',
        },
        options: {
          type: 'array',
          description: 'Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              label: { type: 'string', required: true, description: 'Short user-facing option label.' },
              description: { type: 'string', description: 'One sentence explaining the tradeoff or impact.' },
            },
          },
        },
        multi_select: {
          type: 'boolean',
          description: 'Whether the user may select more than one option. Defaults to false.',
        },
      },
    },
  },
} as const

export function apply(ctx: Context, config: Config = {}): void {
  let project = ctx.get('projectQuestionsGateway')?.acceptNewQuestions === true
  let unregister = registerQuestionTool(ctx, config, project)
  let active = true
  ctx.effect(() => () => { active = false })
  ctx.on('internal/service', (name) => {
    if (name !== 'projectQuestionsGateway') return
    // Cordis publishes a Service from its base constructor, before its policy fields are initialized.
    queueMicrotask(() => {
      if (!active) return
      const enabled = ctx.get('projectQuestionsGateway')?.acceptNewQuestions === true
      if (enabled === project) return
      unregister()
      unregister = registerQuestionTool(ctx, config, enabled)
      project = enabled
    })
  })
}

function registerQuestionTool(ctx: Context, config: Config, project: boolean): () => void {
  if (project) {
    return ctx.tools.register(defineTool({
      name: 'ask_user_question',
      description: 'Ask project members for a business decision when work depends on their answer. Work waits until an authorized member’s answer is adopted. A question never grants tool permission.',
      parameters,
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          pending: { type: 'boolean', required: true },
          decisionId: { type: 'string', required: true },
          callId: { type: 'string', required: true },
        } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const result = await ctx.userQuestions.openProjectQuestion(exec.agent, exec.callId, args.questions.map(question => ({
          id: question.id, question: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          ...(question.options === undefined ? {} : { options: question.options }),
          ...(question.multi_select === undefined ? {} : { multiSelect: question.multi_select }),
        })), exec.signal)
        exec.concludeTurn()
        return result
      },
    }))
  }
  if (config.mode === 'timed') return registerTimedAskUser(ctx, config.timeout)
  return ctx.tools.register(defineTool({
    name: 'ask_user_question',
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          answers: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                selected: { type: 'array', required: true, items: { type: 'string' } },
                custom: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const result = await ctx.userQuestions.ask({
        questions: args.questions.map(question => ({
          id: question.id,
          question: question.question,
          ...question.header !== undefined ? { header: question.header } : {},
          ...question.options !== undefined ? { options: question.options } : {},
          ...question.multi_select !== undefined ? { multiSelect: question.multi_select } : {},
        })),
        ...exec.agent !== undefined ? { agent: exec.agent } : {},
        signal: exec.signal,
      })
      return {
        answers: result.answers.map(answer => ({
          id: answer.id,
          selected: [...answer.selected],
          ...answer.custom !== undefined ? { custom: answer.custom } : {},
        })),
      }
    },
  }))
}
