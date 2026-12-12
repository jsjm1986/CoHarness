---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-gateway

[English](README.md) | 中文

共享项目运行时使用的 Gateway PostgreSQL `SessionPersistence` 提供方。此提供方保留标准 `PersistenceCoordinator` 生命周期，并通过认证 Gateway 内部 API 传输存储的 header/event、revision、幂等追加批次和崩溃修复提交。

## 概述

使用 `dsh-session-persistence-gateway` 作为共享项目运行时的 Gateway PostgreSQL `SessionPersistence` 提供方：已存头部与事件、修订、幂等追加批次与崩溃修复提交在标准 `PersistenceCoordinator` 生命周期下经已认证的 Gateway 内部 API 传输。

## 目录

- [持久化约定](#persistence-contract)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="persistence-contract"></a>
## 持久化约定

- 项目运行时组合会停用 `session-persistence-jsonl` 并挂载此提供方。个人运行时保留普通持久化提供方。
- 创建新根对话会捕获请求 principal，以及 `dsh-collaboration` 提供的 `project` 或 `private` 可见性。并发调用者共享授权请求。准备失败后可使用原输入重试，由 Gateway 校验。首次实体化追加会把授权和 Session 头部一起发出。Gateway repository 会把后代登记到已存储的根对话下。
- append 与 repair 批次 id 是操作类型、会话 id 和载荷的确定性哈希。Gateway/PostgreSQL 去重使重试保持幂等，同时不会抑制不同批次。
- 每份响应进入 Session store 前都会验证。此提供方通过共享 coordinator 支持完整加载、非变更 inspect、revision 检查、尾部读取、snapshot、批量 append、flush 和恢复。
- 冷会话句柄首次从偏移 0 读取时，可以复用打开时已验证并深度冻结的事件。`readAccessRevision(id, signal?)` 与句柄使用相同的已认证 `/internal/runtime/session/revision` 请求，再次校验正文读取权限和存储版本。如果版本已变化，句柄会重新读取正文，取得已提交的修复。临时生成的恢复事件不计入已提交前缀。
- `locate()` 返回 `undefined`，且 `supportsRawArtifacts` 为 false，因为 PostgreSQL 不拥有独立本地文本记录文件。
- 浏览器创建根会话前会预留按 scope 限定的草稿 id。PostgreSQL 为重试返回同一个 canonical Session id，未使用的 reservation 在一小时后过期，且不保存 prompt 文本或凭据。首个实体化 append 或草稿成功 dispose 后会释放 reservation。恢复从项目 Runtime 指定的内容库读取，在返回元数据前核对当前创建者、项目写权限、Runtime 租约及数据归属。
- 模型选择成功时，在同一个有效预留中只保存提供方、模型和可选推理强度。首次使会话落盘的追加会把恢复的模型选择写入 Session 日志。
- `revision(id, signal?)` 从与 `stat(id)` 相同的授权范围内读取 PostgreSQL 行的版本号。行不存在或超出范围时返回 `undefined`。`listSnapshots()` 携带 PostgreSQL 维护的 `blank`、`visibleContentSeq` 和 `lastPromptAt` 事实。仅草稿行不会进入普通会话列表；仅命令行仍可恢复并供维护视图处理。
- `stat(id)` 优先返回本地尚未实体化的会话，否则在当前已认证 Runtime 的目录范围内按 ID 读取一行。Gateway 同时返回会话头、修订号和可用的内容摘要。若旧版 Gateway 返回原有的会话头与修订号响应，提供方从该 Gateway 的目录获取完整条目。会话缺失、取消、响应格式错误和访问失败沿用各自的处理方式。
- `readHeader(id, signal?)` 和 `readRevision(id, signal?)` 使用带索引的元数据 endpoint。`readPage(id, request, signal?)` 使用 PostgreSQL 的 `(session_id, seq)` keyset 查询，每页最多返回 512 KiB／2,000 个事件／50 个组，并把续传 cursor 绑定到源 revision。`readHistoryIndex(id, maxItems?, signal?)` 只读取轮次边界和有界搜索预览，不选择事件正文。提供方保留有类型的分页失败，Gateway page 路径不会传输完整 detached 历史。
- `readCommittedEvent(id, seq, signal?)` 提供用于核验回执的精确序号对应的已提交事件。Gateway 在所属 Runtime 的范围内用一次索引查询读取头部和事件，并在内部响应大小限制内返回完整事件。
- 读取历史正文时，会可选地 POST `/internal/runtime/session/migrate`，携带源修订号和幂等迁移 ID。发布成功会返回已提交的修订号。旧 Gateway 返回 404 时，客户端保留内存归一化回退，分页续读也使用该视图。当前格式的索引分页会拒绝不支持的格式和未知的必需记录。

追加提交后会尽力释放草稿预留。清理失败时，Gateway 按原有期限使预留过期。提供方卸载会取消未完成的创建请求，等待其结束，并清除本地登记。

处理已登记的项目提问时，原根会话的写入器先写入此前的事件，再提交具有固定批次 ID 的单条条件事件。回执丢失时，写入器用完全相同的序列化批次重试。答复版本被拒绝后，本地消息历史仍与提交前一致。

<a id="configuration"></a>
## 配置

- `preparedSessionCacheSize` — coordinator 保留的冷 preparation 正数数量；默认 `5`。
- `writeBatchMaxDelayMs` — 正数固定批处理窗口；默认 `200`，上限为共享最大定时器延迟。
- `maxPendingEvents` — 单个活动会话写入 controller 可保留的最大事件数；默认 `100,000`。
- `maxPendingBytes` — 单个活动会话写入 controller 可保留的最大 UTF-8 JSON 字节数；默认 `48 MiB`，为 Gateway 的 64 MiB 请求上限预留 envelope 空间。
- `requestTimeoutMs` — 单次 Gateway 内部请求的正数期限；默认 `30000`。

<a id="model-experience"></a>
## 模型体验

### 恢复共享对话历史

#### 模型看到的内容

此提供方不贡献实时提示文本。加载项目对话会重建与其他持久化提供方相同的持久 `SessionEvent` 历史和崩溃修复结果，包括日志中已经保存的参与者归属信息。

#### Token 影响

除保留历史和共享持久化恢复结果外，实时请求 token 为零。

#### KV Cache 影响

此提供方不重写有效历史。当重建前缀、当前 envelope 和 route 一致时，恢复可以复用提供方缓存；新提交事件追加到后缀。


<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **依赖 Gateway** — 冷读取、写入、flush 和恢复都要求 loopback Gateway 与 PostgreSQL；没有本地回退。
- **没有原始 artifact 路径** — 调用方不能通过 `locate()` 打开或导出每会话文件。
- **请求生命周期有界** — Gateway 内部调用超过 `requestTimeoutMs` 会失败；coordinator 保留普通重试/恢复责任，不会把超时写入当成从未发生。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
