# Agent Note: 会话分享的 runtime 空间路由

Status: implemented

[English](2026-12-23-session-shares-runtime-scope-routing.md) | 中文

## Problem

在项目空间 Web UI 中创建分享返回 403，且项目会话从不渲染琥珀色共享行、徽标或分享者警告。两个症状同一根源：gateway 通过 `selectedContext()` 解析 `/account/api/session-shares*`，后者读取 `dshRuntime`/`dshTarget` 查询参数，缺省时回退到调用者的个人 runtime。客户端的两处缺陷合力遗漏了它们。身份栅栏的 `scopeSensitive()` 未列出会话分享路径，受栅栏保护的 fetch 不会为它们等待 runtime 就绪；而分享 transport 构造的裸路径根本不带目标参数。更糟的是，store 层在调用 transport *之前*就用 `bareShareSessionId()` 剥掉了会话 id——runtime 限定键是判断会话归属 runtime 的唯一可靠证据——在唯一构造 URL 的层能够使用它之前就将其销毁。

## Decision

[session-shares-client.ts](../../../../packages/client/ui-collaboration/src/client/session-shares-client.ts) 显式确定空间而非依赖栅栏时序：`scopedPath()` 辅助函数用 `parseClientSessionKey` 解析原始会话 id，当键携带 runtime 或项目目标时应用 `addressRuntimeUrl`，为 `loadForSession` 与 `createShare` 请求附加 `dshRuntime`/`dshTarget`。store 层将原始限定 id 透传到 transport，由 transport 自行完成线上裸 id 剥离，空间证据因此存活到使用点。[identity-fence.ts](../../../../packages/client/connection/src/client/identity-fence.ts) 中身份栅栏的 `scopeSensitive()` 额外覆盖 `/account/api/session-shares`、`/account/api/session-shares/summary` 及撤销路径，因此每个分享请求——包括驱动琥珀色行处理的 summary——无论由哪个组件发起，都会等待 runtime 就绪并携带钉定的目标。

`identity-fence.client.spec.ts` 的回归测试断言三条新敏感路径收到空间参数，`session-shares.client.spec.tsx` 用真实 `clientSessionKey` 格式（`dsh-session:v2:` 前缀）构造的 runtime 限定键经 store 层驱动进 transport。

## Alternatives considered

**仅依赖栅栏。** 将路径加入 `scopeSensitive()` 能让惰性 `globalThis.fetch` transport 最终获得钉定，但栅栏钉定的是*页面* runtime——作用在项目空间或跨 runtime 会话上的查看者仍需要按请求从会话键推导目标。栅栏是必要的（时序）但不充分（定向），因此两层都改了。

**在调用组件处确定空间。** 教每个分享按钮与 summary 消费者向下传递其空间，会在 UI 中复制解析逻辑，并在新调用者出现时招致漂移；会话 id 已经携带答案，解析属于 transport 边界。

## Consequences

transport 现在承担两项先前泄漏到 store 的职责——线上 id 剥离与空间附加；调用方必须传限定 id 而非预剥离的 id，类型系统无法强制这一点，因为两者都是字符串。栅栏的新增是纯粹的增量表面，对个人 runtime 会话没有行为成本，其解析目标与 gateway 本就应用的回退一致。
