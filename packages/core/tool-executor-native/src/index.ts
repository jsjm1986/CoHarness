/** Native execution plugin for the mounting Agent, preset, or deployment scope. @module */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { NativeToolRegistry, projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecutor, ToolModelInput, ToolBatchInput, ToolBatchResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'

/** Executes visible capabilities directly and owns their complete batch settlement. */
export class NativeToolExecutor extends NativeToolRegistry implements ToolExecutor {
  readonly registry = this
  private readonly pipeline: ToolExecutionPipeline

  constructor(ctx: Context, private readonly maxParallel: () => number = () => 10) {
    super()
    this.pipeline = new ToolExecutionPipeline(ctx)
  }

  describe(tools: readonly ToolDefinition[]): ToolModelInput {
    return { schemas: tools.map(definition => projectToolSchema(definition, false)) }
  }

  execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    return executeToolBatch(input, this.pipeline, this.maxParallel)
  }
}

/** Cordis plugin name. */
export const name = 'native-tool-executor'
/** Tool registration and scoped dispatch. */
export const inject = ['tools']

/** Limit direct calls to these names, including those registered by the viewing Agent. */
export interface Config {
  /** Direct tool names to admit. An empty list blocks every direct call. */
  allow?: string[] | undefined
}

/** Omission leaves all capabilities visible. An empty list denies all. */
export const Config: z<Config> = z.object({
  allow: z.union([z.array(z.string().min(1).required()), z.const(undefined)]),
})

/**
 * Select native execution in the mounting scope.
 * @param ctx - context owning this executor's selection and lifetime.
 * @param config - optional list of direct entries to admit.
 */
export function apply(ctx: Context, config?: Config): void {
  const root = new NativeToolRegistry()
  if (config?.allow === undefined) {
    ctx.tools.setRoot(root)
    return
  }
  const allowed = new Set(config.allow)
  ctx.tools.setRoot({
    register: root.register.bind(root),
    include: root.include.bind(root),
    get: (name, scope) => allowed.has(name) ? root.get(name, scope) : undefined,
    getAll: scope => root.getAll(scope).filter(tool => allowed.has(tool.name)),
  })
}
