---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-general

[English](README.md) | 中文

设置外壳、无特定功能归属文案与持久化产品引导 namespace。它以触发控件和模态设置面板占用 `sidebar.settings`，把 `settings.section` 账本投影成导航（若存在同 id 的 `settings.section.icon` 条目则优先渲染，否则回退到内置图标）、把 `settings.onboarding` 账本投影成每次只挂载一个步骤的引导流程，并在设置页面上注册所有不属于单一功能的内容：触发器、标题栏与关闭控件内容、本地配置文件操作，「通用」分区及其 `settings.general.item` slot，以及 `settings` 字典。它的侧栏触发器遵循共享的页脚行节奏，并位于独立的账户设置区；紧凑与粗指针布局仍保留 44px 触控热区。设置标题栏随操作控件的高度伸展，确保它们和分区正文各自可达。低高度横屏使用完整可用视口，导航与分区内容分别滚动。浮层 portal 到 `document.body`，打开期间将 `#root` 设为 inert；768px 以下是全视口页，分区列可滚动，compact 侧栏抽屉的 `transform` 无法裁切它。它渲染进的那些 slot 类型归 ui-settings——设置领域底座——所有；只有外壳自身的契约类型放在这里，因为它们引用 ui-sidebar 的 slot 类型，而底座不得依赖任何 `ui-*` 包。归具体功能所有的行（「权限」、「语言」、「外观」）、分区（「模型」）和条件式首次使用引导步骤仍由各自的功能包提供。

外壳不自带引导文案：所有文本都来自注册方。导航 label 可以是跟随语言的 thunk，因此导航投影经 `resolveSlotLabel` 解析，并在分区账本更新或 locale revision 变化时重新渲染（`ctx.get('locale')` 可选读取，无硬 locale 依赖）。首次使用引导记录按升序投影，每次只挂载一个步骤；可见步骤自行持有弹窗框架和应用根节点 `inert` 生命周期。已挂载但仍在判定私有事实的步骤渲染 null，因此判定期间不绘制也不阻塞任何内容。当前注册方会收到该条目的 id、`complete()` 和 `openSection(id)` 回调；完成或跳过当前步骤后，所有权转交给下一项。持久化完成状态、能力就绪状态、文案、变更操作以及可见包装均由注册方持有，因此独立注册的流程无法堆叠，外壳也不会成为第二个配置事实来源。宽屏触发器行还显示连接恢复指示器：generation 失败时提供立即重连，成功恢复后短暂显示状态确认；关闭对话框会把焦点还给触发器，包括浏览器点击按钮时不会自动聚焦的指针操作。

客户端构建提供非空白版本号时，常规设置会显示已安装的版本。

「显示代码工作视图」显示已生效的偏好。偏好仍在加载或处于只读状态时，开关不可操作。

回环浏览器通过 `settings.describe` 加载提供方的 `hasDocument` 能力，且只有在 Host 确认可准备好一份由提供方持有的本地文档时才渲染**打开配置文件**。该操作发送无路径参数且仅限回环访问的 `settings.openDocument` 请求；Host 会再次解析提供方路径、在文档缺失时将其创建出来，并交给原生文本编辑器（macOS 上使用 `open -t`，绕过浏览器文件关联；Linux 和 Windows 上使用桌面文件关联；WSL 上经 `wslpath -w` 转换后使用 Windows 文件关联）。打开失败时该操作仍可使用，并渲染本地化错误。临时读取失败或 Host 拓扑变化后，重新打开对话框或重新连接会刷新可用性。公网页面从不注册宿主原生操作，也不发起 `settings.openDocument`；已认证 Gateway 仍可通过共享镜像为设置行发起 `settings.describe` 读取。

宿主端在用户设置 seam 中注册 `ui-onboarding`，使仍携带 `welcomeNoticeVersion` 的既有设置文档继续有效。没有任何 GUI 步骤读写该字段；外壳本身仍不持有产品策略。

`shell.overlay` 条目 `host-release-change` 在连接的 Host 提供的 release 与页面启动 release 不同时询问是否刷新。它在其 hooks 隔间绑定 `ctx.modules.entries.releaseChange`，并接收两个回调：一个调用 `ctx.modules.entries.dismissRelease()`，另一个刷新页面。对话框画出 Host 已完成的切换与页面待完成的切换——两端版本号不同时显示版本号，否则显示 commit——期间页面不应用该 release 的任何插件更新；哪个 release 算当前由 [Client Modules](../modules/README.zh.md#host-release-changes) 拥有。

## 概述

使用本包可为 dsh Web 客户端提供 Settings 面板、连接恢复控件、由功能包贡献的导航，以及依次进行的首次运行引导。用户可以从侧边栏打开面板、立即重试失败的连接，并在宿主为回环浏览器提供本地配置文件时访问该文件。各功能包提供自己的设置行、分区和引导步骤；本包提供共享的界面展示，但不添加引导文案或「通用」分区的内置行。

## 目录

- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

无。该包是浏览器端 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- 客户端构建提供非空白版本号时，本插件会在「通用」分区显示已安装的版本。各项功能的设置行仅在对应的插件挂载时显示。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
