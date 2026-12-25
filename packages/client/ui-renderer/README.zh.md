---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-renderer

[English](README.md) | 中文

负责 React 渲染层的浏览器 Cordis 插件。[`dsh-client-web`](../web/README.zh.md) 渲染不依赖框架的启动页并加载完整的客户端插件名册；所有 entry 激活后，它调用 `ctx.uiRenderer.mount(container)`。本包提供该服务、安装 slot 渲染器、hydrate 现有启动 DOM、在下一次绘制前切换到组装完成的应用，并返回 React 根的卸载 disposer。

client entry 还持有 slot outlet、会话 provider 以及 observable 到 uSES 绑定的 React 实现。业务插件通过带类型的 slot `hooks` 传递裸 observable source。每个渲染器将 source 和注册项绑定到自己的 Slot host。根作用域的贡献发生变化时，已挂载的槽位和 Factory 实例会更新，包括位于记忆化组件下的实例。`SessionProvider` 未传 id 时跟随当前选择，也可以为多 pane surface 绑定一个明确的已列出 Session。插件在 `slots`、`sessions` 和 `connection` 就绪后激活，投影当前会话标题，并执行全程序唯一一次上下文级 `renderSlot('root')` 调用。React、React DOM、Cordis、ui-slots 和 ui-primitives 通过 web 外壳的静态模块表保持同一浏览器身份；本包则以动态客户端 bundle 到达。

显式 Session 绑定在所持代次或提供方 roster 变化时更新，即使当前选择未变也如此。迟到的绑定无需聚焦即可替换空分支；退役后撤下正文。未变 bundle 保持身份，因此另一个窗格的生命周期不会替换当前 bundle。

认证账号变化时，Connection 重载页面之前立即卸载全部自有应用根节点。组件清理失败仍会清空私有 DOM 内容，不能在释放期间继续显示另一个账号的页面。

根插槽按查询字符串共享媒体查询订阅，最后一个订阅者退出时释放浏览器监听器。可通过 `data-slot-item` 和 `data-slot-factory` 定位列表项与工厂实例，通过 `data-slot-factory-children` 定位选中的局部子项。

可选的 `useDocumentPortal` 与 `useDocumentViewport` 钩子使用同一个 Web 文档。浮层在重新渲染时保留最近的插件标记。视口订阅者同时获取以 CSS 像素为单位的宽度和高度。

## 概述

`dsh-client-ui-renderer` 挂载组装完成的 dsh Web 客户端 GUI：完整客户端插件名册稳定后，启动内核调用 `ctx.uiRenderer.mount(container)`，它会 hydrate 不依赖框架的启动页，并在下一次绘制前切换到完整的 React 应用。业务插件仍是接收类型化 props 的普通 React 组件，通过 props 获取会话与 Workspace 数据，永远不需要自行接线订阅——渲染器在 slot outlet 处把运行时的裸 observable source 绑定为 selector 钩子。Web 外壳与启动内核是它仅有的直接消费方，因此只要组合需要 React 渲染的 GUI，就需要它。

## 目录

- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

无。该包是浏览器端渲染组装层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **应用首帧会等待全部客户端 entry**——启动内核只在 loader 名册稳定后交出挂载点。按区域就绪仍属暂缓事项。
- **slot 渲染没有 Suspense 集成或逐 entry 惰性加载**——完整插件名册稳定后，渲染器才挂载根节点。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
