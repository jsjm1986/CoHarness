---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-fs

[English](README.md) | 中文

**`FileSystem`**（`ctx.fs`）定义同一个执行世界中的存储原语，包括解析路径、公开规范化进程路径与文件 URI、检查包含关系、完整或流式读取文本、有界读取原始字节、检查／列出元数据、原子写入和应用字面量编辑，但不规定实现方式。两个变更操作都**可选** 接收版本防护，因此 `ctx.fs` 本身就是完整且不受约束的存储 seam。本包还拥有由工具分派、政策插件监听的 `fs/*` 政策事件词汇。

本包拥有四层文件系统栈中的 Service Definition 和提供方约定层；该拆分使每个关注点可以独立演进和替换（见[能力 seam Agent Note](../../../.agents/notes/implemented/architecture/2026-06-13-capability-seams.zh.md)、[文件系统能力 seam Agent Note](../../../.agents/notes/implemented/architecture/2026-06-17-filesystem-capability-seam.zh.md)、[拆分文件系统 seam Agent Note](../../../.agents/notes/implemented/simplification/2026-06-26-fsspec-style-fs-seam.zh.md)和[文件上下文事件门禁 Agent Note](../../../.agents/notes/implemented/architecture/2026-06-26-file-context-as-event-gate.zh.md)）：

| 层 | 包 | 角色 |
|---|---|---|
| 工具/执行器 | `@deepseek-ai/dsh-tool-fs` | 面向模型的 `read`/`write`/`edit` schema、读取窗口和文本渲染；通过 `ctx.fs` 读取/写入/编辑，并分派 `fs/*` 事件 |
| 政策 | `@deepseek-ai/dsh-fs-observation-policy` | 已观察状态、编辑前读取和版本防护的写入/编辑，通过 `fs/*` 事件门禁贡献（无服务） |
| 提供方约定 | `@deepseek-ai/dsh-fs`（本包） | `ctx.fs`：执行世界路径、文本 I/O 与原子变更原语（可选版本防护）；拥有 `fs/*` 事件词汇 |
| 提供方 | `@deepseek-ai/dsh-fs-local` | 宿主文件系统实现 |

`fs-sandbox` 实现该接口，无需更改政策层和工具层。

## 概述

应用需要在宿主、受限或远程执行环境中使用一致的文件系统操作时，选择 `dsh-fs`。消费方可以解析稳定的文件身份、在受支持时映射共享宿主文件、执行有界的文本与字节读取、列出目录、监听目标，并原子地写入、字面量编辑、应用补丁 hunk、删除及移动文件。移动会分别报告目标发布与源删除。版本防护是可选的，因此后端无需策略强制也能工作；调用方可以提供防护，在文件变化后拒绝变更。在宿主执行时选择 `fs-local` 或 `fs-sandbox`。面向模型的文件系统工具由 `dsh-tool-fs` 单独提供。

## 目录

- [服务 API（`ctx.fs`）](#service-api-ctxfs)
- [`fs/*` 政策事件](#the-fs-policy-events)
- [提供方约定，不是政策层](#a-provider-contract-not-the-policy-layer)
- [词汇](#vocabulary)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="service-api-ctxfs"></a>
## 服务 API（`ctx.fs`）

后端继承 `FileSystem` 并实现十六个原语。

| 成员 | 语义 |
|---|---|
| `resolve(path, opts?)` | 把路径解析为稳定的 `FsTarget`（不透明 `targetKey`、`displayPath`）。`opts.cwd` 是相对 `path` 解析所依据的基准（调用方提供其会话工作区；绝对路径忽略该值；省略时使用后端默认值），`opts.signal` 则中止后端往返。该方法是异步的，因为远程后端可能需要 I/O。经不同路径到达的同一文件必须产生相同 `targetKey`。 |
| `processPath(target)` | 返回该提供方执行世界中的子进程可以打开的规范化绝对路径。该路径有意与不透明的 `targetKey` 分离。 |
| `fileUrl(target)` | 返回采用执行世界平台语法的规范化 `file:` URI。编码由后端而非宿主进程负责。 |
| `contains(parent, child)` | 在不公开或解析目标 key 的情况下，检查规范化身份相等或后代包含关系。两个目标都来自该提供方。 |
| `stat(target, signal?, options?)` | 返回 `FsInfo` 元数据（`version`、`type`、可选 `size`）；目标不存在时返回 `undefined`。绝不返回内容。 若指定 `directoryIdentity: true`，支持的提供方可返回目录的十进制设备号和 inode，供同一执行环境内比较。 |
| `lstat(path, opts?, signal?)` | 当最后一个路径组件是符号链接时，不跟随该组件，返回 `FsPathInfo` 元数据。该方法采用路径形态，使消费方能在 `resolve` 跟随仓库所有的符号链接进入目标前拒绝它。 |
| `inspectPath(target, path, cwd, signal?)` | 调用方为已解析的 `target` 授权后，在提供方中检查原始相对路径。返回目标的最新元数据，或报告缺失的路径组件、符号链接、非目录祖先。 |
| `readText(target, signal?)` | 把整个普通文本文件读取为一个解码后的字符串。负责普通文件检查、UTF-8 解码和二进制/NUL 拒绝（`FS_NOT_TEXT`）。 |
| `readEditText(target, signal?, maxBytes?, options?)` | 在提供方的 `editMaxBytes`（默认 16 MiB）及调用方更小的限额内读取完整 UTF-8 文本，用于修改预检。文件超限返回 `FS_TOO_LARGE`。默认文本不含开头的 UTF-8 标记。传入 `{ preserveBom: true }` 可在估算后续读取时计入标记。 |
| `streamText(target, signal?)` | 为大文件按解码后的分片流式读取相同文本（跨分片 UTF-8 解码仍由此处负责）；需要字节上限的消费方在消费流时执行该上限。 |
| `readBytes(target, signal, maxBytes)` | 把完整普通文件按原始字节读出，不做解码或二进制拒绝。`maxBytes` 为必填，在该 seam 上限制完整内容：已知或读取中发现的超限以 `FS_TOO_LARGE` 失败，而不是截断或无界缓冲。 |
| `readByteRange(target, range, signal?)` | 读取从零开始计数的有界原始字节窗口，不缓存请求范围之外的字节；offset 位于或超过 EOF 时返回空数组。 |
| `listDir(target, signal?, maxEntries?)` | 按稳定名称顺序列出直接子项。可选的 `isLink` 表示解析目标前的目录项是否为符号链接。返回条目名称、条目类型、解析后的子目标和低成本元数据（若可用则包括 `version`/文件 `size`）；绝不读取文件内容。`maxEntries` 允许有界消费方在有限前缀后停止处理。缺失目标抛出 `FS_NOT_FOUND`，非目录抛出 `FS_NOT_DIRECTORY`，权限失败抛出 `FS_PERMISSION_DENIED`，其他后端 I/O 失败抛出 `FS_IO_ERROR`。损坏/消失的子项可以作为无元数据的 `other` 返回；子项权限/I/O 失败会使用相同结构化代码使整个列表失败。 |
| `writeText(target, content, expected?, signal?)` | 原子创建/替换。`expected` 是可选的：省略 ⇒ 无条件创建或覆盖；提供 `FsWriteIntent`（`createIfAbsent`/`replaceIfVersion`）⇒ 添加防护。`createIfAbsent` 必须以不替换的方式发布，使初始探测后抢先创建的文件得到保留。 |
| `writeBytes(target, data, expected?, signal?, sandboxPolicy?)` | 按 `writeText` 的守卫原子发布原始字节，返回操作与版本。不支持的提供方返回 `FS_IO_ERROR`。 |
| `editText(target, edit, expected?, signal?)` | 字面量编辑。`expected` 是可选的：省略 ⇒ 无条件编辑当前内容；提供 `{ version }` ⇒ 添加防护，并在匹配之前校验。无论哪种情况，目标缺失都报告 `FS_STALE_VERSION`。应用和写入以原子方式完成，使用同一个变更临界区。 |
| `watch(target, changed, signal)` | 报告单个文件或目录直接子项的失效通知；观察就绪后返回调用方必须等待完成的异步关闭函数。不支持的提供方直接拒绝，不轮询。 |
| `patchText(target, hunks, expected?, signal?)` | 在版本检查的同一把锁内应用解析后的 `PatchHunk`；上下文不匹配以 `FS_PATCH_MISMATCH` 拒绝。 |
| `deleteFile(target, expected?, signal?)` | 经可选版本防护后删除普通文件；返回有界的 `before` 基准（二进制内容为 `null`）。 |
| `moveFile(source, destination, options, signal?)` | 按字典序锁定两端目标，按需修改源文本，发布目标后再删除源。是两个效果而非事务：`sourceDeleted: false` 表示目标已发布而源保留，`sourceFailure` 描述删除失败。同目标以 `FS_SAME_TARGET` 拒绝。 |

无论是否有版本防护，变更都在后端的每目标锁内运行，因此无条件写入/编辑仍是原子的；「无条件」只移除*版本*前置条件，不移除原子性。

基于宿主文件系统的提供方用 `fsErrorFromErrno`（`src/errno.ts`）分类 Node errno 失败：`ENOENT`/`ENOTDIR` → `FS_NOT_FOUND`，`EACCES`/`EPERM` → `FS_PERMISSION_DENIED`，需要文件却遇到目录的 `EISDIR` → `FS_NOT_REGULAR_FILE`，其他 errno → `FS_IO_ERROR`，原错误作为 `cause`。运行时 `FS_ERROR_CODES` 列表已导出供传输校验器复用。

<a id="the-fs-policy-events"></a>
## `fs/*` 政策事件

本包声明文件系统策略事件（见 [filesystem.md](../../../docs/subsystems/filesystem.zh.md#cordis-surface) 的生成区块），使发出方（`@deepseek-ai/dsh-tool-fs`）和政策监听器（`@deepseek-ai/dsh-fs-observation-policy`）共享词汇，而无需让发出方依赖政策插件。`fs/write-intent`、`fs/edit-intent` 与 `fs/delete-intent` 是单槽决策 waterfall（瀑布式事件）（监听器完整决策，绝不调用 `next()`）；`fs/observed` 是发后即忘的记录事件，携带 `FsObservation` 可辨识联合：存在并带有版本，或确认缺失。`fs/authorize-target` 让 Office 工具与补丁操作在打开文件前校验后端规范路径的访问权。写入与移动目标防护走 `fs/write-intent`；字面量编辑、补丁与移动源防护走 `fs/edit-intent`；删除走 `fs/delete-intent`。它们只携带 `dsh-fs` 词汇和一个不透明 `object` 参与者，不含面向模型的概念或 agent（智能体）/会话所有者结构。

<a id="a-provider-contract-not-the-policy-layer"></a>
## 提供方约定，不是政策层

`ctx.fs` 有意接近 fsspec 风格的存储原语，比字节级 `cat`/`open` 高半层，因为它会解码文本并拒绝二进制，使政策层绝不接触原始字节。它负责 UTF-8 解码、二进制拒绝、原子写入和字面量编辑临界区。它**不** 负责行窗口、编号行、渲染 footer 或已观察状态。已观察状态、编辑前读取和版本防护的写入/编辑属于插件（`@deepseek-ai/dsh-fs-observation-policy`）通过提供可选防护而添加的政策，并非提供方行为，因此沙箱化/远程后端不会继承任何面向模型的观察政策。

`editText` 留在该 seam 上，不由政策层通过读取加写入组合，因为版本防护、字面量匹配和原子重写必须处于同一临界区内，才能正确归因错误并实现一方胜出/一方陈旧的并发；远程后端也可以将其实现为原生比较并编辑操作。

<a id="vocabulary"></a>
## 词汇

`FsTargetKey` / `FsVersion` 是带品牌的不透明 id（见[品牌 id Agent Note](../../../.agents/notes/implemented/architecture/2026-06-20-branded-ids.zh.md)）；消费方不得解析 `targetKey` 或解释 `version`，只有 `displayPath` 用于模型/UI 输出。`FsObservation` 区分 `{ kind: 'present', version }` 与 `{ kind: 'absent' }`，使策略无需执行 I/O 即可分辨未见目标和确认缺失。`FsWriteIntent` 是显式的防护写入意图（`createIfAbsent` 创建缺失目标，并以 `FS_NOT_OBSERVED` 拒绝现有目标；`replaceIfVersion` 只在观察版本上替换，否则为 `FS_STALE_VERSION`）；从 `writeText` 中省略该值就是第三种无条件状态。`FsPathInfo` 是可报告 `symlink` 的不跟随链接元数据形态，区别于目标级 `FsInfo`。失败会抛出 `FsError`（继承 `HarnessError`；见[结构化错误分类 Agent Note](../../../.agents/notes/implemented/architecture/2026-06-11-structured-error-taxonomy.zh.md)），并携带稳定的 `FsErrorCode`（`FS_NOT_FOUND`、`FS_NOT_DIRECTORY`、`FS_NOT_TEXT`、`FS_NOT_REGULAR_FILE`、`FS_TOO_LARGE`、`FS_PERMISSION_DENIED`、`FS_IO_ERROR`、`FS_STALE_VERSION`、`FS_NOT_OBSERVED`、`FS_AMBIGUOUS_EDIT`、`FS_EDIT_NOT_FOUND`、`FS_ABORTED`）；工具注册表公开 `{ name, code }`，并将其附在 `isError` 结果上。完整约定见 `src/types.ts`。

<a id="model-experience"></a>
## 模型体验

通过 `dsh-tool-fs` 间接产生影响；该消费方把提供方文本和错误渲染为有界且保留的文件系统工具结果。

#### KV Cache 影响

不会直接使缓存失效；具名消费方负责请求前缀的任何变化。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **变更操作约定只支持文本**：文本读取、编辑、补丁与移动都以 `FS_NOT_TEXT` 拒绝二进制/非 UTF-8 内容；`readBytes` 和 `readByteRange` 是原始字节原语，删除也接受二进制普通文件并返回 `before: null`。二进制安全的编辑仍是[工具 schema Agent Note](../../../.agents/notes/implemented/feature/2026-06-17-filesystem-tool-schemas.zh.md)有意延期的工作。
- **移动是两个效果而非一个事务**：`sourceDeleted: false` 表示目标已发布、源仍存在；复制和递归目录操作不在此 API 范围内。
- **`listDir` 只支持一层**：递归、glob、分页和搜索不在范围内，见[目录列出 Agent Note](../../../.agents/notes/archived/architecture/2026-07-03-filesystem-directory-listing-seam.md)。
- **没有 I/O deadline**：该 seam 不启动超时；取消只是每个原语上尽力而为的可选 `AbortSignal`（见有意采用的 [fs 能力族立场](../README.zh.md)）。
- **先解析后操作使远程后端每次工具调用需要两次往返**：折叠或缓存解析由这种后端自行决定。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
