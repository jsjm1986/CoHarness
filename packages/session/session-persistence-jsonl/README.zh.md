---
description: "DeepSeek Harness 的 JSONL 持久会话存储后端"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-jsonl

[English](README.md) | 中文

JSONL 持久会话存储后端：`SessionPersistence` 的一个具体实现（`dsh-session-persistence` seam）。每个会话有一个仅追加的逻辑 JSONL 日志，默认存储为 `.jsonl.zstd`；禁用压缩时使用原始 `.jsonl`。

历史 CoHarness 头部和压缩流由 `coharnessJsonlFormatCatalog` 解码。只读句柄准备迁移但不发布；写句柄在原始文件旁发布经过验证的当前代次，原文件保持不变。已声明的权限来源、文档引用、流凭据归因和草稿元数据在转换后保留。缺失的历史消息来源或轮次坐标属于损坏数据，读取器不会补造。

## 概述

`dsh-session-persistence-jsonl` 把每个会话存为当前的仅追加 JSONL 日志，并保留不可变的历史格式 generation——默认以带校验和的 Zstandard 帧存储，禁用压缩时以换行分隔的原始文本行存储。它通过持久化句柄提供当前逻辑 `SessionEvent` 流，因此格式迁移、压缩、历史解码与崩溃恢复仍是存储内部细节。当消费方需要按会话的磁盘文件时选择它；选择 `compression: 'none'` 后日志可作为纯文本按行读取。根目录是唯一必填配置；持久性、延迟实体化、[受支持的历史格式迁移](../session-format-catalog/README.zh.md)与撕裂尾部崩溃恢复都随后端提供。

## 目录

- [磁盘布局](#on-disk-layout)
- [配置](#config)
- [物理编码](#physical-encoding)
- [持久性与崩溃语义](#durability-and-crash-semantics)
- [写入路径](#write-path)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="on-disk-layout"></a>
## 磁盘布局

```
<root>/
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.v<version>.jsonl.zstd      # default: checksummed header frame + append frames
      session.v<version>.jsonl           # only with compression: 'none'
```

- 校验中断消息时，既接受与保留块对应的重放元数据，也接受旧写入器保留的原始完整元数据。
- 当前产物为 `session.v<version>.jsonl.zstd` 或 `session.v<version>.jsonl`，其中 `<version>` 为[Session 格式状态](../../../docs/session-format-status.zh.md)标明的写入版本；已提交的旧 generation 保留各自的版本名称。第一个逻辑行是包含该代次版本的 `session` header。`isSeeded` 必须显式提供；继承前缀长度由带继承标记的 `session/end-seed` 记录携带。`delegationDepth` 在磁盘上必需，顶层 Session 为 `0`。可选 `draft` 字段只接受布尔值，两个显式取值都会在列表、检查和冷读取时保留；省略仍保持缺失。未知 header 字段仍然无效。`agentPreset` 必须持久化，因为它决定恢复后的工具与提示词。当前格式的后续每行存储一条已收敛的 Session 事件，包括其中嵌套的 Assistant 流数据，事件序号保持连续。
- 存储记录是逐条原样的 `SessionEvent` JSON。发布版 v0/v1 与 CoHarness v2/v3 产物可能包含**分片打包行**（`text-chunks`／`reasoning-chunks`／`tool-call-chunks`；使用无斜线标签避免与事件类型混淆）：一行保存至少 3 个连续同块 `assistant/chunk` delta 事件，`seq0`／`time0` 与各成员的 `dt` 间隔可精确重建每个成员。无损 codec 位于 `@deepseek-ai/dsh-session`（`packChunkRuns`／`decodeStorageRecord`）；当前写入端从不打包——打包行只会经由 catalog 解码的历史 generation 进入此后端，加载结果与非打包行一致。
- surface 的 `sourceEventSeqs` 数组在连续段有收益时使用无损闭区间范围；读取方同时接受范围形式和旧的数字数组形式。
- 项目目录保留规范化 cwd 的可读形式，便于导航，并限制在文件系统组件上限内。分隔符替换和截断刻意有损，因此规范化相同的 cwd 字符串共享项目目录；会话 id 仍选择不同会话目录。在不区分大小写的文件系统上，只有文件系统规范化将两种写法解析到同一 transcript（文本记录）时，身份验证才接受备选路径写法。配置根仍由部署控制：可以是项目本地、共享、临时或集中式。[项目会话目录决策](../../../.agents/notes/implemented/architecture/2026-07-24-project-session-directories.zh.md) 记录这项取舍。
- 会话 id 是未验证的带品牌类型的字符串，因此在使用前单射转义为一个安全路径段（无遍历、无冲突）。结果目录保留给其他会话自有产物；发现只读取固定 transcript 文件名。

<a id="config"></a>
## 配置

| 键 | 类型 | 说明 |
|---|---|---|
| `root` | `string`（必需） | 所有会话文件的根目录。**无默认值**：`process.cwd()` 默认值会随进程 cwd 变更（bash 调用、子进程）而分散文件。现有根必须是可读目录；缺失根在第一次实体化时创建。 |
| `compression` | `'zstd' \| 'none'` | 默认 `'zstd'`；`'none'` 保留换行分隔 UTF-8 文本。 |
| `listConcurrency` | `number`（正整数） | 枚举会话时文件系统读取的最大并发数；默认 `3`。 |
| `verificationConcurrency` | `number`（正安全整数） | 本提供者已准入或正在运行的迁移校验上限；默认 `2`。 |
| `maxQueuedVerifications` | `number`（非负安全整数） | 等待提供者空位的迁移校验上限；默认 `128`。队列满时在分配 Worker 前拒绝请求。 |
| `maxReadBytes` | `number`（正整数） | 全量读取日志时，磁盘数据和解码后的数据各自可用的字节数上限，默认 `536870912`（512 MiB）。有效日志超出默认值时，可在 Node Buffer 的容量限制内调高此值。 |
| `maxPendingEvents` | `number`（正安全整数） | 本提供者所有写句柄共同预留的事件上限，包含正在写入的批次；默认 `100000`。 |
| `maxPendingBytes` | `number`（正安全整数） | 这些写入共同预留的完整 UTF-8 JSON 事件字节上限；默认 `67108864`（64 MiB）。 |

`locate(meta)` 返回已解析项目/会话目录内固定 transcript 的 `{ kind: 'jsonl', path }`。它不执行文件系统 I/O：可以在目录或文件存在前返回目标，现有文件也只包含最近一次 flush 完成的前缀。

<a id="physical-encoding"></a>
## 物理编码

默认产物是独立 [Zstandard frame](../../../.agents/notes/implemented/architecture/2026-07-19-zstandard-jsonl-session-logs.zh.md) 的标准拼接：一个仅包含 header 行的带 checksum frame，后跟每个持久 append 批次一个带 checksum frame。后端使用 Node 内置 Zstandard API 和默认压缩级别，不提供级别开关。列表只读取并验证 header frame。`compression: 'none'` 在原始表示中保留相同逻辑行。

读取当前代次的句柄会返回同一次解码文件快照的版本，空切片也携带该版本。`readRaw()` 返回解压后的 JSONL，代次文件名以 `.jsonl` 结尾；压缩后缀仅用于存储。导出校验和内容使用同一个物理快照，并保留已提交的代次。

全量读取、导出和迁移在读取或解码前应用读取上限。头部探测接受最多 1 MiB 的解码数据，压缩日志接受最多 1,000,000 个完整帧。超过上限时报告 `too-large`，保留已存储的代次。

一个根只属于一种编码。启动发现和定向查找会拒绝相反 suffix，错误会命名不兼容产物，并指示调用方选择匹配 mode 或独立根。平铺 `<project>/<id>.jsonl*` 产物也会被拒绝，而不是忽略。格式迁移会保留已配置编码；不支持压缩转换、混合根回退或双写。

<a id="durability-and-crash-semantics"></a>
## 持久性与崩溃语义

Python 单文件运行时通过文件路径启动迁移校验器，内嵌加载器据此定位 `worker.cjs`。重新打开迁移后的会话时读取已发布的新一代日志，保留原始日志不变。

- **绑定存储身份。** 查找要求可读项目目录中只有一个匹配会话目录，然后验证 header id 等于请求 id，且 header id/cwd 派生所选 transcript 路径。列表应用同一路径检查，并拒绝重复 id。身份失败发生在修复或 append 前。
- **延迟实体化。**`create(meta)` 不写入；浏览器草稿会把边界和策略事件保留在内存中，直到出现实体化事件，后端才把完整缓冲前缀和第一批写入临时文件并执行 `fsync`。出现可见消息后 header 会退出草稿状态；仅命令工件仍对普通列表隐藏。POSIX 通过硬链接无覆盖发布，并对父目录 `fsync`。Windows 通过 `MoveFileExW(..., MOVEFILE_WRITE_THROUGH)` 无覆盖发布，并通过同一 write-through pattern 创建缺失目录。已创建但从未 append 的会话不留下磁盘内容，不在 `list` 中。
- **仅追加。** 已 flush 事件绝不重写。后续原始批次 append 行；压缩批次 append 一个 frame。两条路径都执行 `fsync`，并在捕获到写入或同步失败时回滚到之前字节长度。
- **崩溃恢复。** 读取时保留末尾残帧中的完整记录，日志保持原样。下次追加前，写入端先将这些记录重新编码成带校验和的帧，同步保存到日志旁的 `<generation>.repair-v1`，再丢弃不完整的字节。写入端持有会话写租约，并核对所选代次、inode 和已提交前缀。修复时以读写方式打开现有日志，确保 Windows 允许截断。写入端从核验过的偏移量写入恢复帧，短写时继续补齐，写入零字节时停止修复。修复中断时，读取端从匹配的修复文件恢复记录，下次追加会先在原 inode 上完成修复，再写入新事件。请将修复文件与对应代次一起保留，直到写入端将其移除。纯文本日志仅丢弃末尾不完整的一行。压缩日志缺少完整头帧、完整帧损坏，或最后已提交的 `turn/end` 及之前存在损坏时，读取会失败。中断的工具调用、步骤和轮次遵循共享[持久化规则](../../../.agents/notes/implemented/architecture/2026-06-14-session-persistence.zh.md)。
- **非修改式检查。**`inspect()` 返回带精确继承切点的不可变、平衡逻辑视图，并可在内存中合成恢复 closer，但不会截断不完整尾部或更改轻量修订。`readFrom(id, fromOffset)` 接受 `SessionLogOffset`，解析整个工件后向前跳过，把后缀与同一切点一起返回；仅读 header 的列表暴露 `isSeeded`，无需读取事件体。
- **连续 seq。**`append` 拒绝第一个 `seq` 不继续已存储日志的批次，并拒绝无法 JSON 序列化的 `event.data`，同时命名违规事件类型。
- **单会话元数据。**`readHeader(id, signal?)`、`revision(id, signal?)` 和 `readRevision(id, signal?)` 使用 `stat(id, { signal })`：在项目目录中查找请求的 id，只校验其选定代次的文件头，并返回与 `stat` 相同的待物化创建元数据或 `undefined` 结果。代次、身份、编码和文件头解码错误从 `stat` 原样传播；最高代次不受支持时绝不回退到前代。根目录编码准入仍检查所配置的根目录。不保留跨请求的文件头缓存，元数据读取不检查事件正文。[存储身份决策](../../../.agents/notes/implemented/bug-fix/2026-07-20-jsonl-storage-identity.zh.md)说明单会话发现与拒绝规则。
- **轻量修订。**源身份包含 device、inode、size 和纳秒时间戳；历史代次还包含 corpus revision，因此其查找仍会发现并读取整个根目录所选代次的文件状态。`listSnapshots(signal?)` 对每个已发现产物使用同一身份。该标识会在 append、修复、替换或存储变更后改变。完整前缀读取要求读取字节前后的身份一致，`readStoredRevision()` 也使用同一身份校验保留的 preparation。快照列表通过产物发现原样转发该信号，并在每个 `stat` 前后检查取消；由于文件系统 `stat` 不可中断，取消会等待活动调用完成，然后在不启动另一次调用的情况下拒绝。 投影请求追加证明时，后端最多为两个 Session 保留完整快照的 SHA-256 摘要与物理长度。后续稳定读取可确认整个原始前缀逐字节相同，同样适用于 Zstandard 压缩。
- **重复读取目录。** 当首次存储操作是列目录时，发现文件代次的同一次遍历也会验证根目录的编码。`openSnapshotListing()` 每次都枚举代次文件名。对于符合条件的当前代快照，`readListedPrefix()` 检查所选会话目录，通过同一文件描述符最多读取列表记录的大小，并在读取前后验证修订。读取新头部时，先记录已打开文件的修订，读完再与规范路径上的文件修订比较。后续读取在复用头部前都会检查选中文件的修订。若 POSIX 主机已加载系统原生模块，一个 I/O 任务即可枚举会话目录并核对可复用的当前代普通文件。只读主机可全程使用标准文件系统读取。遇到符号链接时，通过路径查询跟随链接。

`readCommittedEvent` 只定位和校验当前代一次，然后返回指定完整事件的独立副本。历史代走常规读取句柄。读取不会发布迁移后的代次或修改已存储前缀。

<a id="write-path"></a>
## 写入路径

插件将不可变 Session 事件借用到每个活动会话各自的写句柄。活动事件提交前，提供者为其事件数和完整 UTF-8 JSON 字节数预留容量，统一计算所有待处理队列、显式追加和正在写入的批次。被拒绝的候选事件不会进入 Session 或事件流。容量拒绝会使当前活动写句柄拒绝后续事件：flush 排空已接受前缀后报错，close 排空并释放所有权后报告同一拒绝，新建恢复操作会补齐中断的步骤和轮次后再继续。若排队事件必须持久化，调用方需要在关闭前解决持续的存储故障。显式追加先校验并快照调用方拥有的输入，再预留容量；被拒绝的显式批次不会进入存储，也不会关闭活动写句柄的准入。

如果传入的信号已取消，`flush` 在启动写入前以取消原因拒绝。后续刷新或关闭仍可提交待写事件。

活动批处理采用固定的每句柄窗口，`session/flush` 或 dispose 会排空当前与待处理批次。写入失败会保留预留容量以便按序重试。活动预留直接借用已冻结候选事件，不再复制载荷；持久化成功后释放容量。每会话游标防止恢复后的会话重新 append 已存储事件。限额属于一个 Host 进程内的一个提供者，不是整个服务器或持久化历史的总限额。[追加准入决策](../../../.agents/notes/implemented/bug-fix/2026-10-23-jsonl-provider-retention-admission.zh.md)记录拒绝与恢复的依据。

明文正文按有界字节窗口扫描，保留解码后的事件，不构建完整原始文件缓冲区。读取之间检查取消，revision 变化时重试。后继 generation 写完临时文件后重新校验源 revision；源发生变化或消失时拒绝发布。后继 generation 按有界批次编码，在事件和写入之间检查取消。压缩读取和逻辑 preparation 仍保留完整输入或事件数组。


每个提供者拥有自己的迁移校验队列。校验器在进入本地队列或进程准入队列前保留资源提供者。创建 Worker 前，如果提供者被移除、替换，或原先独立的请求新增了资源准入，则以 `ResourceAdmissionError` 的 `unavailable` 原因拒绝，并将未使用的许可归还原提供者；调用方应重新发起写入打开。托管组合在提供方缺失时拒绝执行。许可使用基础设施归属。容量拒绝、Worker 启动失败和无效 Worker 响应与存储日志损坏分别报告。终止失败时保留本地空位和节点的不确定占用，直到确认线程停止。参见[归属决策](../../../.agents/notes/implemented/bug-fix/2026-10-31-migration-verification-resource-owner.zh.md)。

移除提供者触发卸载时，插件会等待注入它的消费者及已接收的打开操作完成，包括迁移准备与发布，再移除实时事件路由并关闭句柄。发布一旦开始，即使调用者取消也会运行到结束。消费者必须在自身的注入作用域内注册清理；并发销毁根作用域不保证依赖清理顺序。

<a id="model-experience"></a>

## 模型体验

### 恢复的对话历史

#### 模型看到什么

JSONL 存储不会向实时请求提供提示词或 schema。加载会恢复已存储的表层历史，并保留之前的请求 header 用于重建；新 loop 组合当前 envelope。恢复会用 `TOOL_NOT_STARTED` 平衡没有持久调用的 assistant 请求；持久调用无结果时则变为 `TOOL_OUTCOME_UNKNOWN`，它要求模型只重试只读或幂等工作，并验证可能的副作用或询问用户。嵌入式 Assistant stream 与仅日志 attempt 不会重复生成消息。

#### Token 影响

实时请求不新增 token。恢复后的 agent（智能体）会因保留的历史、当前 envelope，以及每个中断调用中以引用形式加入的修复结果文本而消耗 token。

#### KV Cache 影响

JSONL 存储不修改实时请求前缀。只有重建历史、当前 envelope 与模型路由匹配时，恢复 loop 才能重用提供方缓存；崩溃修复结果仅追加。

## 已知限制与暂缓事项 <a id="known-limitations-and-deferred-work"></a>

- 设置 `DSH_MANAGED_DATA_MANIFEST` 的受管启动会在写入数据前登记实际解析后的 Session 目录，包括全部已提交代次。清单无效时拒绝初始化；保留旧根和部署批准遵循[清单与备份规则](../../util/managed-data/README.zh.md)。
- **只加载已配置编码和 catalog 中的 generation**：此后端将[catalog 收录的历史代次](../session-format-catalog/README.zh.md)迁移到当前格式，并保留源文件；更改压缩需要独立 root，保留的旧 generation 不提供自动回退或降级。
- **平铺文件存储布局不加载**：加载前使用独立根，或将预发布产物移入项目/会话目录布局。
- **压缩文件不能直接按行读取**：使用后端加载；或在写入新根前选择 `compression: 'none'`，以便外部行 reader 使用。
- **显式永久移除** — 归档永久清理会释放空闲运行时资源，并先移除后代、再移除根会话。移除与写入使用同一租约，活动写入者存在时拒绝删除数据。租约文件留在原位。普通读取与迁移保留已提交代次。
- **每会话一个活动写入者** — 已实体化的写句柄持有 `session.lock` 的内核租约。POSIX 使用非阻塞 `flock`，Windows 以只允许共享读取的方式打开同一文件，目录别名也适用。写入者关闭句柄或退出时释放租约，仍存活的持有者继续阻止其他写入。POSIX 识别旧写入者的活动 PID 记录，带 flock 标识的记录由内核仲裁。NFSv3 上的建议式 `flock` 不可靠。
- **Windows 升级** — 启动此提供方前，先停止共享同一根目录的旧版会话写入进程。内核文件租约取代早期的命名信号量。会话日志保留在原处，无需转换。
- **POSIX 实体化需要硬链接支持**：第一次 append 使用 `link()`，使同 id 竞态失败，而不覆盖已提交日志；Windows 使用无替换 write-through rename。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
