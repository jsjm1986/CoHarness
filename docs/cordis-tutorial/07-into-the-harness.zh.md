# 7. 进入 harness

[English](07-into-the-harness.md) | 中文

本章会向 harness 的 `tools` 服务注册一个可由模型调用的工具，通过 harness 工具流水线执行它，并观察结果事件。整个示例无需密钥，也不会调用模型。

## 工具插件

下面的 `greet-tool` 插件用 `defineTool` 声明参数和返回值。模型可以看到参数的 JSON Schema，工具执行前会校验传入的参数。`output.render` 把返回值转换为工具结果内容。

如[第 3 章](03-services.zh.md)所述，`inject: ['tools']` 让插件等待工具注册表就绪。`ctx.tools.register(...)` 绑定注册项的[生命周期](02-lifecycle-and-effects.zh.md)，卸载插件时会注销工具。

## 观察插件

独立的 `tool-logger` 插件监听 `tools/result`，输出每次调用的工具名和文本结果。导入 `defineTool` 时，TypeScript 也会加载该包的事件类型声明。

## 组合并运行

在 `tmp/cordis-tutorial` 中新建 `demo.ts`。独立示例需要在当前作用域注册一个执行器。依次等待原生执行器、结果监听器和工具注册完成，再用 `ToolCallId` 标识一次模拟调用。已有执行器的基础组合只需加载工具和监听器。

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

在 `cordis.yml` 中加载服务和示例插件。

```yaml
- name: '@deepseek-ai/dsh-system-prompt'
- name: '@deepseek-ai/dsh-tools'
- name: './demo.ts'
```

`@deepseek-ai/dsh-tools` 会注入 `systemPrompt` 服务，因为工具需要向系统提示词贡献 schema，所以组合中也要列出该服务的提供方。缺少提供方时，工具插件会像[第 6 章](06-composition-and-hmr.zh.md)所述那样保持 PENDING。

```sh
node --import tsx ../../vendor/cordis/bin.js
```

```
[tool-logger] greet -> Hello, Cordis!
tool replied: [{"type":"text","text":"Hello, Cordis!"}]
```

logger 会先触发：`tools/result` 在结果物化过程中发出，发生在 `execute` 向调用方返回的 promise 兑现之前。两个插件都不知道另一个插件存在，它们由注册表服务和事件连接。

## 从这里走向完整 agent（智能体）

真实 agent 就是这套组合再加上更多插件：LLM（大语言模型）适配器、agent loop（智能体循环）、持久化和运行入口。对照 [examples/headless-agent/cordis.yml](../../examples/headless-agent/cordis.yml)，你现在已经可以读懂其中每个配置项。将 `greet-tool.ts` 加入该文件的副本即可。

后续可以阅读：

- [构建工具](../user/develop/basic/tool.zh.md)：深入了解 `defineTool`，包括呈现和更丰富的 schema。
- [三层能力设计](../user/develop/practice/index.zh.md)：harness 如何组织可替换能力。
- [子系统页面](../subsystems/core.zh.md)上生成的 `cordis-surface` 区块：可以注入和监听的所有内容，各在其所属页面上。
- [架构](../architecture.zh.md)：这些插件所处的系统地图。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
