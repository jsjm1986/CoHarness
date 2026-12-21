# DeepSeek Harness 架构

[English](architecture.md) | 中文

改动 `packages/` 下的任何内容之前，请先阅读本文。本文假定你已了解 Cordis；如果尚未了解，请先阅读[入门](cordis-primer.zh.md)或[教程](cordis-tutorial/index.zh.md)。

建议使用 agent（智能体）探索代码库并理解其架构。

## Cordis

[Cordis](cordis-primer.zh.md) 是 dsh 底层的框架：插件向共享上下文贡献服务、类型化事件和可逆的副作用。产品的每一部分都是插件，包括模型适配器、工具注册表、会话日志，以及 agent loop（智能体循环）本身，因此每一部分都可以从配置替换。

不存在需要打补丁的特权内核：扩展 dsh 的方式是把插件挂载到其他插件旁边，而各项注册都是副作用，会在其插件卸载时撤销。

## 运行时表面边界

“一切都是插件”适用于可替换的运行时产品能力。启动 Loader、浏览器启动内核、协议与工具库、静态链接的 UI 原子，以及 Python/Native 平台载体仍然是运行时插件树之外的基础设施。`pnpm run verify-plugin-surfaces` 会从包 manifest 和组合文件报告这份分层，不向运行时增加元数据或分发开销。

## Profile 与组合包

运行中的 `dsh` 是一棵插件树，由启动时按序叠加的各层组合而成。

**profile** 是存放在 Harness home 中的具名组装。它列出自己叠放的组合包，存放自己安装的树外插件，并保存用户自己的 `cordis.patch.yml`。`web`、`headless`、`sdk`、`sdk-minimal` 和 `acp` 作为模板随发行版交付。

**组合包**是 Cordis 配置项及其挂载代码的分发格式，因此它插入的内容始终可被其上各层 patch。

两者都在各自的 `package.json` 中通过 `dsh` 字段声明自己：`dsh.profile` 列出一个 profile 的组合包，`dsh.bundle` 指向一个组合包的 patch 文件。

[`dsh-base`](../packages/bundle/base/README.zh.md) 是 `web`、`headless`、`sdk` 与 `acp` profile 的共享第一层：模型适配器、工具、持久化、沙箱与审批策略、设置、凭据、遥测。[`dsh-web-app`](../packages/bundle/web-app/README.zh.md) 增加浏览器应用，[`dsh-headless`](../packages/bundle/headless/README.zh.md) 增加不带服务器的一次性运行器，[`dsh-sdk-app`](../packages/bundle/sdk-app/README.zh.md) 增加 SDK JSON-RPC 服务器，[`dsh-acp-app`](../packages/bundle/acp-app/README.zh.md) 增加仅用于自动化的 ACP 服务器。[`dsh-sdk-minimal`](../packages/bundle/sdk-minimal/README.zh.md) 是刻意保留的例外：一个组合包拥有完整的显式 SDK 配置树，不应用 `dsh-base`。

各层按此顺序应用在空条目列表之上：先按 profile 列出的顺序应用每个组合包，然后是 profile 的 `cordis.patch.yml`，然后是 home 级的那份，最后是任意 `--patch` overlay。一条 patch 按 id 定位某个条目并替换其整个 config，或插入新条目。

要查看你的机器实际启动的配置树：

```sh
dsh --profile web --dump-config
```

它打印出的任何条目，都可以由你自己的 patch 替换。

组装机制见 [app-boot](../packages/boot/app-boot/README.zh.md#profiles)；配置字段见生成的[配置目录](config-catalog.zh.md)。

## 应用启动

受支持的 Node 应用通过具名 `dsh` profile 启动。随附 profile 为 `web`、`headless`、`sdk`、`sdk-minimal` 和 `acp`，可通过 `dsh --profile <name>` 或 `dsh <name>` 选择。`plugin` 表示管理命令；同名 profile 必须用 `--profile plugin` 选择。TypeScript SDK 会解析其同版本 `dsh` 依赖并选择 `sdk`；自定义插件组合继续由 profile 与有序 patch 文件表达，而不是另一个可执行文件或内联应用树。`sdk-minimal` 是位于同一 launcher 后的仓库自有独立组合包，而不是由调用方提供的 Cordis 配置树。

Vendored CLI、仅用于构建和测试的可执行文件、进程内直接挂载插件以及私有浏览器 WebWorker 预览都不属于 Harness 应用启动器。[`verify-application-entrypoints`](../scripts/verify-application-entrypoints.ts) 将每个包 bin、可执行源码与根 demo 归入显式类别，并拒绝任何绕过 `dsh` 的 Node 应用路径。

Python SDK 遵循相同的应用架构。其运行时 wheel 把普通 `dsh` CLI 打包为 `deepseek-harness-sdk-runtime-<platform>-<arch>`，客户端默认以显式 Harness home 启动 `dsh --profile sdk`。极简示例选择随附的 `sdk-minimal` profile。Python 暴露 profile 选择与有序 patch 文件，而不是完整 Cordis 树；持久外部插件通过 `dsh plugin` 安装。

## 核心包

以下是向 Cordis 树贡献内容的部分核心包。

| 包 | 职责 | `ctx` 键 |
|---|---|---|
| [`core/session`](subsystems/session.zh.md) | 仅追加的 `SessionEvent` 日志和内存存储 | `ctx.sessions` |
| [`core/system-prompt`](subsystems/system-prompt.zh.md) | 提示词片段与工具 schema 的组装 | `ctx.systemPrompt` |
| [`core/tools`](subsystems/tools.zh.md) | 作用域化的工具注册表和带把关的执行流水线 | `ctx.tools` |
| [`core/agent`](subsystems/core.zh.md) | `Agent` 接口、活跃 agent 注册表和 `agent/*` 事件 | `ctx.agents` |
| [`core/agent-loop`](subsystems/core.zh.md) | 实现该接口的默认驱动器 | `ctx.agentLoop` |
| [`core/scope`](subsystems/scope.zh.md) | 按 agent 划分作用域的注册原语 | 库，无 ctx 键 |
| [`llm/llm`](subsystems/llm-streaming.zh.md) | 消息与流式词汇表，以及适配器 seam | `ctx.llm` |

<a id="events"></a>

## 事件

事件就是扩展点，而选对事件域是大多数改动的第一个决定。

- **会话事件**是追加到日志并通过 `session/event` 广播的持久事实。当某个事实必须在重新加载后仍然存在时，使用它。
- **Agent 事件**（`agent/*`）携带活跃 `Agent`：inbox、步骤、状态、请求、验证、续跑。要观察或拦截进行中的工作时，使用它。
- **能力事件**无需导入循环即可向某个 seam（`fs/*`、`tools/*`、`telemetry/*`）附加策略和适配器。

[事件映射](event-producer-consumer.zh.md)列出每个事件的生产方与消费方。

<a id="turn-flow"></a>

## 轮次流程

一个**步骤**是一次模型请求加上它调用的工具。一个**轮次**包含零个或多个步骤：它在领取首条输入之前打开，并在不再欠下任何工作时关闭。

Agent 驱动器在开始处理轮次前进入 `agent/background` waterfall。上下文提供方可在调用 `next()` 时清除自己的请求状态。受管插件依据已准入输入或持久执行范围授权后台工作。

```text
turn/start
  -> agent/before-inbox-claim          park | history | ordinary claim
     first step with neither a pending wake nor history admission -> close the turn
  claim next-step input plus one queued message
  assemble prompt sections + tool schemas
  -> agent/pre-step                   reject | enter(messages)
     reject, or a first enter rewritten empty -> close the turn with no step
     step/start
     append entered messages as user/message
     derive model history from the log
     agent/request -> llm/stream -> assistant/chunk* -> assistant/message
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result*
     step/end
     tools owe another request, or next-step input arrived -> claim -> next step
  -> agent/turn-stopping
turn/end
```

`turn/*`、`step/*`、`user/message`、`assistant/*` 和 `tool/*` 是持久会话事件；其余是分属三个事件域的实时扩展点。`agent/pre-step`、`agent/request`、`llm/stream` 和三个 `tools/*` 事件是 waterfall（瀑布式事件），其监听器必须调用 `next()` 才能委托下去；`agent/turn-stopping` 是 serial 事件，没有 `next()`。

发起请求前，`system/message` 会记录生效的指令。对于含 `source.sections` 的提示词，循环用空行连接各文本块，再与当前渲染结果比较。文本相同时保留原事件和请求序列。会话在追加和重放时都会校验分区索引和文本块。对于没有标注来源的旧提示词，循环会重新确定各分区的归属。

每个 LLM 服务持有自己的[循环请求归属](../packages/llm/llm/README.zh.md#understand-the-implementation)。外部编排适配器对外层步骤使用 `llm/orchestration`。轮次内的每个实际模型请求分别经过模型 waterfall、授权、容量准入与用量归属；[LLM 流式子系统](subsystems/llm-streaming.zh.md)定义注册类型。

恢复准入由根组合持有：Agent 注册表和默认驱动器在加载 Preset、构造 Agent 或消费 inbox 前拒绝历史身份。只读历史不需要 Agent。[Agent 服务](../packages/core/agent/README.zh.md#create-or-resume-an-agent)定义该扩展点；[恢复组合](../packages/boot/app-boot/README.zh.md)控制哪些插件可以挂载。

配置指定 Session ID 时，只等待正在卸载的同一实例。仍在使用的标识会触发启动失败。收紧 inbox 限额后，即使恢复的积压消息仍超限，驱动器也能继续领取或移除消息。

输入通过同一个 inbox 到达驱动器。有些消息会立即唤醒它，注入的上下文则等待其他消息唤醒驱动器。等待后台输出的工具可以读取带唤醒意图的待处理用户输入。结束等待时，后台任务继续运行。

助手消息中断后，保留下来的文本与推理按流顺序携带相应的重放元数据。

同步的 `agent/before-inbox-claim` 扩展点可以保留收件箱并暂停当前步骤，也可以根据已提交的会话历史进入该步骤。项目决定的专属轮次使用已提交历史，普通输入仍留在队列中。普通首步的唤醒输入如果已被移除，本轮会在领取上下文和运行步骤前插件之前结束。后台上下文由下一条唤醒输入领取。从两个队列领取输入时，两次移除一起提交。若首批消息无法写入历史，驱动器立即归还已领取的输入，写入中断时则在恢复会话时归还。

步骤准备失败或取消时要求保留收件箱，驱动器会归还已领取的输入。若 `agent/pre-step` 明确拒绝，驱动器仍会消费这批输入并结束未进入步骤的轮次。步骤准入后，重试沿用提示词来源、变量、路由和工具选择。每次请求准入都会刷新运行时上下文，并将指令变化写入会话。

详情见[时序图](agent-lifecycle.zh.md)、[工具流水线](tool-execution-pipeline.zh.md)和[取消与错误恢复](subsystems/core.zh.md#the-agent-handle)。AgentLoop 发布操作在回滚处理范围内等待串行 `agent/created` 初始化完成；它是唯一的启动初始化事件，setup 与发布通过维护任务暂存唤醒输入，成功后才放行。卸载在 Agent teardown 期间保留所需资源；[agent-loop](../packages/core/agent-loop/README.zh.md#understand-the-implementation)定义顺序。

从首次存储请求开始，`ctx.agentLoop.create()` 和 `ctx.agents.create()` 都受调用插件生命周期约束。恢复 Agent 遵循相同规则。工厂在准备期间预留会话标识，待初始化、同步提交和私有历史写入都成功后才发布会话。会话通知完成后才发布 Agent。若获取句柄期间调用方卸载，工厂释放预留的会话标识，并关闭迟到的写入句柄，不发布该实例。

进程在卸载 profile 前执行计划停止。启动器关闭 Agent 执行准入，在存储提供方仍挂载时等待 AgentLoop 排空作用域内的生产者，并验证 Session 最终持久化结果。[托管启动参考](../apps/cli/reference/README.zh.md#managed-launch)定义监督进程如何收到结果。

永久清理 Session 时保留生命周期所有权：预留阻止新工作，插件可因持有资源而拒绝，确认空闲释放后才进行持久删除。普通取消行为不变。[空闲清理决定](../.agents/notes/implemented/architecture/2026-09-27-idle-session-purge.zh.md)规定执行顺序与失败处理。

## 会话日志

会话日志是模型所见上下文的来源。`deriveMessages()` 从中投影出模型历史，原始 `assistant/chunk` 事件则保证回放和 UI 保真。fork、恢复、transcript（文本记录）、遥测和持久化都派生自该事件流。

**模型可见即已记录。** 每个模型请求都必须能从日志重建。新增模型可见输入需要会话事件。修改现有消息内容的插件注册[纯消息投影](subsystems/session.zh.md#plugin-owned-message-projections)，独立读取器显式传入相同的处理器。 工具变更不依赖能力；[Session 工具历史](../packages/core/session/README.zh.md)提供提供方声明。

[工作目录](subsystems/working-directory.zh.md) 提供用户上下文与执行路径，且不改变原始项目身份、沙箱可写根目录或既有进程目录。

## 能力 seam

一个 **seam** 是一项可替换能力，包含三种角色：声明接口的 **Service Definition**、实现它的 **Service Provider**，以及使用它的 **Consumer**（通常是面向模型的工具）。一个包可以合并承担多个角色，但单一角色本身不是 seam；添加一项能力意味着把三者一并设计（[能力图](capability-seams.zh.md)）。

seam 正是替换一个提供方就能改变整个产品的原因。文件系统与进程提供方共享同一个执行世界，因此把它们指向远程沙箱，也就把 Bash、PTY 和 LSP 一并搬了过去，无需提供方专用 fork。[subagent 提供方](subsystems/subagent.zh.md)在同一个接口之后同样千差万别，从新建一个子 agent，到把一个轮次委派给另一个产品。

[实验性 Agent Teams](subsystems/agent-team.zh.md) 是 `ctx.agentTeams` 上的私有显式启用协作 seam，在可继续 subagent 之上提供持久 roster、任务板和 mailbox。

## 浏览器呈现

Host 通过 `turn/start` 和 `turn/end` 计算[轮次用时](../packages/core/agent-loop/README.zh.md)。浏览器在本地更新用时。历史尾页被截短时可随页提供[只读预览](../packages/host/apiproxy/README.zh.md)，供加载更早消息时阅读。

[客户端运行时](../packages/client/runtime/README.zh.md)保留当前 Session 和显式 staged 集合，共用一条连接及有界历史窗口。[对话插件](../packages/client/ui-conversation/README.zh.md)拥有 Session 渲染权并提供根作用域 viewport 能力；可选的 [Workspace 工作台](../packages/client/ui-workbench/README.zh.md)通过其 slots 组合最多四个面板。账户目录遵循 ACL 过滤，并通过 SessionRuntimePool 按需启动目标运行时，因此每个面板拥有独立 principal、事件流和 scope 资源。面板选择只改变浏览器视图状态，Session 日志、模型请求、sandbox 策略和 Collaboration 授权仍由原有模块负责。

远程 Workspace 文件预览是独立的只读能力：Host ApiProxy 在 Gateway 授权后，经 `ctx.fs` 解析 Session 相对路径；Client runtime 将元数据保存在 `WorkspaceResourceRegistry` 中，并经所属 runtime target 路由每次读取。它不会替代 User Documents，不增加第二套写入协议，也不会在云端 Web 调用 `host.openPath`。

## 新行为的归属位置

新行为附加到已有文档记录的扩展点。改动循环本身时，本映射随之更新。

| 目标 | 机制 |
|---|---|
| 添加模型提供方 | 在 `ctx.llm` 上注册其适配器 |
| 添加面向模型的能力 | 在 `ctx.tools` 上注册；其 schema 加入提示词组装 |
| 让某个会话拥有不同的能力集合 | 组装一个 agent preset；其中的服务行需要 `isolate` realm |
| 添加 shell 执行 | 注册 `ctx.shell` 后端；本地后端通过 `ctx.subprocess` spawn 进程 |
| 添加持久化终端执行 | 注册 `ctx.terminals` 后端和 `dsh-tool-terminal` |
| 添加用户命令 | 在 `ctx.commands` 上注册；它无需模型轮次即可分派 |
| 添加后台工作 | 在 `ctx.jobs` 上注册；`job_*` 工具负责收集或停止 |
| 添加文件系统访问或策略 | 注册 `ctx.fs` 提供方，或监听 `fs/*` 事件 |
| 限制所启动的进程 | 使用 `ctx.sandbox` 后端；消费方在启动进程前包装 argv |
| 拦截请求、工具或轮次 | 使用相应的 `agent/*` 或 `tools/*` 事件；`agent/turn-stopping` 会停止轮次 |
| 添加模型可见上下文 | 调用 `agent.inject()`；它会落到下一次获准的请求中 |
| 添加 UI 或编辑器集成 | 驱动 `ctx.agents` 并从 `session/event` 渲染 |
| 添加 Web Client Chat 节点 | 注册 `ConversationNodeDefinition` + keyed renderer |
| 添加持久会话状态 | 扩展 `SessionEventMap`；从日志渲染和回放 |
| 生成会话标题 | 注册唯一的 `ctx.sessionTitle` 提供方 |
| 管理同会话目标 | 使用 `ctx.goals`；通过 `agent/*` 续跑 |
| 跨会话记忆事实 | 通过 `ctx.memory` 保存条目；memory-context 发布 catalog |
| fork 活跃会话 | `ctx.sessions.fork(source, boundary?, childSessionId?)` |
| 将注册项限定到单个 agent | 使用该 agent 的 `agent.ctx` |

[扩展实操手册](cookbook/extension-cookbook.zh.md)将功能映射到能力，并索引[包](cookbook/adding-a-package.zh.md)、[工具](cookbook/adding-a-tool.zh.md)、[LLM（大语言模型）适配器](cookbook/adding-an-llm-adapter.zh.md)、[Chat 节点](cookbook/adding-a-conversation-node.zh.md)和[设置卡片](cookbook/adding-a-settings-card.zh.md)的分步指南。
