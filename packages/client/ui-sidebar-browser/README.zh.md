---
description: "右侧 Sidebar 浏览器 tab：在 sandbox 中访问 HTTP(S) 页面，包括 loopback 服务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-sidebar-browser

[English](README.md) | 中文

地址输入位于导航操作之前，阅读顺序与焦点顺序一致。紧凑与粗指针布局让地址独占一行，提供 44px 操作目标和 16px 输入文字，并让本机回环提示换行。地址失焦后「前往」仍然可见，因此点击按钮不自动聚焦的浏览器也能正常提交。较矮的面板允许工具栏、网页和提示共同滚动；iframe 保留以面板高度为上限的可读高度，避免浏览器操作区把访问的网页压缩为零。地址拒绝提示和沙箱警告使用主题语义文字色。当前聚焦的标签有浏览记录时，页面刷新命令与重新加载按钮执行相同操作。

## 概述

在独立的侧栏标签页中打开 HTTP(S) 网页和本地服务。默认预览使用沙箱 iframe，网页无法访问 Electron 或 Node。使用 Gateway 时，可以选择持久化的个人或组织浏览身份、查看指纹，并与 Agent 交接控制权。

同一根会话的授权成员可以共同查看画面，其他会话按顺序等待。切换身份会取消当前等待，已取得的共享租约由“释放占用”结束。释放失败时窗口保留并显示错误。VNC 窗口仅支持人工操作。个人 VNC 身份需要明确同意允许使用开发者工具。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

随附的 Web 组合将浏览器列为必需条目，因此链接打开方式设为侧边栏时，首次点击会话链接也能在侧边栏打开。可以从右侧栏引导页打开 **浏览器**、输入 HTTP(S) URL，或点击助手 Markdown 中的 HTTP(S) 链接。不带协议的主机名会补全为 HTTPS。公共目标与 loopback 目标使用相同的默认沙箱。每次从引导页或消息链接在侧边栏打开时，都会创建一个新的浏览器标签页。

### 何时选择

当 Web 页面需要保留在当前 Session 旁时，选择 Browser。本地文件使用 [工作区文件预览](../ui-workbench/README.zh.md)；站点拒绝 iframe 嵌入或需要本包不授予的浏览器 capability 时，使用明确的外部浏览器操作。

### 最小配置

本包没有配置字段。自定义 Web composition 挂载 Host companion；随后 Client loader 会发现 package manifest 声明的浏览器入口：

```yaml
- id: ui-sidebar-browser
  name: '@deepseek-ai/dsh-client-ui-sidebar-browser'
```

Client 插件可以调用 `ctx.sidebarRight.openSessionTab(sessionId, 'browser', { params: { url } })` 打开 tab。可选 URL 会在导航前接受与地址栏输入相同的校验。

Loopback 与 localhost 指访问者的机器，不是 Gateway 或 SSH 执行目标。

工具栏提供后退、前进、刷新、前往、在系统浏览器中打开，以及最右侧的逐 tab sandbox 开关。关闭 sandbox 是临时选择，并会显示警告。外部打开接受已知的 HTTP(S) 目标。tab 标题显示 Web 主机名。从历史恢复打开的 tab 会展示已保存地址，并提供显式「恢复页面」操作，而不会直接加载。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

### 协议策略

地址解析器接受 HTTP 与 HTTPS，包括 loopback 目标。`file:` URL、脚本/data/blob 输入、内嵌凭据、DSH 应用自身 origin 和畸形地址会被拒绝。本地文件由工作区文件预览负责渲染。

### Iframe 载体

Web 应用默认使用 `sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox"`。frame 没有直接的下载或顶层导航 flag。popup 会脱离 sandbox；在 Web 中，逃逸的 popup 会保留 opener，并可以导航顶层应用。被访问的 origin 可以使用自身 Cookie 与 Web storage，但跨域目标无法读取 DSH DOM、storage 或 API 响应。iframe 不发送 referrer，也不添加包自有的 Permissions Policy，因此浏览器默认策略与用户授权生效。toolbar 可以为当前 tab occurrence 移除 sandbox；该选择不持久化。未受 sandbox 约束的页面可以按浏览器 activation 规则导航顶层应用，并使用下载、模态对话框和输入锁定。本包不代理或探测远程页面。

页面导航完成后，侧栏会关闭可读的应用同源文档，并显示与地址栏相同的提示。Host 和 Gateway 为应用入口页面发送强制执行的 `frame-ancestors 'none'` 策略。外部网站仍可在框架内导航。项目答复表单和 PDF 预览各自保留对应的嵌入规则。

Web 记录工具栏提交和指定地址打开标签的操作。切回同一标签时，即使内容区以相同版本重新挂载，新 iframe 的首次加载也保留已确认的历史位置。同一 iframe 后续加载会把地址标为未知，停用后退、前进和外部打开，直至刷新或受控导航。仅从保存的记录恢复的标签会等待用户选择恢复或输入新地址。每个标签实例只使用一次指定的初始地址。没有触发加载的 History API 和片段变化仍不可见。iframe 加载错误会显示提示，直至下次受控加载，历史记录保持不变。会话视图被替换或其状态实例释放时，旧实例停止监听身份变化和持久化更新。经验证的所有者仍可恢复已保存的浏览记录。

### Controller

每个 tab 获得一个 `BrowserController` class。它的公开命令只有 `loadUrl`、`goBack`、`goForward` 与 `reload`；地址校验与 history 变更均由该对象封装。它的 `BrowserNavigation` class 拥有可序列化的 URL 状态机。`BrowserFrame` 接口负责临时 sandbox 与 document 状态以及载体操作，`IframeImpl` 为当前 iframe 载体实现该接口。Slot injection 通过 `useBrowserFrame` 提供按 key 索引的 frame 状态，并提供普通 callback，因此 React body 不接收 controller 或 observable source；它只保留可编辑草稿与 iframe DOM。

Controller 接口不依赖 iframe API。未来的 `ElectronWebViewImpl` 可以实现 `BrowserFrame`，并持有 `<webview>` attachment 与 target identity。该延期载体记录在同一份 Sidebar Browser 决策中，当前不注册也不测试。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [右侧 Sidebar](../ui-sidebar-right/README.zh.md)——tab composition、导航与生命周期。
- [工作区文件预览](../ui-workbench/README.zh.md)——已授权的工作区资源和当前文件渲染。
- [侧栏隔离决策](../../../.agents/notes/implemented/architecture/2026-09-23-account-scoped-auxiliary-sidebar.zh.md)——账号归属和资源生命周期。

-----


<a id="model-experience"></a>
## 模型体验

无。Browser tab 是用户侧呈现状态，不注册工具、prompt section 或 Session event。

#### KV Cache 影响

无；浏览内容不进入模型请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

隔离策略有意放弃部分浏览器兼容性：

- 很多站点拒绝 iframe 嵌入，或需要默认 sandbox 不向 frame 授予的下载与顶层导航。HTTPS 应用还可能按 mixed-content 策略阻止公共 HTTP 页面。关闭 sandbox 会用自身限制换取兼容性，但不会绕过 mixed-content 或 private-network 策略。未受 sandbox 约束的 frame 可以按浏览器 activation 规则导航顶层应用，并使用下载、模态对话框和输入锁定。该模式不会按 Browser tab 隔离被访问 origin 的 Cookie，也无法阻止 iframe 内页面自行选择后续 URL。
- 在 Web 中，逃逸出 sandbox 的 popup 会保留 opener，并可以通过该链导航顶层应用。本包没有原生浏览器载体。
- 后续 iframe load 能表明发生了导航，但无法给出新的跨域 URL。History API 与 fragment 变化可能仍不可见；状态变成 unknown 后，Web 的后退与前进不可用。
- 出于安全原因，浏览器会隐藏很多 iframe 失败：DNS、TLS、mixed-content、CSP 与 `X-Frame-Options` 失败可能触发 `load`，也可能不提供可操作 event，而不是触发 `error`。加载失败 notice 只能作为 best-effort 提示。
- Browser history 在已验证的 principal/runtime/Session key 下跨 body 重挂载与普通页面刷新保留。身份失效会清除活动 tab，不会将其历史分配给新账号。关闭 tab 会删除其历史；Sidebar 卸载或热重载会保留它。已存储的 URL 在恢复前重新校验；sandbox 例外绝不持久化。
- 本地文件会被拒绝，并继续由工作区文件预览负责。
- 拟议的 Electron `<webview>` 载体、per-tab Cookie partition、原生 history 和 target-specific CDP 连接尚未实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

新建身份和查看指纹弹窗使用主题的高层级阴影绘制描边和投影。描边不占用表单布局空间。

</details>
