---
description: "供持久化读取方使用的构建期静态第一方 Session 格式编解码器与相邻迁移装配。"
kind: "package-library"
---

# @deepseek-ai/dsh-session-format-catalog

[English](README.md) | 中文

## 概述

`dsh-session-format-catalog` 装配已发布 Session 格式的读取器及其到[当前写入格式](../../../docs/session-format-status.zh.md)的相邻迁移。持久化读取方在插件挂载前使用这份静态清单。它支持已发布 JSONL、CoHarness 历史 JSONL 和已解码数据库行，校验还原数据并拒绝不支持的格式。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 何时使用

当持久化与测试支持读取方需要在任何功能插件挂载前取得完整第一方已发布格式清单时，导入本库。功能组合不会注册或重排其条目。

### 入口

`dsh-session-format-catalog` 为持久化提供一个确定性的 Session 格式读取器，且无需查询已挂载插件。它装配从最早受支持格式到[当前写入格式](../../../docs/session-format-status.zh.md)的编解码器与相邻迁移边，在模块初始化时校验完整且无缺口的迁移链，并通过 `sessionFormatCatalog` 暴露物理分派、仅 header 分类、单遍行还原和当前格式逐记录编码。存储已解码 header 与事件行而非发布版 JSONL 的后端（SQLite、Gateway/PostgreSQL、脱离对象的协调器读取）使用 `sessionLogicalFormatCatalog`：它把存储元数据投影到发布版要求上，归一化声明的 CoHarness v2 数据库方言，并运行同一套发布版迁移边与当前产物校验。

CoHarness JSONL 持久化使用 `coharnessJsonlFormatCatalog`。其已发布 v0–v3 编码保留头部 `seedLength`、可选 `draft` 和压缩的 Assistant chunk。生成清单仍拥有全部相邻迁移边与当前编码器；读取器在不改变原存储版本的情况下选择历史方言。采用 `isSeeded` 的已发布头部和当前代次保留原生准入规则。未知来源字段、矛盾的种子边界、缺失的消息身份及未来版本均被拒绝。

```text
const descriptor = sessionFormatCatalog.readHeader(physicalHeader)
const catalog = createSessionFormatCatalogWithChildren(childFacts)
const restore = catalog.createRestore(physicalHeader, { recovery: 'recoverable', validation: 'transformed' })
for (const row of physicalRows) restore.decodeRow(row)
const current = restore.finish()
const headerRecord = sessionFormatCatalog.encodeCurrentHeader(current.header, current.inheritedEventCount)
const eventRecords = current.events.map(sessionFormatCatalog.encodeCurrentEvent)
```

从包根导入 `sessionFormatCatalog`。JSONL 与 fixture（测试前置数据）读取方创建一次 restore，把每个已解析物理行传给 `decodeRow()`，再调用一次 `finish()`。Writer 通过 `encodeCurrentHeader()` 与 `encodeCurrentEvent()` 序列化返回的当前产物。列表读取调用 `readHeader()`，绝不打开事件正文。数据库 provider 对存储元数据调用 `sessionLogicalFormatCatalog.readHeader()`，并通过 `createStream()` 流式喂入已解码事件；`migrate()` 与 `migrateHeader()` 覆盖脱离对象的形态。

Production 历史读取使用 `{ recovery: 'recoverable', validation: 'transformed' }`。Worker 与 fixture 校验使用 `{ recovery: 'strict', validation: 'current' }`。Transformed validation 会在迁移后执行已发布 current 规则，但对已经是 current 的输入有意跳过已安装语义校验。

[V2 到 V3 的迁移](../session-format-v2-to-v3/README.zh.md#header-and-presets)会将头部与选择事件中的历史预设名 `code` 改为 `ptc`。从 V3 开始创建的会话保留名为 `code` 的自定义预设。

在 CoHarness V2 中，附件和消息各占一个源序号。若某轮在首个步骤前结束，其结束事件排在下一轮之前。缓冲的消息在首条系统消息后按原顺序输出。多层派生以最后一个继承标记确定切分位置。显式计数必须与它一致，祖先的继承标记保留在历史中。

该目录直接包含所有受支持的历史读取器。Profile 无法通过挂载功能插件来添加、移除或重新排列迁移边。它通过对 `dsh-session` 的对等依赖（peer dependency）获得已安装的当前事件词表与当前还原规则，而历史迁移边校验器保持冻结。浏览器安全的 `./message-projections` 导出为独立构造函数和 surface 折叠装配当前插件拥有的处理器，不挂载恢复监听器。

`createSessionFormatCatalogWithChildren(childFacts)` 在组装时将显式的子 Session 证据绑定到 V6→V7；CoHarness JSONL 读取方使用 `createCoharnessJsonlFormatCatalogWithChildren(childFacts)`，让 legacy v0–v3 来源在同一条绑定边上保留 dialect 准入。见[目录补齐规范](../session-format-v6-to-v7/README.zh.md)。`historicalSessionFormatCatalog` 以已发布编解码器和 CoHarness dialect 恢复 V0–V6，收集子日志前置事实而不递归补齐其目录。独立转录回放显式提供空数组；持久化必须收集完整的可用直属子 Session 集合。在 catalog 的生命周期内保持传入证据不变。每次恢复各自拥有独立的 stage 状态。静态 `sessionFormatCatalog` 和 `coharnessJsonlFormatCatalog` 支持 header 和原生当前格式读取；历史正文读取必须使用已绑定子 Session 的 catalog。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

[`src/generated.ts`](src/generated.ts) 是编解码器与迁移边顺序的静态所有者。[`src/current.ts`](src/current.ts) 把最终标头、事件信封、消息、表面、种子和当前请求标头校验委托给已安装的 Session 语义。[`src/logical.ts`](src/logical.ts) 为已解码的存储输入编译同一套发布版迁移边，并把 v2 边路由到 [`src/coharness-v2-dialect.ts`](src/coharness-v2-dialect.ts)——后者只负责 CoHarness 的排序与归一化策略，同时复用发布版 stage 的准入与变换原语。底层构造函数会在开始读取任何 Session 之前拒绝重复编解码器、重复迁移边、缺口，以及超过当前版本的条目。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [迁移机制](../session-format/README.zh.md)——目录构造与分派行为。
- [已发布 v0 到 v1 迁移边](../session-format-v0-to-v1/README.zh.md)——编解码器与校验器所有权。
- [已发布 v1 到 v2 迁移边](../session-format-v1-to-v2/README.zh.md)——Assistant 流嵌入与基数变化引用重映射。
- [已发布 V2 到 V3 规范](../session-format-v2-to-v3/README.zh.md#v2-to-v3-specification)——转换、保留与拒绝。
- [V3 到 V4 规范](../session-format-v3-to-v4/README.zh.md#v3-to-v4-specification)——转换、引用重映射与 delivery generation 校验。
- [JSONL 持久化](../session-persistence-jsonl/README.zh.md)——不可变 generation 命名与排他发布。

-----

<a id="model-experience"></a>
## 模型体验

### 目录分派

#### 模型看到什么

没有直接内容。该目录只还原由请求重建逻辑消费的 `SessionEvent` 历史。

#### Token 影响

不直接产生 token。

#### KV Cache 影响

没有直接影响；还原后的历史在其消费方中决定缓存身份。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅包含第一方构建清单**——尚不支持外部迁移所有权与分发。
- **生成顺序封闭**——运行时插件注册无法补充缺失的历史迁移边。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
