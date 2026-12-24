---
description: "English | 中文"
kind: "package-group"
---

# client/ — web GUI 浏览器端

[English](README.md) | 中文

dsh web GUI 的浏览器侧：shell 启动、浏览器与宿主通信、共享 UI 服务和功能插件。编写规则见 [AGENTS.md](AGENTS.md)；宿主半侧是 [`host/`](../host/README.zh.md)。除 `test-runtime` 外，均为名为 `@deepseek-ai/dsh-client-<name>` 的**产品**包。

| 包 | 目的 |
|---|---|
| [`web/`](web/README.zh.md) | 从客户端条目图启动浏览器 shell。 |
| [`ui-renderer/`](ui-renderer/README.zh.md) | 将 slot 数据绑定到 React，并在客户端启动稳定后挂载组装完成的应用。 |
| [`modules/`](modules/README.zh.md) | 加载浏览器侧客户端模块。 |
| [`connection/`](connection/README.zh.md) | 维护浏览器与宿主之间的 RPC 通信和事件传递。 |
| [`runtime/`](runtime/README.zh.md) | 为会话、工作区和 UI 组合提供共享客户端服务。 |
| [`userdoc-upload/`](userdoc-upload/README.zh.md) | 提供文档界面共用的浏览器可续传上传器。 |
| [`hmr/`](hmr/README.zh.md) | 在开发期间刷新客户端插件。 |
| [`locale/`](locale/README.zh.md) | 提供本地化偏好与消息词典。 |
| [`test-runtime/`](../test-support/client-runtime/README.zh.md) | 为客户端功能包提供共享的仓库测试支持。 |
| [`ui-slots/`](ui-slots/README.zh.md) | 定义类型化扩展 Slots 与可复用 Component Factory。 |
| [`ui-theme/`](ui-theme/README.zh.md) | 应用所选颜色主题。 |
| [`ui-primitives/`](ui-primitives/README.zh.md) | 提供共享 React 控件、图标和内容渲染器。 |
| [`ui-attachment/`](ui-attachment/README.zh.md) | 注册输入框与消息图片的附件呈现。 |
| [`ui-layout/`](ui-layout/README.zh.md) | 排列应用的主要区域。 |
| [`ui-sidebar/`](ui-sidebar/README.zh.md) | 展示工作区与会话导航。 |
| [`ui-brand-official/`](ui-brand-official/README.zh.md) | 使用官方名称和标记填充通用浏览器品牌 slot。 |
| [`ui-workspace/`](ui-workspace/README.zh.md) | 提供工作区选择与创建界面。 |
| [`ui-conversation/`](ui-conversation/README.zh.md) | 展示当前对话及其输入界面。 |
| [`ui-thread-messaging/`](ui-thread-messaging/README.zh.md) | 管理跨对话协作的账户权限。 |
| [`ui-tool/`](ui-tool/README.zh.md) | 编排工具调用树和按工具键控的视图。 |
| [`ui-workflow-run/`](ui-workflow-run/README.zh.md) | 把持久工作流运行回放为 Chat 嵌套折叠项，并只为实时子 Session 提供导航。 |
| [`ui-compaction-threshold/`](ui-compaction-threshold/README.zh.md) | 在上下文面板中加入自动压缩位置滑动条。 |
| [`ui-goal/`](ui-goal/README.zh.md) | 展示和管理当前目标。 |
| [`ui-image-generation/`](ui-image-generation/README.zh.md) | 在对话中展示生成的图片，并编辑生图模型的选择。 |
| [`ui-trajectory/`](ui-trajectory/README.zh.md) | 提供 agent（智能体）活动的其他视图。 |
| [`ui-commands/`](ui-commands/README.zh.md) | 提供会话感知的命令发现与分发。 |
| [`ui-input-trigger/`](ui-input-trigger/README.zh.md) | 协调内联命令和引用建议。 |
| [`ui-skill/`](ui-skill/README.zh.md) | 向内联建议添加 skill（技能）引用。 |
| [`ui-reference/`](ui-reference/README.zh.md) | 统一的 Web `@file` / `@session` 引用 source。 |
| [`ui-subagent/`](ui-subagent/README.zh.md) | 提供 subagent（子 agent）导航、子级 transcript（文本记录）的状态和内联引用。 |
| [`ui-jobs/`](ui-jobs/README.zh.md) | 在会话标题栏列出当前会话的后台任务。 |
| [`ui-schedule/`](ui-schedule/README.zh.md) | Schedule overlay 启用后，在会话标题栏显示活动提醒。 |
| [`ui-model-selection/`](ui-model-selection/README.zh.md) | 在对话界面中提供模型选择。 |
| [`ui-permission-presets/`](ui-permission-presets/README.zh.md) | 配置默认权限并切换当前会话的访问模式。 |
| [`ui-plan/`](ui-plan/README.zh.md) | 展示生效中的 plan mode 状态及其退出控件。 |
| [`ui-settings-plugins/`](ui-settings-plugins/README.zh.md) | 拥有“插件”设置分区、它的标签页扩展点，以及可配置的宿主平面插件卡片。 |
| [`ui-user-questions/`](ui-user-questions/README.zh.md) | 展示 agent 请求的交互式问题。 |
| [`ui-agent-preset/`](ui-agent-preset/README.zh.md) | 选择会话的 agent 预设，并编写预设组合。 |
| [`ui-settings/`](ui-settings/README.zh.md) | 承载设置界面及其扩展区域。 |
| [`ui-settings-general/`](ui-settings-general/README.zh.md) | 提供常规设置分区。 |
| [`ui-settings-models/`](ui-settings-models/README.zh.md) | 提供模型提供方配置与 DeepSeek 配置引导。 |

每个子文档负责自身的约定和详细行为。[slot 系统标准](../../.agents/notes/implemented/architecture/2026-07-22-slot-type-chain-implementation.zh.md)与 [Web 客户端架构 Agent Note](../../.agents/notes/implemented/architecture/2026-07-19-gui-web-client-architecture.zh.md)负责跨包组合与加载决策。

子系统参考是 [client-modules.md](../../docs/subsystems/client-modules.zh.md)；[slot 系统标准](../../.agents/notes/implemented/architecture/2026-07-22-slot-type-chain-implementation.zh.md)是权威 slot 模型，[web 客户端架构 Agent Note](../../.agents/notes/implemented/architecture/2026-07-19-gui-web-client-architecture.zh.md)拥有加载链与对象层。

## Bundle 输出

共享 [Client 构建预设](tsdown.client.ts)会移除动态 `client.js` 入口及其惰性 chunk 的空白和普通文档注释，并关闭语义压缩与标识符改名。函数和类名、模块表请求、许可证声明以及包含原始源码的 source map 均保留。包检查通过预设标记识别静态链接，支持含禁用项的嵌套插件列表。Node 和静态链接库产物继续使用各自的构建设置。[构建分层决策](../../.agents/notes/implemented/architecture/2026-08-15-client-shells-and-dynamic-packages.zh.md)解释了这一适用范围。

CSS Modules 作用域和样式注入键由包 id 与样式表在 `src/` 下的路径组成；`src/` 之外使用文件名。相同源码树在不同检出目录中产出相同样式，物理文件仍是监听依赖。CSS Modules 本地和全局组合都会保留每个类名。静态包的每轮构建各输出一次样式表，只改样式时也会更新。两种构建都监听包清单，并在下次构建时重新读取各自的依赖列表。[样式表标识决策](../../.agents/notes/implemented/bug-fix/2026-10-15-client-css-injector-dedup-key.zh.md)说明了包隔离和同名文件的处理。

## 概述

`client/` 组提供 dsh web GUI 的浏览器体验，包括对话、导航、设置、批准、文件访问及其他交互功能。添加浏览器中可见的行为时，请选择本系列中的包；服务端页面交付与宿主集成则使用 [`host/`](../host/README.zh.md)。本系列同时涵盖共享浏览器基础与专门的 UI 功能，各子包 README 拥有其配置与行为说明。编写规则见 [AGENTS.md](AGENTS.md)，下方相关文档解释跨包组合方式。
