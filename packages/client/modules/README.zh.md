---
description: "面向用户与维护者的 web GUI 客户端模块系统说明：宿主侧组合启动图并提供插件 bundle，浏览器侧按需加载，用于组合或排查客户端插件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-modules

[English](README.md) | 中文

## 概述

`dsh-client-modules` 把插件包的 `dsh.client` 声明变成可加载的浏览器 bundle：宿主半侧扫描已启用的 Loader 条目并组合启动图，可用的 Web 载体通过 `/plugins` 提供每个 bundle，由 shell 持有的载体则通过 `fetchBundle()` 分派完全相同的 bundle 响应。浏览器半侧按需惰性加载这些 bundle。插件 bundle 惰性执行——运行 bundle 只注册 factory，模块副作用在物化时运行——因此插件首次被使用之前什么都不会运行。这里的一切都是浏览器内核机制；模型永远看不到它。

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

当前宿主使用共享文档。Loader 条目通过 `__unstable_enable_client_isolation` 或启动行通过 `isolation` 请求独立环境时，会在求值前返回错误。使用共享文档时可省略字段或传入 null。

包可以用源路径作为键，通过 `meta().stylesheets` 声明样式。模块求值时按插件和路径跨分块去重并安装。模块失效时加载器移除所属样式，求值失败则回滚。仍支持自行插入带标记样式的旧包。归属标记不提供插件代码沙箱。

声明类型使用 [`DshClientManifest`](../../util/package-manifest/README.zh.md)。Client-modules 校验 JSON，并持有归一化后的启动图。

组合或构建浏览器客户端插件时使用它：本包把包的 `dsh.client` 声明变成可加载的浏览器 bundle，无需任何逐插件接线。它随 web 组合激活；外壳在任何插件运行前启动它。

### 声明客户端插件

浏览器插件包在其 `package.json` 中以 `platform: 'web'` 声明 `dsh.client`，导出 `./client` bundle，并在 `dsh.client.external` 下列出任何基座之外的模块请求。宿主半侧把每份声明变成 `/plugins` 下提供的 bundle，并让动态提供方先于其消费方加载。

### 浏览器加载什么

应用组合脚本包含各插件的 `client.js` 入口，并注册一次对应的工厂。首次导入时运行工厂。经 tsdown 拆分的源码 `import()` 会编译为 `require.async("./client.<name>.js", { deps })`，并行预取提示的同级分块，并在物化前等待各分块声明的 `deps`。共享组合 URL 的条目共用进行中的脚本请求。热更新时，变更条目改用对应版本的单资源组合 URL。`<id>/client` 与裸包名解析到同一组导出，包括平台 seed 模块。

`/plugins/<package>/assets/<path>` 路由和 `fetchBundle()` 流式提供已激活客户端包通过 `"./assets/*": "./lib/assets/*"` 导出的图片与字体，附带不可变缓存响应头、`ETag`/`If-None-Match` 304 响应、`x-content-type-options: nosniff`，以及 SVG 响应上的 `content-security-policy: script-src 'none'`。bundle 通过 `require.asset` 和样式表 `context.asset` 同步解析资源引用，若提供了 `ClientModuleCreateOptions.resolveAsset` 则交由其解析。

`applicationBatchGroups` 配置可为指定的必需应用包分配独立启动响应。未分组的必需条目共用一组响应。每组的已启用成员保留图内顺序，按 3 KiB URL 限制拆分。引导包、空组、错误的包名和重复成员会导致配置校验失败。独立响应使不同 profile 能沿用共享批次的版本。[Inspector 组合包](../../experimental/inspector-profile/README.zh.md)声明了自身分组。[启动传输决策](../../../.agents/notes/implemented/architecture/2026-10-26-client-startup-transport-groups.zh.md)说明缓存归属。

`dsh.client.optional: true` 可延后加载独立应用插件的入口。未声明该字段的条目、引导条目，以及必需包沿 `inject` 和 `external` 声明传递依赖的包，都在启动阶段加载。Host 为每个可选条目发布独立批次，无需预载。渲染器挂载后，每个可选入口以低优先级限时请求，独立于必需条目的更新。模块图变更、主动重试或页面卸载会取消过期请求。下载或激活失败会在侧边栏的「插件」页显示，可从该处重试。Host 发现可选插件产物缺失时会记录日志，并继续提供其余启动图。共享同一 bundle 的调用方可以独立取消。最后一个等待方取消或文档关闭时，传输会停止。

### 插件动态组合

已打开的 Web 页面通过 HMR 传输跟随 Host 的完整模块图。启用普通插件会添加其 Loader 条目；停用会移除条目，并在其异步 effect 完成清理后回收未使用的模块与样式。再次启用会加载一个带样式的实例。其他 Loader 贡献方的条目及活动条目仍需使用的共享模块会保留。侧边栏「插件」页显示当前页面的同步失败，包括缺失的必需服务，并提供不改变 Host 启用状态的重试。页面所需版本激活后，该插件的提示会自动消失。

<a id="host-release-changes"></a>
### Host release 变化

每个图都以 `release` 携带 Host 的 release 身份：本包的 `version`（各包发布时与 CLI 共用同一版本号），以及 Node 构建固化进 Host 构建产物、独立于启动环境的源码 `commit`。两个字段都相等才算同一个 release。只有当前连接的 Host 提供的是页面启动时的 release，页面才应用图和 rebuilt 帧，因此页面运行的每个模块都属于这个 release；Host 回到该 release 时，照常按 revision 对比，只替换变化了的模块。Host 提供另一个 release 期间，页面不应用它的任何内容，当前插件继续运行，并通过 `ctx.modules.entries.releaseChange` 发布页面启动时的 release、Host 之前的 release 和当前的 release；只有刷新页面才会加载另一个 release。`dismissRelease()` 撤回提示，并在出现其他 release 之前不再为该 Host release 提示；它只在页面内存里记住最近一次撤回的 release。在侧边栏「插件」页重试失败的插件也不会加载另一个 release：重试请求的是启动 release 的产物，而提供另一个 release 的 Host 已经没有这些产物，所以会以下载失败结束。

### 共享模块

外壳初始化一张冻结的模块表（`PLATFORM_MODULES`：React、Cordis 与静态 UI 库）；每个动态 bundle 都精确针对该基座解析其 external。`immediately: true` 的入口注册还可声明 `provides`，在浏览器模块表中提供额外模块 id，无需增加独立启动行。`dsh.client.external` 只添加基座之外的精确请求；系统会将每个请求解析到其指定的动态包 row、`provides` 条目或完全匹配的静态表键。纯类型 import 会被擦除，不产生请求。组合阶段会拒绝畸形请求、缺失提供方、自请求与同步请求环。

### 构建要求

宿主提供的是已构建的客户端 bundle，因此启动前 `pnpm run build` 必须已产出每个 `lib/client.js`；缺失 bundle 会明确导致激活失败，并给出一条构建说明及包／路径列表。源码启动会把宿主侧导入映射到 TypeScript 源码，但仍消费这一构建后的客户端导出。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释模块系统的构建方式；可观察行为已在[使用本包](#use-this-package)中说明。

### 设计理念

本包分为两侧：Node 半侧负责组合与提供（`ctx.clientModules`，`ClientModuleRegistry`），浏览器半侧负责加载（`ctx.modules`，`ClientModuleSystem`）。两者之间的协议是启动图——以 `window.__DSH_BOOT__` 注入的 `WebBootEntry` 行，`<` 已转义，插件控制的字符串无法逃出 script 元素。vendored Loader 唯一的消费点是 `EntryTree.import`，因此模块系统就是「插件代码如何到达」的唯一可替换实现。

### 惰性 CJS 模型

执行插件 bundle 只注册其 factory；每个模块主体副作用（包括 CSS 注入）都位于 factory 闭包中，在物化时运行（`factory(require)` → 导出，在 `loadCache` 中记忆化）。factory 依赖另一个已注册但未物化的模块时会递归物化它；require 循环会抛出异常，因为 factory 形式的 CJS 无法提供部分导出。解析会依次检查平台 seed 表、已记忆记录、启动图 row 与已注册 factory；其他情况一律抛错。交给 factory 的同步 `require` 使用相同顺序，但不含异步图 row 加载，并把观察到的边记录到模块记录中。它的 `require.async` 操作返回 Promise，并在一次性物化编译器生成的包内 chunk 前先获取该 chunk。该协议只支持自包含 chunk：入口与 chunk 产物不能同步 require 另一个相对 `client*.js` 产物。工厂抛错时只清除本次新增的样式。已加载的入口和分块保留各自样式，直到包卸载。

<a id="incremental-composition"></a>
### 增量组合

Node 半侧逐包增量扫描——没有全量重扫路径。每次发出 `internal/plugin` 事件时，系统都会把该 fiber 的 entry 名标脏；微任务 flush 会把每个脏名与当前 loader 条目对账，激活 pass 会初始化同一个脏集合并同步 flush，因此首次扫描与稳态共用同一实现。包元数据按 Loader specifier 与所属 tree base URL 缓存至重启，解析出的 manifest（元数据清单）包名作为浏览器模块身份。若不同的 active Loader source 解析到同一包名，组合会失败；移除冲突来源后，剩余来源无需重启 fiber 即可接替。bundle 内容变更只能通过 `rebuilt()`（HMR 钩子）进入图。

Node 半侧会在发布前快照每个 `client.js` 入口，并在不构建响应 body 的情况下创建 combo descriptor。图行与批次描述符携带文档相对的 `plugins/combo.js??...&rev=...` 引用——被挂载到前缀下的 shell 会相对文档解析它们——而响应表与路由仍按绝对的 `/plugins/combo.js??...` 键匹配；`combo.js` 文件名让该路径落入 CDN 静态扩展名缓存，每个阶段都在绝对 map 形式 URL 超过 3 KiB 前分区。脚本 body 在首次 `GET` 时只组合一次，并以相对脚本自身 `/plugins/` 目录解析的 `/plugins/combo.js??...&rev=...` source-map 尾注结尾；map 文件则在首次 map `GET` 时单独读取、校验并组合，`HEAD` 不会物化任一 body。

对于受管 Gateway 发起的请求，已发布的脚本组合可返回无响应体的确认，匹配的是未压缩字节的完整 SHA-256。摘要不匹配时返回原始脚本，调试映射与按需分块沿用正常资源传输。

编译器在所有输出完成后，向现有 `dsh-client-artifact=v1` 尾注前写入版本化 chunk revision 表。Host 从入口快照读取该表，不扫描或预加载兄弟文件。精确的 `/plugins/<package>/client.<name>.js?rev=<rev>` 请求会读取并缓存脚本；首次 `GET` 会核对可执行字节与已发布 chunk revision。带表的 row 使用各 chunk 的可执行 revision 生成 URL 和文件名相对的 `client.<name>.js.map?rev=<rev>` 尾注，因此仅修改入口时可保留未变的预览资源。路由也接受当前 owner revision，兼容旧 Client。没有表的 Host 或产物继续使用 owner revision 的 chunk URL。未发布的 chunk、过时 revision 和额外查询参数返回 404；磁盘可执行字节不匹配时会明确失败，不发布该内容。chunk body 失败时只移除自己的响应计划，让后续显式请求重新核对已恢复的字节，不自动重试；成功的 body 仍会缓存。map 仍等到自己的 URL 被请求后才计算；每个 combo 或 chunk map 都是 Indexed Source Map v3，可用时使用作者提供的 section，否则生成 identity section。

首次发布与 HMR 从捕获的入口字节及尾注派生带标记产物的 revision，因此仅入口代码或仅 chunk 代码变化都会推进所属插件 revision。相同可执行输出跨复制、重建和 Host 重启保持 revision。未带标记的第三方产物保留 mtime、ctime 和大小策略；保留标记或表格式错误会导致激活失败。HMR 对未变元数据跳过内容读取，带标记字节相同时只刷新基线、不发布变化。调试 map 字节不参与可执行内容身份，独立 chunk revision 也排除生成的独立调试尾注行。识别的 URL 不含空白、引号、反引号、反斜杠或星号；其它尾部保持原字节，保留类似指令的字符串与可执行代码行分隔符。combo revision 从有序 row revision 派生。已公告的 combo 响应与已请求的 chunk 响应会跨无关图重组保持不可变。

浏览器只对匹配的 owner revision 使用 chunk 表。仅含重建信息、不含完整图的帧会撤销旧表，并继续使用 owner revision URL，直到下一张图提供当前 chunk 身份。每个在途 chunk 独立拥有一次结算，由所有等待者共享；owner 失效后，同一 chunk 的新 factory 必须等待该结算完成才能被采用。过时结算只丢弃自己的 factory 一次，恢复执行的调用者不会删除较新的 factory 或已物化导出。

按需分块通过 `require('./client.js')` 读取所属插件入口已物化的导出。编译器可将共用代码放进入口。同步引用若需要另一个兄弟分块，编译会拒绝该引用。

每个物化的脚本或 map body 会在后台预压缩出 Brotli 与 gzip 变体，并以 `vary: accept-encoding` 应答 `Accept-Encoding`；编码失败只记录日志，identity 与任何已就绪编码继续提供服务。未知资源或 revision 返回 404。

### 启动 manifest 注入

bundle 路由随注入的 `webServer` 生命周期注册：服务就绪时注册，服务被替换时移除并重新注册。模块组合与 `fetchBundle()` 在没有 Web server 时仍可用。

Host 提供结构化 index 行，依次插入 `window.__ModuleLoader__` 注册队列、必需应用组合的预载、阻塞解析器的引导组合脚本，以及启动图。Web 载体将这些行渲染至 index 响应，由外壳持有的载体也可独立渲染。注册接口的 `create()` 物化 modules bundle，调用 `createClientModuleSystem` 构造实例，并切换到实时注册模式。外壳将返回的系统安装为 Loader 的 `internal`。modules 插件在所属的 Cordis 树中将该实例发布为 `ctx.modules`。

外壳提前执行批次时，按启动图中的原 URL 提供执行结果。对于已经运行的批次，模块系统不会重新下载整个批次，只按单资源 URL 请求缺失的工厂。提前下载失败计为该批次的首次尝试，按原 URL 再尝试一次，仍失败才按单资源恢复。兼容的 Runtime 文档之间切换时，模块变更或移除会让传递依赖它的模块导出与样式缓存一起失效。应用批次若含有已保留的工厂，只逐个加载缺失的入口。

### 条目所有权

`ClientEntries` 通过同一个 Loader 管理启动、延后激活、完整图更新、重试和代码重载。目标条目或代码变化后，本地代际阻止旧下载继续挂载。目标相同的快照共用进行中的加载。Host 提供其他发布版本时，重试沿用最近应用的图。图更新后的新加载使用单资源 URL，避免重复注册工厂。工厂在条目创建前便保留产物版本。图更新会在导入消费者前清除未挂载条目的陈旧工厂、样式和失败的加载目标。清理会保留剩余 Loader 条目的声明依赖和实际使用的传递依赖。可观察状态无需导入运行时库，因为 modules 引导包早于平台模块表物化。

### 源码索引

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Node 半侧：`ClientModuleRegistry`、扫描、产物快照、可选 combo 路由、结构化 index 行 |
| [`src/client/index.ts`](src/client/index.ts) | 浏览器半侧：bootstrap 导出、`ctx.modules` 登记 |
| [`src/client/system.ts`](src/client/system.ts) | `ClientModuleSystem`：加载／物化／失效机制 |
| [`src/client/entries.ts`](src/client/entries.ts) | 页面条目对账、重试与代码替换 |
| [`src/client/entry-lifecycle.ts`](src/client/entry-lifecycle.ts) | 通过注册表清理 Loader fiber，回收模块自身样式 |
| [`src/client/manifest.ts`](src/client/manifest.ts) | 协议类型、启动清单解析与 `dsh.client` 声明解析器 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当模块约定不够用时阅读以下页面：子系统参考、启动插件树的外壳，以及图背后的客户端编写规则。

- [客户端模块子系统](../../../docs/subsystems/client-modules.zh.md)——web 插件表、`WebBootGraph` 协议与 bundle 路由。
- [Web 启动内核](../web/README.zh.md)——创建模块系统并启动插件树的外壳。
- [客户端 HMR 驱动器](../hmr/README.zh.md)——在重建 bundle 上驱动 `invalidate`/`prefetch` 的重载链路。
- [客户端编写规则](../AGENTS.md#shared-modules-and-the-module-graph)——共享模块基座与 `dsh.client.external` 语义。
- [客户端组地图](../README.zh.md)——本包所属的浏览器半侧。

-----

<a id="model-experience"></a>
## 模型体验

无。模块 loader 属于浏览器侧内核机制，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些限制说明模块系统不做什么。它们是当前包约束，不是任务积压。

- **旧式产物的 revision**——未带标记产物标识文件系统代际，因此仅元数据变化也可能重载它们。监听器无法检测 mtime、ctime 和大小都无法反映的变化。
- **有意采用扁平模块图**——每个 bundle 是一个模块节点，其边只指向表中的叶节点；接口（`loadCache`/`edges`/`invalidate`）已经支持通用模块图，因此可以改变 externalization 粒度而不更改接口。
- **Bootstrap 与代码替换限制**——页面保留 modules bootstrap 和静态平台模块的身份。移除或替换 bootstrap 需要刷新页面；动态替换请求会报告页面本地错误，并保留其 fiber 与导出；替换包代码及其所有现有消费者不属于普通启停同步。
- **惰性提供会保留已请求的 body**——Host 在内存中保留每个 bundle 与惰性响应计划；脚本或 map body 及其压缩变体在首次 `GET` 后保留缓存，HMR 还会保留上一代启动响应。内存仅随客户端实际请求的响应 body 增长，同时保留一代竞态容忍。
- **从未请求的上一代 map 会读取当前 map 文件**——保留下来的上一代响应保留其惰性 body，后者在物化时才读取 map 文件，而非发布时。若 HMR 在保留的旧 URL 首次收到 map `GET` 前重建 map，该响应会把当前 authored map 与旧 bundle offset 组合；在重建前请求 map 会固定该 URL 的响应。
- **Host release 检测依赖图事件流**——页面只能从图帧得知 Host 换了 release。重启中的 Host 若在注册路由之前对 `/plugins/events` 返回非 200 状态，浏览器会永久关闭该事件流，页面在刷新前既不更新插件，也检测不到 release 变化。
- **源码启动时 Host 半侧没有构建步骤**——从 TypeScript 源码启动的 Host 读取 `pnpm run dev:web` 放入其环境的 commit；没有该值的源码启动只发布版本号。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
