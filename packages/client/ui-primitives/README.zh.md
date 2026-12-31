---
description: "English | 中文"
kind: "package-library"
---

# @deepseek-ai/dsh-client-ui-primitives

[English](README.md) | 中文

纯 React 原子组件（零 cordis）：StateDot、DisclosureRow、ic_ds_* 图标、Button/Pill/Menu/Modal/Input/Switch、`ConnectionIndicator` 连接恢复控件、手机 Sheet 的 `MobileSheetBackdrop` 关闭遮罩、Toast 短时横幅、OnboardingSurface 首次使用接管层（portal 到 body 的遮罩加不透明展示层，在且仅在自身生命周期内保持 `#root` 为 `inert`）、markdown 家族（MarkdownText/JsonBlock）、共享的 `ImageLightbox` 图片模态、单行文件路径 `PathLabel`（目录弱化色、文件名主色、悬停显示完整路径；放得下时靠左对齐，溢出时在左边缘裁剪渐隐以保留文件名尾缀，路径或尺寸变化时重新测量）、自动聚焦的多行行内编辑器 `InlineEditor`（随文本与宽度增高，最多六行后滚动；Enter 保存，Shift+Enter 换行，输入法组合中的 Enter 不生效，Escape 取消）、只读 JsonTree 检查器、用于 portal presenter 的 `useMediaQuery` 视口钩子、`useAnchoredMaxHeight` 钩子（把底部锚定的浮层高度收敛到锚点上方的视口空间，并在 resize、scroll 与调用方提供的依赖变化时重新测量）、`useAnchoredPosition` 钩子（让固定定位的浮动面板跟住锚点：测量、偏移、按视口边距钳制，并在捕获阶段滚动、窗口缩放与面板自身尺寸变化时重新定位），以及支持可选 portal 面板 ref 的 `useDismissOnOutsidePointer`。代码块与 Read 块都会在进入视口前延迟语法高亮；首次进入后在本次挂载中保持语法启用。流式代码块只标记新完成的行，并保留有界的 React 行分组；未改变的围栏在定稿时复用流式树。可选择中的单行命令或参数文本 `CommandText` 保持该行逐字呈现并横向滚动，仅在溢出时携带本地化 `label` 以具名 group 进入 Tab 顺序。TerminalBlock、DiffBlock、ReadBlock、SearchBlock，以及 WebBlock 补齐原语集合。`rankByName` 是 `/` 菜单命令源与 skill 源共享的候选排序器：查询必须是名字的不区分大小写的有序子序列；前缀命中排最前，其次按对齐分数，再按来源顺序（[排名决策](../../../.agents/notes/implemented/feature/2026-08-04-web-slash-command-fuzzy-discovery.zh.md)）。`projectUserText` 将已发送的用户文本投影为内联纯文本片段与引用 chip，供消息气泡与命令输入回显使用：`@` token 按会话标签、文件或目录形状装饰，`/name` token 仅在调用方提供该步骤实际解析出的名字时才装饰，slash chip 以代码字体呈现并沿用使用方的字号，以及 `SecretText` 凭据脱敏行内节点：`projectUserText` 对识别到的密钥、令牌与带密码地址输出它，提供逐值揭示开关且脱敏不改动日志原文。`formatCompactTokens` 在窄区域中使用 K、M 后缀或调用方提供的本地化单位显示 token 数量。 远程 Markdown 图片在缩略图和原图视图中均省略页面来源。KaTeX 将用户指定的公式尺寸限制为 20 em。

工作区对话行和对话标题栏共用 `useTitleMarquee` 实现悬停滚动。向它传入单行文本元素的 ref，将返回的 `enter` 和 `leave` 绑定到接收指针事件的外层元素。文本元素本身需要裁剪溢出内容。

`Button` 将强调程度与尺寸分开。`soft` 变体为日常工具栏入口提供中性浅底和主文字色，并提供随主题变化的悬停和按下填充。`size="toolbar"` 统一使用 32px 高度、13/20 字体、6px 图标间距、12px 水平内边距和 8px 控件圆角；粗指针与紧凑布局保留 44px 点击区域和 14/22 字体。`primary` 继续用于更强的确认或提交操作。既有 `md` 和 `sm` 尺寸保持原有几何规格。

`Menu` 主列表在桌面使用锚点位置；可选的 `header` 固定在可滚动条目视口上方，可选的 `footer` 固定在下方；`listClassName` 允许消费方设置产品自己的列表几何约束，例如高度上限。768px 以下会使用 `--dsw-mobile-sheet-*` 变为遵守安全区的手机 Sheet，并统一提供遮罩和拖拽提示；可滚动菜单会把 header 和 footer 留在条目滚动区外，条目仍是可选择的 menu item，并保留相同的外部按下关闭和 Escape 行为。`Modal` 使用相同的 Sheet 呈现，并在打开期间把键盘焦点保持在对话框内。portal presenter 如果信息层级需要手机专属分支，应使用 `useMediaQuery('(max-width: 767px)')`；外壳内部组件继续使用 `data-viewport` 标记。共享弹窗焦点循环包含内嵌菜单内容，仅向通过 portal 挂载在弹窗之外的菜单让出遍历控制。 菜单和触发器拥有的弹层会在所属区域隐藏时关闭，包括通过键盘切换面板；关闭时保留新目标的焦点。前景弹窗取得焦点时，已打开的菜单会关闭，不会将焦点移回弹窗后方。 通过 DOM 元素定位的浮层菜单会跟随滚动、大小与位置变化。锚点被部分裁切或仅提供虚拟矩形时，会在菜单打开期间持续取样。

## 概述

使用 `dsh-client-ui-primitives`，通过共享 React UI 构建 Web 客户端控件并渲染 agent 输出。它提供标准控件、图标、锚定浮层，以及用于带 TeX 公式的 Markdown、终端输出、文件读取、差异、搜索、网页检索和 JSON 的渲染器。这些渲染器会丢弃原始 HTML、限制链接并解析 ANSI 转义序列，以处理不受信任的模型输出。组件不 import Cordis 运行时；调用方提供本地化 label，主题相关颜色使用 `--dsw-*` 设计 token。

## 目录

- [控件与对话框](#controls-and-dialogs)
- [悬浮卡片](#hover-cards)
- [Toast](#toast)
- [Markdown 渲染](#markdown-rendering)
- [终端输出](#terminal-output)
- [Read 渲染](#read-rendering)
- [Diff 渲染](#diff-rendering)
- [搜索结果](#search-results)
- [Web 检索](#web-retrieval)
- [JSON 检查](#json-inspection)
- [兼容性](#compatibility)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="controls-and-dialogs"></a>
## 控件与对话框

浏览器缺少 Clipboard API 时，文本复制会使用临时控件，随后恢复焦点与原选区。原生接口拒绝请求后停止复制。提供 FileMentionContext 时，用户文本只为所属工作区已确认存在的路径显示文件或目录标签。原消息保持不变。

`DisclosureRow` 保持嵌套操作与展开互不干扰，并为仅图标的展开控件命名。其粗指针目标在平板、横屏和紧凑布局下均保留 44 像素。`InlineEditor` 在组合输入期间将 Enter 和 Escape 留给输入法；`SegmentedControl` 也忽略组合输入及带修饰键的导航。

`Input` 和两种 `SegmentedTabs` 变体在粗指针和紧凑视口上保留至少 44px 的触摸区域。输入文字使用 16px，避免手机自动放大；强制颜色模式下仍显示输入框的焦点轮廓。启用的输入框在两种主题中均保留清晰边框，禁用时使用较弱的分隔线颜色。两种主题的占位文字均使用完全不透明的次级文字色，避免浏览器默认透明度降低提示的可读性。菜单快捷键提示和代码语言标签同样使用可读的次级文字色。当前分段被禁用后，Tab 可到达首个可用选项。

可交互胶囊、连接恢复、代码卡操作和块展开控件在宽触屏上也保留 44px 触摸区域。强制颜色模式保留胶囊选中状态、代码卡边界、恢复控件和凭据遮罩字符。行内凭据揭示控件保留周围文字布局。

`Menu` 的默认、密集与紧凑变体在粗指针设备上均保留 44px 行高；密度选项只改变文字样式和间距。Tab 可进入菜单搜索框。Home 和 End 在输入框中移动光标。触摸取消时面板复位。

`MenuSurface` 在 Web 浏览器中使用不透明主题背景，避免底层内容干扰菜单文字。原生 macOS 窗口保留半透明材质与独立背板；强制颜色模式使用系统画布与边框颜色。

成功、警告和危险标签在状态底色上使用主文本色。连接恢复文案使用相同的清晰前景色，图标和背景保留状态色。

`Switch` 的关闭态使用次要文本色绘制轨道边界和滑块。滑块位置也表示状态；禁用控件保留原生禁用行为并降低不透明度。强制颜色模式使用系统边界和滑块颜色。可见标签的 `htmlFor` 与 `Switch` 的可选按钮 `id` 相同即可关联。

`Modal` 和 `ImageLightbox` 将内边距计入共享的可视视口高度，避免手机键盘遮住浮层底边。默认 Modal 的标题和关闭控件保持在可滚动的描述与正文上方；`contentClassName` 设置该正文滚动区，页脚保持在其下方。标题与描述会对无间断文字换行。短视口收紧留白；浮层内部的可见高度不超过 200px 时，整张卡片滚动，避免固定控件挤掉正文。`headless` 调用者保留自己的布局与滚动所有权。`Modal` 内部的初始焦点使用 `data-modal-autofocus`；React `autoFocus` 会在返回焦点记录之前取代触发控件。`ImageLightbox` 在整个挂载期间保留原始焦点持有者，即使关闭回调发生变化。

`pinShortChrome` 使阅读和评审弹窗在可视高度为 180–320px 时将标题与页脚留在正文滚动区之外。高度更低时整张卡片滚动。

`useModalLayer` 隔离对话框所在路径之外的同级子树，并统一管理 `Modal` 与 `ImageLightbox` 的嵌套键盘所有权。背景元素不能通过 Tab 或辅助技术访问，前景菜单保留自己的键盘遍历。Tab 和 Shift+Tab 会跳过已禁用的控件以及 `tabindex` 为负的控件。底层对话框先关闭时，上层仍保持隔离，并将返回焦点转交给仍存在的原始触发控件。强制颜色模式为菜单、开关、分段选择及编辑器和 Markdown 焦点提供可见系统颜色边界；移动端行内编辑器至少 44px 高、文字至少 16px。

`RiskConfirmation` 通过 `Modal.overlayClassName` 将手机确认浮层放在其所属的 Session 设置面板及遮罩之上。取消后，焦点恢复到面板中触发确认的选项。

<a id="hover-cards"></a>
## 悬浮卡片

当锚点持有键盘焦点，或指针位于锚点或气泡上时，`Tooltip` 保持可读。指针离开锚点后，提示会短暂停留，方便移入气泡。在锚点和气泡之外按下鼠标或触屏时，提示立即消失，让新控件接收 Esc。Escape 会关闭普通和信息提示而不移动焦点，组合输入按键仍由输入法处理。没有悬停能力的触摸输入不会打开操作提示，信息提示则可通过 `openOnClick` 允许点击固定显示。重新定位时测量锚点的当前位置，并重新尝试首选方向。

`HoverCard` 通过指针离开宽限期，使采用 portal 渲染的预览在跨过与锚点之间的间隙时仍可触及。消费方还可传入 `copyText`：此时卡片为指针与键盘激活提供按钮语义，其无障碍名称会在 `copyLabel` 前缀后包含该值，通过包内剪贴板辅助函数原样写入该值，并且只有宿主接受写入后，才会临时将内容替换为 `copiedLabel`。与卡片相交的非折叠文本选区会阻止指针点击激活；成功反馈保持卡片原有高度，并随卡片关闭或在一秒后清除。Escape 会关闭打开的卡片。启用 `keyboardAnchor` 后，可聚焦的锚点获得键盘焦点时打开复制卡片，Tab 先进入卡片再继续在页面中移动，卡片获得焦点时按 Escape 会将焦点还给锚点。`copyLabel` 和 `copiedLabel` 采用 label prop，是因为这个 zero-cordis 原子组件无法读取应用 locale；省略 `copyText` 时，卡片维持只读且可选择文本的行为。历史依据见[已归档的悬浮卡片复制 Agent Note](../../../.agents/notes/archived/feature/2026-07-31-hover-card-click-copy.md)。

<a id="toast"></a>
## Toast

`Toast` 是顶部的短时横幅：滑入后满不透明度停留三秒，再用一秒淡出，随后调用 `onDone` 由持有方卸载。成功消息渲染 `role="status"` 以礼貌播报，其他消息使用 `role="alert"`；带可选的前置图标插槽，文案是必填 prop（零 cordis，由持有方本地化）。它经 body portal 渲染且 `pointer-events: none`，距视口顶部 120px，水平中心跟随可选的 `anchor` 元素（窗口尺寸变化时重测）——composer 传入自己的卡片，横幅因此在聊天列而非整个窗口上居中——不传则回退到视口居中。重复展示同一条消息需要重新挂载，持有方用每次展示递增的序号作为 key，让相同文案重新走完停留与淡出，而不是静默复用已淡出的横幅。`prefers-reduced-motion: reduce` 下去掉滑入，只保留延迟淡出。它的层级高于 ui-attachment 的图片灯箱，预览打开时报出的失败仍然可读。

行内操作沿用横幅的反色文字，以常显下划线标明可操作性；悬停加粗下划线，不降低文字不透明度。

<a id="markdown-rendering"></a>
## Markdown 渲染

`MarkdownText` 通过 React 元素渲染来自不受信任 assistant 输出的 GFM 与 `$…$`、`$$…$$`、`\(…\)` 和 `\[…\]` TeX 公式，公式由 KaTeX 排版并禁用受信任命令；块级同一行 `$$…$$` 是显示公式并支持 `\tag{}`。一个小范围的 micromark 扩展允许由星号标记、以标点结尾的粗体在紧邻的 CJK 文本前闭合，以适应 CJK 文本通常省略 CommonMark 所要求空格的写法；单星号强调、紧邻非 CJK 文本的情况、转义、代码与数学公式仍沿用上游解析行为。它会省略原始 HTML，让不支持的链接保持不可操作，并为 HTTP(S) 链接设置安全的外部链接属性，并在不发送 referrer 的情况下渲染采用绝对 HTTP(S) URL 的图片。当持有方传入 `pathImages` 词表时，可解码为本地媒体路径的图片目标会在定稿渲染时改写为可展示的 URL（与文件提及共用同一条流式门禁）；没有词表或词表拒收时，本地路径、`file:` URL 与不受支持的 scheme 会保留其 alt 文本。加载或解码失败会把图片替换为作者的 alt 文本，alt 为空时显示原始目标；`fileImages` 另提供本地化的失败前缀，图片源变化后会重新创建图片实例。链接内的行内代码沿用作者指定的链接目标。链接外完整内容为绝对 HTTP(S) URL 的行内代码会保留代码样式，并获得同样安全的外部链接；命令、非完整 URL、其他 scheme 与围栏代码仍不会成为链接。可选的 `fileMentions` 解析器让持有该组件的视图为命名真实文件的行内代码添加可点击入口：token 保留代码样式，并获得一个连接到解析所得 opener 的按钮，按钮带有解析器提供的无障碍标签和以完整路径为值的 `title`。渲染器绝不猜测哪些内容像路径：未解析的 token 保持不可交互；文件提及仅应用于已定稿的渲染（流式缓存不得固化可能过期的 handler）；锚点内的 token 也保持不可交互，因为按钮不能嵌套其中。流式 Markdown 会缓存末尾两个块之前的内容。顶层代码围栏从行首开始时，新分片可以直接延长代码文本和源码位置范围。可能闭合围栏的分隔符以及对已有文本的替换由 GFM 解析（[机制与 DOM 一致性约定](../../../.agents/notes/implemented/architecture/2026-08-06-web-markdown-incremental-ast-renderer.zh.md)）。`MessageText` 仍是用户创作内容使用的字面文本原语。`extractMarkdownPlainText` 为紧凑标签去除 Markdown 格式，默认保留原始 HTML 的字面文本。启用 `omitHtml` 可省略原始 HTML 节点，保留代码和比较表达式中的尖括号。标题在硬换行处结束，软换行折叠为空格。完整摘要保留代码缩进和表格空列。元素间距、响应式图片、表格、链接与行内代码使用与 deepsuite `@deepseek/md` 相同的 `--dsw-alias-markdown-*` / `--dsw-font-markdown-*` token。围栏代码块通过 `CodeBlock` 渲染（语言横幅、复制控件，以及对已注册语法使用 shiki）。在紧凑视口下，代码、读取、搜索、终端、差异、网页和 JSON 卡片使用单行紧凑的 chrome 或内边距，同时复制和折叠控件保留 44px 触控热区；长内容仍在卡片内部滚动，空围栏不会预留空白代码槽。公式渲染器加载期间或加载失败时，仍可阅读 TeX 源码。用户正文中，会话名称仅匹配文件名前缀时保留完整文件引用。

`hasMaskedCredential` 让草稿操作排除用户消息渲染时会遮蔽的文本。

引用块结束时，流式解析和完整解析都会保留之前的事件及其源码位置。[pnpm 补丁](../../../patches/micromark-util-edit-map@1.0.0.patch)只复制从首个编辑位置开始的那段事件。

[列表解析补丁](../../../patches/mdast-util-from-markdown@2.0.3.patch)一次插入所有列表项的起止标记。流式和完整解析都保留列表项顺序、空行和源码位置。

表格单元格换行时保留最小可读宽度。各列连同内边距超过可用宽度时，表格在消息栏内横向滚动。宽表格获得焦点时可用左右方向键横向滚动。MathML 提供无障碍表达式，TeX 注解以隐藏的元数据保留公式源码。在紧凑布局、粗指针或不支持悬停的设备上，宽表格无需先聚焦即可横向滚动。

金额、未闭合公式和无效 TeX 保留原文。如果源码中没有可能的公式结束符，定稿时沿用流式解析的 GFM 语法。公式可跨越软换行。聊天中的宽表在消息列内滚动，正文宽度手柄仍可操作。浮层随锚点和聊天正文高度变化调整位置。

`MarkdownDelegateProvider` 提供普通 HTTP(S) 操作与定稿文件链接的所有者回调。带修饰键的网页链接操作保留原生导航。本地目标解码百分号转义及可选的 `#L24` 或 `#L24-L30` 片段；不支持的 scheme、无效行号范围和网络共享路径不会变成本地文件操作。文件回调负责授权与渲染；没有回调时，文件目标保持普通文本。缓存的流式网页链接读取当前委派回调，不保留之前 Session 的回调。`ImageLightbox` 是共享的原图模态，带焦点恢复与 Escape 关闭。独立 Markdown 图片按钮的宽高至少为 24px，粗指针下至少为 44px，同时保持小图片的固有尺寸；粗指针下，原图关闭控件在宽视口也保持 44px。`HoverCard.inline` 让文件链接留在文本流内，复用共享的菜单质感、键盘可见焦点，以及不遮挡锚点的上/下侧定位；即使焦点已离开，Escape 也能关闭已打开的缩略预览。`fileImages` 提供解码后路径的解析器与完整图片标签：定稿后指向受支持图片文件的链接获得悬浮预览，独立的本地图片获得灯箱激活控件。只含图片的锚点保留其唯一导航目标。解析器只恢复完整的、未转义的、独立出现的、含裸空格且图片后缀明确的本地图片引用；代码与有歧义的目标保持字面文本。

`MarkdownText` 还接受 `variant="compact"`，用于推理等次要文本。它保留相同的完整、安全 Markdown 和增量解析器，仅收紧标题、列表、代码与表格的排版间距。代码栏保持普通文档流，避免遮挡所属折叠区的粘性折叠按钮。

`CodeBlock.toolbarLabels` 启用共享代码卡片的标题栏和间距。`ReadBlock` 与 `DiffBlock` 使用相同的标题栏：secondary 色的语言名称、复制与换行图标，以及悬停或键盘聚焦时的提示。语言缺失或不受支持时显示调用方提供的本地化代码块标题；混合语言的 Diff 也使用该标题。代码卡片共用字体和内容内边距。Read 行号槽宽适配返回的最大行号，Diff 行底色铺满整行可滚动区域，展开按钮保持为文字标签的宽度。换行开关的无障碍名称固定，通过 `aria-pressed` 暴露当前状态；其提示描述下一步动作。换行设置仅属于当前挂载的卡片，不改变复制的文本；代码围栏默认换行，读取和差异卡片则在启用换行前保留源码列位置。紧凑 Markdown 不使用此工具栏。源码预览传入 `toolbarLabels` 后，可用 `wrap` 跟随所属视图的换行设置，仅显示语言和复制图标；所属视图的 CSS 保留源码布局。

普通 `CodeBlock` 的复制按钮在粗指针下也保持 44px 触控目标，标题栏随控件和文字增高。

<a id="terminal-output"></a>
## 终端输出

`TerminalBlock` 将一条 shell 命令渲染为终端表层：命令的每一行各占一个提示行（缩短后的 `cwd` 标签只出现在第一行，因为视图只知道一个工作目录，而一个 `cd` 就会让后面的行去到别处，标签之后是该行）、命令输出、非零退出码或终止信号对应的状态胶囊，以及写入原始 `output` prop 的复制控件。一枚运行状态 `StateDot` 为整次调用标记一次，位于第一行，以脱离文档流的方式落在卡片以自身左内边距预留的落区中，因此它位于卡片盒之内、提示文字之左。它用到 `StateDot` 的三种状态——`running` 期间为追逐动画，与渲染状态胶囊相同的退出状态为红色，其余为绿色——因此卡片直接陈述其命令是否仍在运行，而不是让人从有无输出中推断；由于 `StateDot` 是 `aria-hidden`，它携带一处视觉隐藏的文本标签。无论多少行都只有一枚状态点是有意为之：退出状态属于整次调用，因此每行一枚就会声称一个视图并不携带的逐行结果。每个命令行经 `CommandText` 渲染：`white-space: pre` 并横向滚动，因此重复空格、制表符与缩进续行保持逐字且可选中；仅在溢出时该行才以具名 group（携带本地化 `commandLine(line)` 标签）进入 Tab 顺序——放得下的文本不产生 Tab 停靠点，而尺寸、文本与字体的变化会重新测量溢出且不丢失滚动位置。命令行获得焦点后可用左右方向键滚动。需要换行而非滚动的宿主可把 `--dsl-terminal-command-whitespace` 重绑定为 `pre-wrap`。ANSI 转义序列通过 `anser`（打进本包浏览器产物）解析为 React span；光标移动在剥除无显示意义控制符之前先重放进逐行的列缓冲，因为回车与退格**只移动**光标：单是 `100%` 加回车再加 `OK` 显示为 `OK0%`，而 spinner 随重绘写出的 `\x1b[K` 会擦掉尾巴，因此 `100%\r\x1b[KOK` 显示为 `OK`。行内擦除的三种参数形式都被遵循，光标按终端列推进（8 列制表位；emoji 与 CJK 占两列；组合标记不占列），SGR 状态按单元格归一化存储，与终端一致，并跨行延续、在行结束时的状态处收束；基础 16 色前景色映射到 `--dsw-*` token，而 256 色板与真彩色值按字面 rgb 透传。输出保持 `white-space: pre` 并支持横向滚动，因此按列对齐的输出保留其对齐而不会软换行；超过 `maxLines`（默认 16）时折叠为头部切片加尾部切片，由展开按钮控制。原理：[Web 终端卡片笔记](../../../.agents/notes/implemented/feature/2026-07-28-web-terminal-card.zh.md)。从宽字符任一单元格开始擦除都会清掉整个字形。

`running` 保持已经收到的输出可见，同时保留运行中指示；没有输出的运行中命令只显示提示行。复制在结算后可用。显式 `exitCode: null` 显示本地化的无退出码状态，绝不表示成功；信号优先于退出码。省略退出码时保持既有呈现方式。外层行已显示执行结果时可设 `statusPill={false}`。

复制与输出展开控件在粗指针设备的所有视口宽度下均保留 44 像素触控目标，包括横屏和平板布局。

<a id="read-rendering"></a>
## Read 渲染

`ReadBlock` 将返回的文件窗口渲染为带行号、语法高亮的代码表层：一个粗体路径（或 presenter 提供的标题）横幅加复制控件，其下是内容行，行号槽里是文件自身的行号（窗口化的 read 保留文件本身的编号，因此偏移之后的 read 从大于 1 处起始）。`totalLines` 超过窗口行数时画出 `showing N of M` 提示；超过 `maxLines`（默认 16，与 TerminalBlock 相同的切分算法）时折叠为头部切片加尾部切片，由展开按钮控制。折叠时仅为可见头尾准备行节点；展开与复制使用完整返回窗口。高亮走与 `CodeBlock` 相同的 shiki 路径，在首次进入视口前延迟，并保留跨折叠行的语法上下文。原理：[Web read 卡片笔记](../../../.agents/notes/implemented/feature/2026-07-30-web-read-card.zh.md)。

<a id="diff-rendering"></a>
## Diff 渲染

`DiffBlock` 以中性共享上下文及独立的删除行（`- `，error token）和新增行（`+ `，success token）渲染文件改动。有界比较为每处变更保留前后三行上下文；超过 256 次编辑预算时，将完整的新旧片段显示为替换。`└ +A -R · N file(s)` 页脚统计实际呈现的增删行数，不受折叠状态影响。新建（`oldText: null`）没有删除侧。每个文件有粗体路径头，同文件的后续 hunk 以 `⋯` 分隔。行保持缩进并支持横向滚动；超过 `maxLines`（默认 16）时，正文显示头尾片段和展开控件。复制包含完整的带前缀 diff、中性上下文及路径头。几何与剪贴板控件位置遵循 [Web diff 卡片记录](../../../.agents/notes/implemented/feature/2026-07-30-web-diff-card.zh.md)；[有界比较与终端状态记录](../../../.agents/notes/implemented/bug-fix/2026-09-22-bounded-diff-and-terminal-state.zh.md) 说明比较和状态决策。

`diffTotals` 为折叠摘要提供与展开卡片相同的有界比较和行终止符规则。

<a id="search-results"></a>
## 搜索结果

`SearchBlock` 渲染一次已完成的搜索，并通过 `kind` 判别，由一个组件处理两种结果。`matches`（grep）将每个文件显示为粗体路径头及其 `lineNumber: line` 行，各文件组均可折叠；`paths`（glob）显示扁平的路径列表。两者都摊平成一个行列表，由高度上限对其做头尾切片（默认 16，与 `TerminalBlock` 相同的切分算法），且都不软换行：较长的匹配行或路径会横向滚动而非折行。当工具截断结果时，banner 摘要会包含截断前的总数（grep 为 `显示 X / 共 N 处匹配 · K 个文件`，glob 为 `显示 X / 共 N 个路径`），使卡片绝不把截断后的结果呈现为完整结果；无论是否触及上限或哪些组处于折叠状态，复制控件都会写入完整的结构化结果。几何结构与 `CodeBlock`/`TerminalBlock` 一致。原理：[Web 搜索卡片笔记](../../../.agents/notes/implemented/feature/2026-07-30-web-search-card.zh.md)。

<a id="web-retrieval"></a>
## Web 检索

`WebBlock` 渲染一次已完成的 web 检索，用一个组件绘制 `web` 渲染意图的两种 kind（由 `kind` 判别）。`search` 在有序引用列表上方显示可选的提供方回答（通过 `MarkdownText`）：每个 source 是一个安全外链，以其标题为标签，或以其主机名为标签，当 URL 无法解析或没有主机名（`file:`/`data:` URL）时回退到原始 URL，因此标签绝不为空；其下渲染 snippet 与发布日期。只有 http(s) URL 会成为锚点（设置 `target`/`rel`）——这是 `MarkdownText` 对不受信任链接所用 allowlist 的 http(s) 子集（该 allowlist 还允许 `mailto:`，此处排除）；任何其他 URL 渲染为纯文本。整份列表渲染在一个定高滚动容器里（`max-height: 320px`、`overflow-y: auto`），因此超出该高度的列表在原地纵向滚动，而不是把卡片撑高；`<li value>` 固定每个 source 的引用编号，从 1 起连续，而不依赖 `<ol>` 的隐式计数。当一次 search 合法地返回无 answer 且无 source 时，卡片显示一个明确的空状态提示，而不是空的 `<ol>`（chat 行不呈现原始 result content）。`fetch` 显示一个紧凑摘要：带链接的最终 URL 及其 HTTP 状态。两者都会标记一次被截断的检索。原理：[Web result 卡片笔记](../../../.agents/notes/implemented/feature/2026-07-30-web-result-card-frontend.zh.md)与[来源滚动笔记](../../../.agents/notes/implemented/feature/2026-08-03-web-search-source-scroll.zh.md)。

<a id="json-inspection"></a>
## JSON 检查

`JsonTree` 提供只读 JSON、键盘导航，以及值、JSON 与属性路径复制。方向键访问标量与可展开行；Enter 或空格切换容器展开。聚焦或触摸行后显示独立的默认复制与复制选项按钮。Shift+F10 或菜单键打开相同选项，Escape 将焦点返回复制选项按钮。顶层括号提供整个文档的复制入口，也支持空对象；该目标独立于数据的横向滚动宽度，保持紧凑且可触达，触屏下至少为 44 像素。折叠预览最多显示两层，每层最多四个对象字段或五个数组项；更深的容器以省略号呈现，不读取其子项值。展开容器会显示所有条目，复制始终包含选中值的完整内容，不受预览限制。 窄预览可设置 `--json-tree-inline-size`、`--json-tree-white-space` 和 `--json-tree-overflow-wrap`，使值在可用宽度内换行。复制反馈归发起行所有，切换行时清除。

<a id="compatibility"></a>
## 兼容性

`useMediaQuery` 为每个查询复用一个原生监听器，并在旧版 WebView 中回退到 `addListener`／`removeListener`。`holdInert` 在可用时使用原生 `HTMLElement.inert`，同时在浮层占有页面期间保持 `aria-hidden` 与 tab 停靠点安全。每个元素引用计数持有者，允许乱序释放；最后一个持有者退出后才恢复原来的 inert、ARIA 和 Tab 状态。主题样式会先定义 `100vh` 视口回退，待 layout 插件发布可视视口高度后再覆盖。`relativeTime` 把某个时刻归入紧凑的"单位＋数量"桶，使所有为会话标注时间的界面对同一时刻给出一致读数；具体文案保留在各插件自己的词典中。

`ComputerBadge` 以弱化的电脑图标和名称呈现归属。纯展示不产生按钮、卡片背景或额外键盘停靠点；调用方明确提供详情或操作时才增加传送菜单。调用方提供已验证的资源归属，菜单操作保留固定目标。菜单保持在所属对话框内，使焦点仍能访问其条目。交互控件保留共享触控尺寸；纯名称截断时通过完整可访问文本和提示展示全名。

<a id="model-experience"></a>
## 模型体验

无。该包是浏览器端 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **流式期间跨边界引用解析被推迟**：定义落在增量冻结边界另一侧的引用式链接或脚注，在回复流式输出期间渲染为字面文本；定稿时的全量解析会将其解析。内联链接以及在同一次解析内完成解析的引用不受影响。
- **字形级图标是重新绘制的近似版本**：鱼形标志（以及 ui-conversation 持有的闪光图标）来自字体字形，而本地设计数据无法导出其矢量几何；在获得精确导出路径前，使用手工重建版本代替。
- **Pill 与 Input 没有设计来源**：两个原子组件均自行定义；与其相似的侧边栏搜索字段和视图标签条由消费方组合，不是这些原子组件。
- **StateDot 没有 `Active` 变体**：支持的状态为 done、warning、ongoing 和 error。
- **面向用户的文案经 label props 本地化，默认值为原中文字面量**：这些原子组件是 zero-cordis 的，拿不到 `ctx.locale`，因此 `HoverCard`（`copyLabel`/`copiedLabel`）、`TerminalBlock`（`labels`）、`CommandText`（`label`）、`JsonTree`（`labels`）、`CodeBlock`（`copyLabel`/`copiedLabel`）、`MarkdownText`（`codeLabels`）、`JsonBlock`（`truncatedLabel`）、`ConnectionBanner`（`label`）和 `Modal`（`closeLabel`）都把文案作为可选 props 接收。已本地化的插件用自己的 `t` 席位传入字典驱动的 label；什么都不传的消费方得到的就是这些默认值。`WebBlock` 尚未跟进这一模式：它的来源列表截断提示与 fetch 截断提示、以及空搜索提示仍是内联中文，待同样的 label-prop 处理。
- **`TerminalBlock` 不是终端模拟器**：它渲染已结束或仍在运行的命令输出，而不是交互式会话：SGR 颜色与属性会被遵循，进度行所用的行内光标移动同样被遵循——回车、退格、行内擦除、制表位与字符宽度。绝对光标定位、清屏与备用屏幕序列会被剥离。基础 16 色中的洋红与青色没有对应 token，保持字面 rgb。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
