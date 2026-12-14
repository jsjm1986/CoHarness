# 7. Into the harness

English | [中文](07-into-the-harness.zh.md)

This chapter registers a model-callable tool with the harness's `tools` service, executes it through the harness tool pipeline, and observes the result event. It remains keyless and does not call a model.

## A tool plugin

The `greet-tool` plugin uses `defineTool` to declare arguments and a return value. The model sees the JSON Schema for the arguments. The harness validates them before calling the tool, then uses `output.render` to turn the return value into tool result content.

As in [chapter 3](03-services.md), `inject: ['tools']` makes the plugin wait for the tool registry. The registration follows the [plugin lifecycle](02-lifecycle-and-effects.md), so unloading the plugin unregisters the tool.

## An observer plugin

The independent `tool-logger` plugin listens for `tools/result` and prints the tool name and text result for each call. Importing `defineTool` also brings the package’s event declarations into scope.

## Compose and run

Create `demo.ts` in `tmp/cordis-tutorial`. The standalone example needs an executor in the current scope. Wait for the native executor, result listener and tool to register before issuing a simulated call identified by `ToolCallId`. In a base composition that already has an executor, load only the tool and listener.

```ts
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import * as native from '@deepseek-ai/dsh-tool-executor-native'
import { defineTool } from '@deepseek-ai/dsh-tools'

const greet = {
  name: 'greet-tool',
  inject: ['tools'],
  apply(ctx: Context) {
    ctx.tools.register(defineTool({
      name: 'greet',
      description: 'Greet the named person.',
      parameters: {
        name: { type: 'string', required: true, description: 'Who to greet' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        return `Hello, ${args.name}!`
      },
    }))
  },
}

const logger = {
  name: 'tool-logger',
  inject: ['tools'],
  apply(ctx: Context) {
    ctx.on('tools/result', (exec, result) => {
      const text = result.content
        .map(block => (block.type === 'text' ? block.text : ''))
        .join('')
      console.log(`[tool-logger] ${exec.name} -> ${text}`)
    })
  },
}

export const inject = ['tools']

export async function apply(ctx: Context) {
  await ctx.plugin(native).await()
  await ctx.plugin(logger).await()
  await ctx.plugin(greet).await()

  const result = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: ToolCallId('demo-1'),
      name: 'greet',
      arguments: JSON.stringify({ name: 'Cordis' }),
    }],
    signal: new AbortController().signal,
  })
  console.log('tool replied:', JSON.stringify(result.results[0]?.result.content))
}
```

Load the services and demo plugin in `cordis.yml`.

```yaml
- name: '@deepseek-ai/dsh-system-prompt'
- name: '@deepseek-ai/dsh-tools'
- name: './demo.ts'
```

`@deepseek-ai/dsh-tools` injects the `systemPrompt` service because tools contribute schemas to the system prompt, so the composition lists its provider too. Without it, the tools plugin remains PENDING as described in [chapter 6](06-composition-and-hmr.md).

```sh
node --import tsx ../../vendor/cordis/bin.js
```

```
[tool-logger] greet -> Hello, Cordis!
tool replied: [{"type":"text","text":"Hello, Cordis!"}]
```

The logger fired first: `tools/result` is emitted as part of result materialization, before `execute`'s promise resolves to the caller. Neither of your plugins knows the other exists — the registry service and the event connect them.

## From here to a full agent

A real agent is this composition plus more plugins: an LLM adapter, the agent loop, persistence, an entry point. Compare [examples/headless-agent/cordis.yml](../../examples/headless-agent/cordis.yml) — you can read every entry in it now. Add your `greet-tool.ts` to a copy of that file.

Where to go next:

- [Build a tool](../user/develop/basic/tool.md) — more of `defineTool`, including presentation and richer schemas.
- [Three-layer capability design](../user/develop/practice/index.md) — how the harness structures replaceable capabilities.
- The generated `cordis-surface` regions on the [subsystem pages](../subsystems/core.md) — everything you can inject and listen to, each on its owning page.
- [Architecture](../architecture.md) — the system map these plugins live in.

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
