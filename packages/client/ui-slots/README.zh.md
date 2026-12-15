---
description: "English | 中文"
kind: "package-library"
---

# @deepseek-ai/dsh-client-ui-slots

[English](README.md) | 中文

`SlotCore` 提供两种注册方式。`register` 向已声明的 Slot 注册组件，`registerFactory` 定义可在不同位置复用的组件工厂。本包还定义了 `SlotMap` 的声明合并、组件属性和 Store 类型，以及渲染器的安装约定。本包只引用 React 类型，运行时不依赖 React 或 Cordis。

调用 `register({ name, children?, store?, inject?, ...kind }, Component)` 时，TypeScript 根据 `ComposedProps` 检查组件属性。下表列出五类来源。运行时属性、子 Slot 渲染和工厂渲染构成基础部分。`children` 限定可渲染的子 Slot，并提供运行时规范。声明 `store` 或 `inject` 时才会提供相应的状态或业务属性。此外，链式 Slot 的组件会收到 `matched`，声明 `locale` 的组件会收到翻译函数 `t`。

| share | 类型 | 来源 |
|---|---|---|
| 运行时 | `PropsRuntime<K>` | SlotMap 条目：`owner`（父级 renderSlot 调用点）+ 会话标准工具包 + 全局 seat |
| child render | `PropsRenderSlots<S>` | register 调用的 `children` key 集合（静态缩窄的 `renderSlot`） |
| Factory render | `PropsRenderFactories` | 框架 seat（`renderFactorySlot`） |
| store | `PropsStore<H>` | 已声明 handle：`useStore` selector 钩子 + 移除 draft 的 `actions` |
| business | `I` | 从 `inject` factory 返回值推断 |

chain-kind slot 会反转键控路由：条目自行提名，而不是由分发点选择 `entryKey`。每次注册都携带一个纯 `ChainSelect` selector（另有可选的升序 `priority`，相同值按注册顺序处理）；第一个非 null 返回值选中其条目，并成为组件的 `matched` prop；全部返回 null 时则使用 owner 的 `renderSlotChain` fallback（`ChainRenderOpts`）。

一次 `registerFactory` 调用在独立的单定义账本上安装一个可复用 Component Factory——Factory occurrence 渲染在互不相关的父级之下，没有父级声明，因此 `SlotFactoryMap` 承载定义的完整类型：scope、occurrence `props`、普通 `children` 声明（仍是按 `SlotMap` 匹配的全局 Slot）、可选的 `store`、`inject`、`locale`，以及为每个 occurrence 选定一个组件的本地 `slots`。调用方通过注入的 `renderFactorySlot(name, props, { slots })` 渲染 occurrence，定义侧通过 `useFactorySlot(name, fallback)` 读取每个选择。occurrence 继承其渲染位置的 scope；`renderFactorySlot` 不接受 Session 身份。共享 Store handle 走普通 scope 解析；`store` 工厂函数在 occurrence 首次物化前保持惰性，随后为每个渲染位置铸造一个 handle，并拒绝 key 会跨 occurrence 冲突的持久化 Store 规范。

标准工具包接口（`SessionStandardProps`、`GlobalStandardProps`）在这里声明为空，由运行时包合并（与 SlotMap 和 SlotFactoryMap key 相同的 declare-merge 模式）。renderer 会把运行时会话和 Workspace observable source 绑定为 selector 钩子。Inject factory 参数从声明派生（`InjectParams`）：会话 slot 获得 `sessionId`；声明 store 时追加 baked `actions`；没有其他参数，数据访问位于 apply 闭包的 ctx 中。

store 家族（输入 `defineStore` 规范／输出 `StoreHandle<T, A>`）为 store seat 建模：`init` 推断状态 schema；`actions` 是完整的 draft-transform 写入集合；`BakedActions` 移除 draft 参数，成为组件和 inject factory 收到的回调。`defineStore` 值实现位于运行时包（引擎所属位置），并满足这里导出的 `DefineStore` 约定。引擎产物与 renderer host 约定携带裸快照 source（`getSnapshot`／`subscribe`），绝不携带 React 钩子；钩子绑定属于渲染机制，只有 props 约定钩子类型（`SnapshotSelectorHook`）位于这里。

`SlotCore` 在构造时预置 `'root'` slot，并强制执行加载时验证（注册未声明 slot、重复声明子项、在两个 scope 下使用同一个共享 handle、chain 注册缺少 `select`，这些情况都在 register 时抛出）。条目的 disposer 会递归移除其声明的子 slot：账本行、贡献和 store 挂载都会随同一生命周期结束而移除。每个 key 还携带一个 declaration epoch（声明代次），它只在声明与移除时递增；运行时将其用于 [`ctx.slots.inject`](../runtime/README.zh.md#slot-declaration-injection)，且与普通条目版本相互独立。`renderer.ts` 携带安装约定（`SlotRenderer`、`SlotRendererHost`）以及 `StaleAuthorizationError`／`SlotOwnershipError`；ui-renderer 同时持有实现及其插件生命周期安装。实时检视使用严格区分的 `type: 'slot' | 'factory'` 节点，并将 Factory 的子 Slot 嵌套在其定义之下；Factory 崩溃走普通监督通道上报，且幂等 effect 仅在 React 提交之后才保留各渲染位置的 Store handle。定义／occurrence 模型见 [Component Factories 笔记](../../../.agents/notes/implemented/architecture/2026-09-10-component-factories-and-local-slots.zh.md)。

`SessionAreaProps.sessionId` 可将 SessionProvider 显式绑定到某个 Session。省略时跟随当前选择；无法解析的 ID 渲染空分支。渲染器解析该 Session 的 provide bundle（含 projection 和 input 数据源）。Host 可提供 `sessions.provideInfoRevision`，独立于当前选择通知 bundle 的安装、移除与提供方 roster 变化；未提供时使用当前 bundle 通知。选择器保持其他窗格未变 bundle 的身份。

## 概述

持久化 Store 可声明 `acceptsPersisted`，在恢复时校验对应版本的浏览器偏好。

`dsh-client-ui-slots` 让 Web 客户端插件定义并组合带类型检查的 UI 区域。普通 Slots 提供 parent-owned 扩展位置；Component Factory 提供带调用方所选局部 Component 的可复用装配。两套 API 都从声明合并类型推导 scoped state、injection、locale 与 child-render props，并在插件加载期间报告冲突 definition。客户端需要渲染时，将这个不依赖 React 的包与 `ui-renderer` 配合使用。

## 目录

- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

无。该包是浏览器端 UI 接线层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **`isLive` 会线性扫描所有记录**：在 UI 插件的注册规模（数十项）下没有问题；如果账本变得频繁访问，再使用条目→记录反向引用改进。
- **`__renders` 幻象锚点在 `PropsRenderSlots` 上可见**：这是与类型链设计的 `__accepts` 相同且已接受的噪声；泛型方法签名在 key 联合之间比较宽松，因此必须依靠逆变标记强制执行「组件 key 集合 ⊆ children 声明」。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
