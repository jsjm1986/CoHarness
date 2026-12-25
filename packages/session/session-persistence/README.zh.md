---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence

[English](README.md) | 中文

会话持久化是一项能力 seam。抽象的 `SessionPersistence` 服务（`ctx.sessionPersistence`）是其 Service Definition。它要求持久化后端持久存储、重新加载和列出会话，但不规定具体存储实现。该 seam 采用与 `dsh-shell` 相同的角色划分（见[能力 seam](../../../.agents/notes/implemented/architecture/2026-06-13-capability-seams.zh.md)）：本包负责 Service Definition，同级包负责 Service Provider，Consumer 注入该服务。

持久化单元就是现有 `SessionEvent`（事件溯源模型：日志是唯一真源），因此不存在另一套并行的「持久消息」类型。不属于可回放对话状态的元数据（格式版本、cwd、血缘、种子边界、origin、委托深度和临时浏览器草稿标记）作为 `SessionHeader` 单独传输，该类型归 `dsh-session` 所有，并在此重新导出。

## 概述

本包让应用通过后端无关的 API 持久存储并恢复会话事件日志。读者可以创建、打开、检查、列出、追加、读取、刷新和关闭已存储会话，同时保持连续且仅追加的历史记录。只有完成 flush 才构成持久性屏障；读取方不会收到撕裂尾部或无效记录，并且每个后端实例内每个会话只允许一个写入方。本地文件可选 [JSONL](../session-persistence-jsonl/README.zh.md)，需要索引时可选 [SQLite](../session-persistence-sqlite/README.zh.md)，托管项目会话使用 [Gateway](../session-persistence-gateway/README.zh.md)。

## 目录

- [服务 API（`ctx.sessionPersistence`）](#service-api-ctxsessionpersistence)
- [每个后端必须遵守的不变量](#invariants-every-backend-must-honor)
- [写入协调器](#the-write-coordinator)
- [元数据与位置类型](#metadata-and-location-types)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="service-api-ctxsessionpersistence"></a>
## 服务 API（`ctx.sessionPersistence`）

当 `create` 收到 `parentSource` 时，会先刷新存活的父会话，按声明的已存储前缀核对传入的子会话 `seed`，再为子会话预留写入器。继承的合成修复事件不参与这次核对。前缀不一致会报 `SESSION_FORK_PREFIX_NOT_PERSISTED`。调用方在初始化成功后写入子会话批次。提供方卸载后旧读写句柄失效，仍可重复关闭。

`create`/`open` 返回每会话的 `SessionHandle`——规范通道：带 `read`/`write` 访问级、offset/length 读取、append、按 handle 的 `flush`，以及幂等的 `close`/`AsyncDisposable`。写 handle 声明单写者所有权；第二个写者以 `SESSION_ALREADY_OWNED` 拒绝，读 handle 的 `append`/`flush` 以 `SESSION_READ_ONLY` 拒绝。`create` 是延迟实体化：会话在创建后即可被本进程的 `stat`/`list`/`open` 观察到，但直到第一次 `append` 或 `flush` 才产生持久工件；关闭仍为 pending 的写 handle 会撤销预留。`createHandle`/`openHandleAsync`/`openHandle` 作为旧所有权 seam 保留，直到 Provider 与 Consumer 完成迁移。

| 方法 | 约定 |
|---|---|
| `create(header, options?): Promise<SessionHandle>` | 延迟创建新存储会话并返回其 `write` handle。`options.inheritedEventCount` 对 seeded header 必填、其余情况禁止。重复 id（包括并发 create 竞态）以 `SESSION_ALREADY_EXISTS` 拒绝。 |
| `open(id, access, options?): Promise<SessionHandle>` | 打开已存在会话。`read` 不取得所有权，可在其他写者活动时工作；`write` 原子声明所有权。缺失 id 以 `SESSION_PERSISTENCE_NOT_FOUND` 拒绝；已占用的写所有权以 `SESSION_ALREADY_OWNED` 拒绝。 |
| `flush(): Promise<void>` | 对本实例持有的全部活动写 handle 做持久化屏障：pending 创建实体化。并发关闭的 handle 视为已 flush；失败聚合成一个 `AggregateError`。 |
| `stat(id, options?): Promise<SessionPersistenceSnapshot \| undefined>` | 观察一个 Session，无需取得所有权。本进程可见尚未实体化的独立创建。持久化条目的头、修订号与可选内容摘要和目录一致。 |
| `list(options?): Promise<readonly SessionPersistenceSnapshot[]>` | 本进程可见的全部已存储会话（含未实体化的 pending 创建），顺序不作承诺。 |
| `locate(meta): SessionLocation \| undefined` | 在不执行 I/O 或实体化的情况下解析每个会话的绝对产物目标。没有独立本地产物的后端返回 `undefined`。 |
| `supportsRawArtifacts: boolean` | 明确说明该后端是否为每个会话暴露一份逐字工件。Consumer 在调用 `readRaw` 前检查此能力；`false` 并不表示会话缺失。 |
| `readRaw(id, signal?): Promise<SessionRawArtifact \| undefined>` | 读取受支持后端自身的逐字工件文本；只解码物理编码，绝不从事件重建。`undefined` 仅表示所请求工件缺失；不支持的后端会拒绝。 |
| `createStored(meta, inheritedEventCount?): Promise<void>` | 注册会话元数据。后端可将物理写入延迟到第一次追加。 |
| `remove(id, signal?): Promise<void>` | 在支持删除的后端移除指定会话。JSONL 删除本地文件。Gateway 接受已授权的项目会话树删除请求。未实现删除的后端会明确拒绝。 |
| `createHandle(meta, inheritedEventCount?): Promise<SessionHandle>` / `openHandleAsync(id, mode): Promise<SessionHandle>` | 为一个 Session 获取显式读/写所有权。第二个本地或 provider 锁定的写入者会以 `SESSION_ALREADY_OWNED` 或 provider lock 错误拒绝；读 handle 的 append 以 `SESSION_READ_ONLY` 拒绝。seeded 创建会传入精确的继承前缀长度。 |
| `append(id, events): Promise<void>` | 持久保存一个批次。仅追加；任何修复后，第一个事件 `seq` == 已存储 next-seq；非 JSON 可序列化数据会被拒绝，并命名违规类型。 |
| `prepare(id, signal?): Promise<SessionPreparation>` | 预留恢复所使用的那个未发布 Session。协调器会尽可能复用之前的检查结果、提交待处理恢复，并在 dispose（资源释放）时将未发布 reservation 释放回有界缓存。 |
| `load(id): Promise<{ meta; events }>` | 转换同一格式版本中受支持的旧记录后，返回不可变、平衡的逻辑日志，并提交冷恢复。实时 load 先 flush 其快照，并在轮次开放时拒绝；冷 load 保留中断的最终轮次，并用合成 `tool/result`/`step/end?`/`turn/end {interrupted}` 事件持久关闭它。只丢弃撕裂尾部碎片；已提交损坏和格式错误的记录以 `SessionPersistenceCorruptionError` 拒绝，不支持的格式 `version` 或本构建不认识且信封未带 `ignorable` 标记的事件类型以 `SessionFormatUnsupportedError` 拒绝，消息说明拒绝方向，并在后端为每个会话保留独立文件时给出原始日志路径。 |
| `inspect(id, signal?): Promise<{ meta; events }>` | 返回已经升级、验证和深度冻结的逻辑视图，但不提交恢复或发布 Session。冷视图会获得仅存在于内存的合成恢复 closer，物理撕裂尾部保持不变；实时状态下的视图则是当前不可变快照，可能包含开放的轮次。基于协调器的实现会在有界 LRU 中保留该冷状态下未发布的 Session 本身，供后续 `prepare` 使用，但已存储修订值变化后会丢弃并重新读取。同 id 检查共享进行中的读取。 |
| `readFrom(id, fromSeq, signal?): Promise<{ meta; events }>` | 返回 `seq >= fromSeq` 的有效已存储事件，不进入 preparation 缓存、不截断、不合成 closer，也不发布协调器状态。`fromSeq` 达到或超过已存储末尾时返回空事件列表；负数或非安全整数 `fromSeq` 会被拒绝。可寻址后端（SQLite）只读后缀，除非转换受支持的旧记录需要读取更早的记录；顺序后端（JSONL）解析整个产物并向前跳过。未知类型拒绝遵循同一读取方式：寻址读取只检查返回的后缀，顺序回退路径还会拒绝窗口以下的未知必需事件。供 checkpoint 消费方只应用已存序号之后的事件。 |
| `readHeader(id, signal?): Promise<SessionHeader \| undefined>` | 只读取会话 header，不实体化事件行。第一方带索引的提供方按会话 id 查询；默认实现过滤 `listSnapshots()`，兼容第三方提供方。 |
| `readRevision(id, signal?): Promise<SessionPersistenceRevision \| undefined>` | 供只需要新鲜度的调用方使用的具名轻量 revision 查询。第一方提供方使用按 id 的索引；默认实现委托给 `revision()`。 |
| `readAccessRevision?(id, signal?): Promise<SessionPersistenceRevision \| undefined>` | 校验当前是否有权复用已读取的正文，并返回获准访问的修订号。只能校验目录可见性的提供方不实现此方法。Session 不存在或超出授权范围时返回 `undefined`。 |
| `readCommittedEvent(id, seq, signal?): Promise<SessionEvent \| undefined>` | 校验已存储的 Session，并从已提交前缀返回一个精确事件。序号不存在时返回 `undefined`。读取不使用分页游标，追加期间可以读取仍完整的早期前缀。 |
| `readPage(id, request, signal?): Promise<SessionPersistencePage>` | 读取一个有界的升序事件区间，限制为 `maxBytes`（512 KiB）、`maxEvents`（2,000）和 `maxGroups`（50）。组数统计会把同一 turn/step 的 assistant 流式 chunk 归为一组，并让每个工具调用生命周期保持独立，因此 token chunk 不会各自消耗一组。绑定 revision 的 cursor 可沿相同方向续取，并在追加或修复后失效——与单页读取中 revision 变化一样报为 `dependency`；指向其他会话或方向的 cursor 才是 `protocol` 错误。提供方区分 `too-large`、`aborted`、`timeout`、`dependency` 和 `protocol` 失败；没有 seek 实现的提供方保留完整读取兼容回退。 |
| `readHistoryIndex(id, maxItems?, signal?): Promise<SessionHistoryIndex \| undefined>` | 在不实体化事件正文的情况下读取有界轮次范围及简短问答预览。第一方带索引提供方最多返回 2,000 个标记，并让结果绑定源 revision；`undefined` 表示后端没有此可选加速能力，调用方继续使用普通分页。 |
| `listHeaders(signal?): Promise<SessionHeader[]>` | 从元数据轻量列出，不解析完整日志。可选信号取消后端列表工作。在写入存储之前，`list()` 就可能包含本地待创建的会话。 |
| `revision(id, signal?): Promise<SessionPersistenceRevision \| undefined>` | 在不加载事件的情况下读取一份已实体化日志不透明、来源限定的修订值。第一方提供方使用按 id 的存储查询；`undefined` 表示该 id 不存在。默认实现会筛选 `listSnapshots`，使第三方提供方保持兼容，但可能扫描其目录。 |
| `listSnapshots(signal?): Promise<SessionPersistenceSnapshot[]>` | 返回目录元数据和每份日志一个不透明、带品牌类型的修订值。各提供方返回其可用的内容摘要。日志及其后端存储不变时，修订保持相等；append 或变更性 load 修复后会改变；不会仅因两个存储使用相同本地计数器而冲突。可选信号请求取消后端发现工作；第一方后端会先等待所有已启动的列出工作结束，再予以拒绝，因此调用返回拒绝时，相关工作已完全停稳。 |
| `openSnapshotListing()` | 一个订阅方可复用同一个可取消的列表读取函数。每次读取都会反映独立的存储变更，释放该函数也会释放这份订阅状态。 |
| `readListedPrefix(snapshot, maxBytes, signal?)` | 提供方可复用自己列表中的确切文件观测，完成一次有界且经过校验的已提交前缀读取。返回 `undefined` 时可走常规读取路径。 |
| `reserveDraft(request): Promise<SessionDraftReservation \| undefined>` | 可在 Agent 创建前为浏览器草稿预留身份。Gateway 提供方返回按 scope 限定的 canonical Session id 和有期限 lease；本地提供方返回 `undefined`。请求只含 id、cwd、可见性和 preset 元数据。 |
| `reservedProjectDraft(id, signal?)` | 读取当前用户创建且尚未落盘的项目草稿预留。获授权的 Host 可在重建 Session 后接管预留。 |
| `saveDraftModelSelection(id, selection): Promise<void>` | 模型选择确认前，将未落盘项目草稿的选择写入已跟踪的预留。没有项目预留的提供方立即返回。 |
| `heartbeatDraft(request): Promise<void>` / `releaseDraft(request): Promise<void>` | 续期或释放提供方拥有的草稿 lease。两个操作都是幂等的，绝不持久化 prompt 文本或凭据。 |

后端可在读取句柄返回的事件切片中携带提供该切片的精确快照版本。投影可传入 `trackAppend: true` 请求追加证明。后续读取的 `appendedToRevision` 若等于先前版本，表示后端已确认先前所有事件仍构成当前前缀。提供方可以省略该证明。

<a id="invariants-every-backend-must-honor"></a>
## 每个后端必须遵守的不变量

- **仅追加；崩溃轮次会被关闭，而非截断。** 已 flush 事件绝不重写。崩溃可留下未关闭最终轮次，其事件真实且可能很大；`load` 保留它们，并持久追加合成 closer（为每个未获回答的 assistant 调用添加一个带风险分类错误的 `tool/result`，再添加 `step/end?`+`turn/end {interrupted}`），以平衡日志，并确保重新载入的历史仍是有效的提供方 transcript（文本记录）。只丢弃从未完整写入的撕裂尾部碎片。
- **连续 seq。**`load` 拒绝日志中间的 `seq` 缺口/解析错误；`append` 的第一个 `seq` 必须等于已存储 next-seq。
- **JSON 可序列化数据。**`append` 在一次无损 JSON 遍历中校验并分离直接追加或回放的批次。活动写入队列借用 Session 已提交且深度冻结的事件，在接纳前计算准确的 UTF-8 JSON 字节数。
- **持久性。**`append` 只在批次持久后返回。

<a id="the-write-coordinator"></a>
## 写入协调器

未确认的批次按原顺序重试同一组事件。随后接收的事件排在该批次之后。SQLite 和 Gateway 保持事件及 flush 路由，待注入持久化服务的消费者清理完成后，再写完已接收的事件并关闭后端。

冷读取可以使用提交返回的精确后继修订号保留迁移后的 preparation。活动会话接管历史前缀时会核对归一化的 seed，取得精确迁移回执后才追加新事件。无游标分页仅在本次读取迁移了起始修订且后继修订仍为当前版本时，才能使用该后继修订。续页始终要求游标绑定的确切修订号。

`PersistenceCoordinator` 负责每 id 状态和串行化、每个活动会话各自的有界写入 controller、延迟实体化、崩溃尾部修复、会话接管和完全停稳的 dispose。浏览器草稿在内存中缓冲策略和边界事件。首次收到非空消息、带回执的入队事件或命令、目标、计划状态时，以原子方式实体化完整前缀。出现可见内容才提升草稿状态。未实体化草稿在释放时丢弃缓冲。SQLite 和 Gateway 通过各自的 `PersistenceBackend` 钩子接入协调器。JSONL 自行管理句柄、写租约和文件代次。详见[协调器 Agent Note](../../../.agents/notes/implemented/architecture/2026-06-18-shared-persistence-write-coordinator.zh.md)、[flush controller 简化](../../../.agents/notes/implemented/simplification/2026-07-23-collapse-persistence-flush-state.zh.md)和[有界批处理决策](../../../.agents/notes/implemented/architecture/2026-08-08-bounded-session-persistence-write-batching.zh.md)。

每个 `session/event` 将事件复制到会话 controller。第一个待处理事件会开启固定批处理窗口；后续事件会加入该批次，但不会重置截止时间。配置的 `writeBatchMaxDelayMs` 只限制这段有意等待，而不限制事件循环、初始化、串行化操作或后端延迟。写入期间接纳的事件会形成一个新的有界批次；`maxPendingEvents` 和 `maxPendingBytes` 会在 controller 保留无界队列前拒绝生产者。默认上限是每个活动会话 100,000 个事件和 64 MiB UTF-8 JSON 字节。活动事件接纳被拒绝后，该 controller 保留永久失败：已保留的事件可以 drain，但后续每次 flush 和拆卸都会报告缺口。Session observer 的异常包含不能把该失败变成成功的持久化屏障，排空队列也不能恢复受影响的生命周期。`session/flush` 会取消等待，并作为共享的完全停稳屏障，排空屏障运行期间接纳的事件。后台写入失败只记录一次日志，保留顺序不变的批次，并暂停自动重试；新事件会开启新的固定窗口，而显式 flush 或后端拆卸会立即重试，并在失败再次发生时向调用方暴露失败。

崩溃修复只适用于冷状态。对于已有活动会话的 id，`load(id)` 为权威内存日志制作快照，等待该快照持久，并只在平衡时返回；活动会话中开放的轮次会被拒绝，而不会收到合成中断 closer。对于冷 id，检查只读取、验证、冻结并构造一次未发布 Session；只有来源修订值仍然是当前值时，重复检查才会复用该对象图。`prepare(id)` 在修复前执行相同校验，预留该 Session 本身，提交任何待处理的撕裂尾部或中断轮次修复，并将其返回用于发布。HMR（热模块替换）接管通过 `loadStored` 读取，应用协调器 cwd 检查，并绝不关闭活动轮次。

后端按照[会话格式目录](../session-format/README.zh.md)逐版本迁移受支持的历史数据，直至 `SESSION_FORMAT_VERSION`（当前为 7）。缺少任何一步迁移都会停止读取。历史预设名仅由对应版本的迁移解释。当前版本头部与选择事件保留存储的预设标识。缺少 identity 的消息会获得确定性的 id `legacy-message:<session-id>:<event-seq>`；工具结果的内容替换会继承其目标导入后的 id。react-loop 引入前的 `turn/start` 会移除过时的 trigger，已移除的 steering（中途引导）事件 `steering/message` 会转换为同一条带标识的 `user/message`；旧版 `turn/end` 会映射终止原因，但不会虚构旧记录中没有记载的调用方。协调器对 `load`、`inspect`、`readFrom`、无所有者状态的认领和 HMR 前缀接管使用转换视图。存储仍然仅追加：源 generation 会保留，后续写入指向当前 generation。

活动会话发出 `session/disposed` 时，协调器等待其 controller，以串行方式执行最终 drain，然后释放该精确 `Session` 对象拥有的状态。失败退役会将 controller 保留在活动会话 map 中，使后端拆卸可重试。后端拆卸先停止事件接纳，flush 每个剩余 controller，等待每 id 操作，最后才关闭存储句柄。

无副作用 `locate`、轻量 `revision`／`listSnapshots` 和后端 `readStoredRevision` 仍由存储负责，因为它们描述存储拓扑和修订身份，而非写入编排。`revision(id, signal?)` 委托给第一方按 id 钩子；`listSnapshots(signal?)` 将调用方传入的同一个信号传给后端发现流程，使观察者可在不脱离该工作的情况下取消。

`PersistenceBackend<TornMarker>` 钩子（协调器与存储之间的唯一约定）：

| 钩子 | 职责 |
|---|---|
| `name` | dispose 失败 `AggregateError` 的后端标签。 |
| `loadStored(id, signal?)` | 在全部存储范围中按 id 读取已存储前缀。用于恢复／加载、非修改式 inspect、活动会话接管和 create 冲突探测。可选信号属于仅观察读取。返回元数据标识 `id`；`revision` 精确标识返回的 header 和事件；当且仅当必须截断撕裂尾部时才存在不透明 `tornMarker`。 |
| `readStoredRevision(id, signal?)` | 在不加载事件日志的情况下读取一个 id 当前的来源限定修订值。它使用与 `loadStored` 相同的修订值表示；id 不存在时返回 `undefined`。 |
| `loadStoredFrom?(id, fromSeq, signal?)` | 服务 `readFrom` 背后的可选可寻址后缀读取：返回 header 和 `seq >= fromSeq` 的已存储事件，非修改式、无撕裂标记。SQLite 实现它（`WHERE seq >= ?`）；不实现的后端使用协调器回退——`loadStored` 加向前跳过。 |
| `appendBatch(meta, events, isMaterialized)` | 持久追加连续批次；尚未实体化时以原子方式延迟实体化。 |
| `commitRepair(meta, tornMarker, closers)` | 使崩溃修复持久：截断撕裂尾部（当且仅当 `tornMarker !== undefined`；标记可为 falsy，例如 seq/offset `0`），并追加 `closers`。不要求原子性。由 load（截断 + closer）和活动会话接管（仅截断）使用。 |
| `listStored(signal?)` | 列出全部已存储的会话头，支持取消。 |
| `close?()` | 可选生命周期拆卸（例如关闭 db 句柄），在 dispose drain 后等待其完成。 |

协调器断言已存储 id，并在修复或活动会话接管前比较已存储/活动会话 cwd。其 `inspect()` 路径取得新鲜后端值的所有权，只验证和冻结一次，并在不调用 `commitRepair` 的情况下最多保留配置数量的未发布 Session。只有保留源的修订值仍等于 `readStoredRevision` 时，系统才会复用或修复它；否则协调器会重新读取。该新鲜性校验不会增加跨进程写入排他。持久日志在一次读取与复核往返内保持不变时，修订值重试才能收敛；持续的外部写入可能延迟 `load`、`inspect` 或 `prepare`。`tornMarker` 完全不透明：协调器只测试 `!== undefined`，并将其原样往返给 `commitRepair`，绝不检查值（JSONL 后端使用待截断字节偏移，SQLite 后端使用待删除 seq）。第三方后端可以不用协调器直接实现抽象服务，但必须提供相同的非修改式检查和可信轻量快照修订。详见[写入协调器 Agent Note](../../../.agents/notes/implemented/architecture/2026-06-18-shared-persistence-write-coordinator.zh.md)。

提供方可以通过活跃会话已绑定的协调器确认条件发布。确认时先写入此前的连续事件，再由同一串行写入器提交候选事件。后续会话通知不会将该事件再次排入写入队列。

<a id="metadata-and-location-types"></a>
## 元数据与位置类型

从 `dsh-session` 重新导出：`SessionHeader`（不可变会话元数据：`version`、`id`、`createdAt`、`cwd?`、`parentSession?`、`seedLength?`、`origin?`、`delegationDepth?`、`draft?`）。后端提供 `SessionPersistenceSnapshot.content` 时，它携带供冷列表投影使用的 `blank`、`visibleContentSeq` 和 `lastPromptAt`。`SessionLocation` 是 `{ readonly kind: string; readonly path: string }`；其 path 是绝对后端目标，不证明产物已存在或包含未 flush 轮次。


<a id="model-experience"></a>
## 模型体验

### 恢复的对话历史

#### 模型看到什么

seam 不添加提示词或 schema。恢复会将已存储的表层事件还原为消息历史；已存储请求 header 重建较早调用，新 loop 则为下一次请求组合当前系统提示词、工具与会话前缀。崩溃修复将没有持久调用的 assistant 请求标记为 `TOOL_NOT_STARTED`；有持久调用但无结果时变为 `TOOL_OUTCOME_UNKNOWN`，其文本允许模型重试只读或幂等工作，但要求验证副作用或询问用户，而不是盲目重试。

#### Token 影响

普通持久化期间为零 token。恢复后会重新计入保留历史的 token 用量，并照常计入当前请求 envelope 的 token 用量；每个已修复调用都会增加一段以引用形式保留的错误文本。

#### KV Cache 影响

持久化不修改当前请求前缀。只有当重建历史、当前 envelope 与模型路由匹配时，恢复 loop 才能重用提供方缓存；崩溃修复结果仅追加，不重写较早历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **保留期限**由后端和部署决定。服务没有统一的自动清理策略。
- **`list()`** 返回全部可见会话的快照，不分页。
- **修复时合成 closer 是唯一崩溃方案**：后端必须在 load 时合成 `tool/result`/`step/end`/`turn/end` closer；没有继续中断轮次而不先关闭它的部分轮次恢复。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
