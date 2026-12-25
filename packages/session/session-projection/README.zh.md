---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-projection

[English](README.md) | 中文

会话投影 Service Definition 与驱动注册表。它拥有 `ctx.sessionProjections`：该注册表在已提交的会话事件上驱动每个已注册的投影单元，并向载体提供完整的最终值，目前包括 api-proxy 历史尾页和 `session/projection` 推送帧。领域注册的只是纯数学；驱动权归框架。[session-projection RFC](../../../.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.zh.md) 记录了设计理由。

## 概述

当客户端需要当前的逐会话状态（例如待办事项、目标或对话统计）而不应自行重放原始事件日志时，使用 `dsh-session-projection`。领域根据已提交的会话事件定义同步投影，客户端则通过快照与变更通知接收经过 schema 校验的完整 JSON 值。快照标明所有返回值共同反映到的最后一个事件，因此载体可以把状态与对应的历史切面配对。投影状态可以通过检查点加快冷读，而仅供 host 使用的投影不会暴露给客户端。

## 目录

- [服务：`SessionProjectionRegistry`（ctx 键：`sessionProjections`）](#service-sessionprojectionregistry-ctx-key-sessionprojections)
- [约定](#contract)
- [职责](#role)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="service-sessionprojectionregistry-ctx-key-sessionprojections"></a>
## 服务：`SessionProjectionRegistry`（ctx 键：`sessionProjections`）

### 公开 API

- `ctx.sessionProjections.register(definition)` 在调用方 fiber 上注册单元。同名键共享一个状态版本，直至最后一位注册者退出。版本冲突时注册失败。
- `ctx.sessionProjections.onChanged(listener)` 首先发送每个客户端可见单元的首次观测值，此后在原始视图引用发生变化时发送。提前读取不会消耗待发布的通知。
- `ctx.sessionProjections.onEventChanged(listener)` 在逐键监听器之后按注册顺序汇总变化。一次原子批量追加至多在最后一个序号发布一帧。
- `ctx.sessionProjections.onRegistrationChanged(listener)` 在客户端可见单元进入或退出活动注册集（引用计数 `0 -> 1` 或 `1 -> 0`）时以 `(key, caller)` 触发。

这三种监听器都返回自己的 Cordis disposer，组合 effect 可用 `yield` 确保依赖方清理结束后再撤回监听器。
- `ctx.sessionProjections.revision`：供读模型缓存使用的单调注册集版本；仅在投影 key 添加或移除时变化，普通值更新不会改变它。
- `ctx.sessionProjections.stateOf(session, key)` 读取一个已注册单元的当前 host 状态，不计算无关 view。返回值是活的只读引用；调用方不得修改。
- `ctx.sessionProjections.getProjections(subject, keys?)` 接受会话或只读日志。`snapshot(session)` 读取所有已注册的键。折叠失败会保留最后一次成功的值，`meta[key]` 记录对应序号。只有 `values` 中的键失败才会设置 `error`。通过 `stateOf` 直接读取时会重新抛出该错误。

### 关键类型

- `SessionProjectionMap`——协议块与客户端钩子共享的 merge-extensible client view 表。值是协议层 JSON 全量值；渲染归 slot 体系管，永远不归本层。
- `SessionProjectionStateMap`——merge-extensible host 折叠状态表。每个 client-visible key 同时出现在两个表中；host-only key 只出现在这里。
- `ProjectionDefinition<K, S>`——`{ key, stateSchema, init(header, inheritedEventCount), apply(state, event), wire?, stateVersion }`：同步的状态驱动计算单元。`init` 收到不可变 header 与会话精确的 fork 继承切点（`SessionLogOffset`），不得从 `firstLiveSeq` 或 `session/end-seed` 推断该切点。`wire` 提供 `viewSchema` 与 `view`；省略它即为 host-only 单元。

<a id="contract"></a>
## 约定

- **状态与发布。** 会话数据服务折叠已提交的事件。每个视图独立比较上一次发布的值，不受宿主读取影响。失败的单元停在已成功处理的前缀，只警告一次，其他单元继续推进。
- **稳定引用。** 遇到无关事件时，返回同一个状态引用。首次发布后，若引用不变，注册表会跳过视图计算。
- **全量值事件规则（承重）。** 携带状态的日志事件必须携带变更后的完整状态，绝不携带裸增量——这让每次状态转移始终足够廉价，也让每个被供给的值自描述（对消费方即 last-wins）。
- **单元的同步纪律。**`init`/`apply`/`wire.view` 必须是同步的；载体在切出页面切片的同一 tick 内读取 `snapshot()`，`asOfSeq` 之所以是一个一致切面正系于此。误写成异步的 view 会返回 Promise，并被 `wire.viewSchema.parse` 拒绝。
- **状态是经校验的纯 JSON，`stateVersion` 是其失效锚点。** 持久投影缓存存储 `(sessionId, key, ver, seq, val)` 行，并在使用前以 `stateSchema` 校验 `val`；状态字段或折叠语义一旦变化就递增 `stateVersion`。每个单元的状态都会通过 `checkpoint(session)` 被检查点化——client-visible 与 host-only 一视同仁——同级的 [session-projection-cache](../session-projection-cache/README.zh.md) 持久化这些检查点，让冷读跳过全量日志加载。检查点水位使用 `SessionSeqCursor`（空日志为 `-1`），回放起点使用 `SessionLogOffset`；`restoreFloor(checkpoint)` 与 `restore(checkpoint, events, baseSeq, header, inheritedEventCount)` 实现这条读取配方，不把已存在的事件与日志间隙混为一谈，并把精确切点交给每个单元的 `init`。恢复待发布会话时，各视图一起构建。任一视图生成时抛错或未通过校验，整批新状态都不会写入该会话。
- **本层没有协议词汇。** 注册表只暴露变更流与快照读取面；载体（api-proxy）据此自铸各自的帧（`session/projection`）与块。
- **可选能力。** 领域插件在 `ctx.inject(['sessionProjections'], …)` 下注册，因此不带注册表的 headless 组装完全不受影响；载体使用 `ctx.get('sessionProjections')`，注册表缺席时完全省略自己的块与帧。

<a id="role"></a>
## 职责

本包承担能力 seam 的 Service Definition 与驱动角色：领域 host 插件（如 `dsh-tool-todo`）贡献单元，载体（`dsh-host-apiproxy`）消费快照与变更流，两侧互不相识。

<a id="model-experience"></a>
## 模型体验

无——注册表只为已入日志的会话状态提供面向客户端的读模型，不注册任何模型可见内容。

#### KV Cache 影响

无；投影从不组装或发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **每个尾页携带每个 client-visible key**——尚无逐 key 的 opt-out 或惰性 key 请求形状；在值都是 UI 量级的全量状态（一张 todo 清单、一份 goal 快照）时可以接受，若某领域的值变大再重议。
- **单元表是进程级的，因此 key 是否存在不能当作逐会话的能力信号**——只要**任何**一个 agent preset 注册了某个 key，它就出现在每个会话的快照里，包括自身组装完全不产出该值的会话。客户端必须读**值**（`plan.active`、空的 todo 列表），不能把 key 缺席当作功能缺席；如果某个单元的空值与真实值无法区分，它就该待在宿主平面——`dsh-token-meter` 正因如此留在那里。
- **主动驱动（eager drive）逐事件触达每个单元**——按构造开销很低（全量值规则、同引用闸门），但若出现热点路径，可加按单元的事件类型预过滤，约定不变。
- **注册表 cell 只活在内存里**——重启后首次触达时靠折叠日志重建；挂载了 `dsh-session-projection-cache` 的组合改由持久行播种该折叠。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
