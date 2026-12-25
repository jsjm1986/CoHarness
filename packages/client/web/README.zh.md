---
description: "English | 中文"
kind: "package-library"
---

# @deepseek-ai/dsh-client-web

[English](README.md) | 中文

Web 启动内核等待 Host 提供的就绪信号，通过 `new AppWebEntry(el, seams?).run()` 挂载客户端。Host 的 `window.__ModuleLoader__.create()` 接收 `window.__DSH_BOOT__`、外壳静态模块和可选的测试传输覆盖。它接纳解析器预载的注册，返回模块系统和已解析的清单。内核预取必需的 `immediately` 条目，将模块系统安装为 Cordis Loader 的 `internal`，由 `ClientEntries` 激活必需条目。必需 fiber 全部激活后，内核把带标记的启动 DOM 交给 `ctx.uiRenderer.mount(el)`。渲染器先接管该 DOM，再渲染应用。后续浏览器任务通过同一个控制器启动可选条目。启动图、解析器预载与注册接口归 Host 所有。

应用代码加载失败或外壳尚未来得及报告错误就启动失败时，Web 入口会取消预取请求并提示重新加载。应用挂载后，即使推送注册失败，用户也可以继续使用应用。

启动页只使用原生 DOM 与本地 CSS，因此客户端 bundle 或插件激活失败时仍能显示。其回退字体和颜色与加载期间到达的主题 token 一致。fiber 更新会保留同一个 spinner 节点，并在 entry 首次进入 active 时增长其 CSS 圆弧；hydrate 会继续保留该节点及其动画相位，直到应用提交。React 挂载、slot 渲染、应用组装和浏览器标题投影位于 [`ui-renderer`](../ui-renderer/README.zh.md)。Modules bundle 会缓存自身已物化导出，并在其普通图 entry 激活时提供闭包中的系统；Cordis service 等待使图 row 创建顺序不依赖该激活时点。

`PLATFORM_MODULES`（src/platform.ts）是外壳播种共享模块的唯一事实来源。它与 `PRELOADED_CLIENT_EXTERNALS` 一起定义全部动态 bundle 的隐式 external 基座；`dsh.client.external` 只添加基座之外的精确请求。

可选的覆盖参数 `seams` 会为外部 `<script>` 执行或相对文档资源请求无法到达页面上下文的环境转发模块系统的 `loadBundle` 与 `resolveAsset` 传输覆盖（`BootSeams`）；预注入的 `globalThis.__DSH_TRANSPORT__` 钩子优先于普通浏览器请求生效，而显式传入的 `seams` 具有最高优先级。

浏览器采样耗时使用相对文档基址的 Gateway 端点上报，延迟请求和回退请求都沿用部署的 URL 前缀。资源条目只有在 `responseStatus` 可读且证实为 2xx 响应时才计入；状态不可读的条目无法同中止或失败的请求区分，一律排除。每批最多 64 条样本，从第一条样本开始计时，等待窗口为一分钟。满批通过低优先级的 keepalive 请求发送，随后继续接收新样本。延迟请求不可用时，未满的批次也会在窗口结束、页面隐藏或销毁时通过 keepalive 请求发送。

在预取或激活动态 entry 之前，启动内核会为缺失的 `AbortSignal.any`、`AbortSignal.timeout` 和 `AbortSignal.abort` 工厂安装兼容实现。这样即使 Android WebView 只提供 `AbortController` 而没有较新的静态工厂，浏览器客户端仍可工作；原生实现存在时则保持不变。

外壳基础样式会在支持的浏览器中为普通内容自动添加中西文间距。代码、终端、diff、读取和搜索输出会保留源码中的原始间距和列对齐；不支持 `text-autospace` 的引擎会忽略这些声明。启动失败报告中的长路径会换行，报告在视口内滚动。加载指示器在减少动态效果模式下保持缓慢旋转，在强制颜色模式下使用系统颜色，均不依赖主题加载。

`ClientEntries` 同时负责最初的 Loader 条目创建，以及之后的页面级图协调、重试和重建代码替换。Host 输出 bootstrap 与 application 批次；显式的页面载体通过 `applyIndexInjections` 执行同一结构化注入表。CoHarness 保留 runtime 预加载、静态平台模块、鉴权和 AbortSignal 兼容实现。销毁入口时会取消在途的 bundle 请求，并等待首次启动和当前 Runtime 切换结束。

主入口 Gateway 可以在连接目标电脑前，为已认证的远端 Runtime 渲染发布包中的公共页面。前端通过 `@deepseek-ai/dsh-client-web/boot` 入口提供当前标签页内的未发送草稿，同时加载渲染器的共享模块并读取该 Runtime 的已认证启动配置。等待期间以及必需插件加载失败后，仍可编辑当前草稿，也可通过完整工作区链接在新标签页打开选定账号、电脑、作用域和 Runtime 对应的页面。浏览器只在原来保存的会话和 Gateway 账号能使用草稿写入服务时交接文字。找不到可交接的原会话时，文字保留在原页面供复制。

草稿写入端仍在准备时，浏览器会合并期间到达的变更，等准备结束后复查一次。转移最新的未发送文本前，会重新核实账号、电脑与会话。

远端入口发送 `x-dsh-bootstrap-preload: 1` 请求应用预加载行。安装注册队列后，页面按顺序以高优先级执行启动脚本；带固定修订号的启动脚本下载失败时，按原 URL 重试一次。页面可同时以低优先级执行一个同源且带固定修订号的应用组合脚本。[模块系统](../modules/README.zh.md) 得到脚本的实际执行或下载结果，不假定浏览器会复用预加载提示对应的下载。完整渲染器等待必需插件激活后挂载。

完整 index 响应是正常的后续导航，不是插件故障。草稿为空时，浏览器以同一选定目标的完整页面替换当前页面。草稿非空时，编辑框在原页面保留焦点且仍可编辑，完整工作区链接会另开页面访问同一目标。同一账号的 Runtime 切换可在两端 index 仅声明已知全局变量和启动效果、发布版本及模块加载器相同时复用外壳。自定义脚本、标记、原始转换或无法验证的源文档都需要整页导航。新的导航会取消先前的探测。探测期间输入的草稿会保留在当前文档，浏览器后退时同样生效。应用代码块加载失败时，薄入口会取消提前发出的请求并提示重新加载页面。

宿主可以为一次启动传入 `BootSeams.reactRuntime`，须同时提供 React、JSX 运行时及两个 React DOM 入口。标准 Web 宿主使用随包交付的 React 19 模块。

Web 构建按当前配置的品牌标记生成浏览器图标、180 像素 Apple 触屏图标、192 与 512 像素安装图标和单独的 512 像素可裁剪图标。PNG 路径包含内容哈希，切换品牌后不会复用旧图标。

## 概述

`dsh-client-web` 根据 Host 提供的启动图启动 Web 界面。无框架启动页报告必需条目的激活状态。渲染器挂载后加载可选插件，失败时在侧边栏的「插件」页报告。其启动落定（包括单条目失败）会在文档上设置 `data-dsh-optional-settled` 属性。动态 bundle 使用 `PLATFORM_MODULES` 解析共享依赖。模型看不到本包。

## 目录

- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

无。启动内核属于浏览器侧 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- 必需条目加载失败时，无框架启动页会保留并逐项报告。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
