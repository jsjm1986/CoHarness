---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-conversation

[English](README.md) | 中文

会话领域：骨架（标题栏／标签页／编辑器／空状态）、聊天视图（分组步骤摘要流、流式尾部隔离与轮次状态）、编辑器 dock（与输入区一同 sticky 的会话统计行）、输入区 dock（队列行加 todo 计划条）、详情壳层，以及按 scope 寻址的 ConversationController。工具展示属于 [`ui-tool`](../ui-tool/README.zh.md)。 每个输入框由会话作用域和对话插件共同持有。任一方卸载时会移除输入监听并释放草稿租约。视口会等待依赖插件清理完毕，再释放暂存窗格。登记访客发送的消息显示记录中的发送者和「分享访客」标识。

会话状态按钮在面板关闭时仍显示进行中和待处理的数量。面板初次使用时收起，展开后在宽窗口停靠于正文旁，在窄窗口临时覆盖正文。浏览器按已验证的账号保存停靠、分区排序和折叠偏好。插件通过 `ctx.sessionPanelActivities.register` 注册可订阅的活动，并用 `ctx.effect` 管理释放函数。最后一个视图卸载时会取消订阅。

输入框为空时，按上方向键可召回已加载的最近一条用户消息，跳过跨对话转发的内容。上下方向键跳过相邻的重复消息，手动编辑后退出历史浏览。选中单条消息中的文字并点击「引用到输入框」会向当前会话追加 Markdown 引用。选区包含思考行时不显示引用按钮。拖入的会话经过目标会话的解析器确认后才会变成引用。这些操作均不发送消息。

`conversation.input.placeholder` 链按会话 ID 为可编辑的空输入框提供提示。没有匹配项时，默认提示仍是输入框的无障碍名称。`conversation.chat.user-actions` 在已持久化且有明确轮次起点的用户消息旁为复制按钮添加同级操作。宿主提供正文、附件数量、轮次起点序号和可用的消息 ID。分支会话在最后一个标记继承的 `session/end-seed` 处显示历史分隔线。

打开聊天时先显示最近一页。运行中可显示标有「预览」的上轮提问、上轮回复及本轮提问。只读预览在本轮结束后保留，直到原文到达或新一轮开始。本地回显只替换提交 ID 匹配的预览。跨对话消息标注发送方类型。消息气泡与轮次预览均隐藏模型使用的标记。轮次不完整时，仍可按所选的工作详情模式查看已加载的步骤。只有已结束且有展开控件的轮次才可整轮折叠。

使用「补齐本轮」定位缺失的轮首，使用「加载更早」查看更早消息，加载失败后可点「重试」。运行中和窄窗口内也能使用这些控件。空闲时滚到顶部会自动请求更早一页。除非主动跳转到某一轮，加载更早消息时保留阅读位置。跳转等待期间即使本轮已结束，仍定位到提问处。主动回到底部会取消待执行的跳转。

当前轮次满一秒后，COHARNESS 活动指示旁显示用时。轮次结束后，助手回复页脚显示总用时。

在多电脑模式下，标签页在所选 Runtime 准备会话时即可输入，收到回执后才把文字交给目标会话。准备中断后，当前标签页在单会话视图和工作台都提供「继续草稿」入口。已确认的草稿和引用保存在所属节点。复制标签页后，首次编辑会使用独立的写入标识。提示词持久受理后即可继续输入，已提交轮次和附件仍按事件更新。 预设或插件准备失败时，页面保留可见草稿，并提示先请管理员检查再重试。状态只使用本地化类别，不展示服务端诊断。既有 `data-conversation-intent` 对应准备操作 ID，`data-intent-failure` 只提供安全类别。 已验证的页面在连接重新校验期间，在当前编辑器保留本页编辑过的输入。仅在账号、会话、Runtime 和电脑相符后恢复同步。已恢复的个人对话可在 Host 描述到达前接受编辑。标签页会保留这些文字，直到核验到同一归属。

压缩（compaction）在检查点自身的消息流位置渲染为一行折叠标记，不替换其上方的 transcript（文本记录）。自动压缩使用「上下文已压缩」标题。自动压缩进行中会显示运行行，直到结束；失败时留下一行，说明稍后重试还是已经暂停；取消时不留痕迹。每个已加载对应 `compaction/summary` 事件的完成标记都会显示被替换条目数量和估算 token 数量，并可点击展开摘要。手动 `/compact` 开始时显示为运行中的 `compact` 行；成功结算后，其显式摘要事件引用会在保持同一 React key 的前提下把该命令折叠进检查点行。完成的检查点静止时保留上下文压缩（context compaction）图标，仅在悬停或键盘聚焦时将其替换为收起／展开指示图标。输入被拒绝、没有可压缩历史、取消和失败时仍使用通用命令行及处理器撰写的文本。配对绝不依赖相邻关系，因为压缩运行期间可能注入持久上下文。面向模型的带框检查点载荷绝不渲染；被引用的 `compaction/summary` 事件位于已加载窗口之外时，检查点仍然可见但不可展开。

常驻会话壳会跨无会话与会话状态切换而保留。没有当前会话时，它会锁定消息操作，并让整张虚线编辑器卡片成为根作用域 `conversation.hero.workspace` Workspace picker 的入口；textarea 保持只读且支持键盘操作。Hero 前方的标记是独立的根作用域 `conversation.hero.brand.mark` slot，未被占用时回退到 CoHarness 标记。选择 Workspace 会打开该空间最新的可见历史会话；没有历史时才连接或复用由 Host 拥有的空白会话，而且不会替换会话壳。根组件始终拥有同一个滚动容器与 Hero／编辑器子树；首个会话到达时，彼此独立的严格会话页头和主体 outlet 只填入各自区域，因此 Workspace picker、滚动主体、编辑器 seat 与 textarea 都保留原有 React 和 DOM identity。Hero 中存在未发送草稿时，切换 Workspace 会先要求确认；确认只对当时的草稿生效。切换期间编辑或更改附件后，草稿留在原会话。目标会话已有内容时，转移会保留两边的草稿，包括编辑器挂载前保存的文本。同一运行时的空白目标可接收未更改的草稿——文本加上在目标会话重新铸造的结构化引用记录——以及已就位的图片与已完成的文档草稿；仍在上传中的文档无法在不停用其传输的情况下迁移，因此保留在原会话中。活跃阶段，会话标题栏作为普通列 chrome，仅显示当前会话标题和视图标签；fork 谱系仍保留为会话数据，不投影到标题栏。其下滚动容器（`data-conversation-scroll`）承载流动排版的各视图与 sticky 编辑器栈（统计 dock＋输入区 dock＋输入栏）。该滚动容器无条件预留自己的滚动条槽，选用编辑器 overlay 的视图也仍把它保留为滚动容器，因此无论对话记录是否滚动、无论展示哪个视图标签，输入卡片都保持同一个横向位置（[决策](../../../.agents/notes/implemented/bug-fix/2026-08-04-composer-tab-gutter-reservation.zh.md)）。textarea 上的滚轮会链式处理：限高草稿先在本地滚动，到达边缘后再转交给该宿主。只有 Safari 会在原生编辑缩短草稿并留下陈旧软换行溢出时执行绘制前恢复；草稿增长、程序化更新与其他浏览器都不会为这项恢复读取布局（[决策](../../../.agents/notes/implemented/bug-fix/2026-08-13-safari-textarea-soft-wrap-reflow.zh.md)）。

滚动区域在未被覆盖的两侧边槽中提供窄版内容宽度拖拽手柄：每条静置 hit 条是 10px、仅响应主按键的目标，停靠在内容列外侧 24px 处，并以 24px 安全区抵住窗口边缘为上限；其上有一条安静的 2px 指示条，仅在被捕获的拖拽期间跟随指针。只有 View 中具体绘制的元素可以提升到静置手柄之上；透明的全宽包裹层保持在下方，绝不认领空白边槽。Chat 将该规则应用到表格元素，而受列约束的工具卡片无需提升。手柄上的滚轮动作会转发到对话滚动容器，像素、行与页增量都换算为该容器自身的单位，Ctrl+滚轮保持浏览器缩放手势。sticky 编辑器在其整条底部带内位于静置条之上，已捕获的拖拽会将其指示条抬升到该带之上直至释放（[手柄样式](src/client/skeleton/ConversationRoot.module.css)）。填满时选择固定宽度会先保存宽度。任一写入失败时，控件显示已保存的值和可重试的错误提示。键盘调节与无障碍读数均按可见宽度计算。输入框边缘转交滚轮时保留 Ctrl 缩放，并按目标视口换算行或页单位。

没有当前会话且初始工作区仍在加载时，页面保留编辑器并居中显示加载指示。桌面端仍可选择工作台。已有当前空白会话时，历史读取期间仍显示 Hero；确认没有工作区、取消或选择失败后，恢复普通操作入口。

Hero 本身就是“新建对话”入口——它的编辑器即草稿——因此工作区行只保留 Workspace 选择器（使用作用域图标而非文件夹，避免与工作台的文件控件并置时被误读为文件操作）。选择 Workspace 仍然优先打开历史；明确的新建会话操作保留在侧边栏入口和每个真实 Workspace 行上，走既有的空白会话复用路径，因此选择历史会话后不会失去开始新聊天的入口。

`conversation.hero.agentPreset` 插槽接收可选的 Session ID，预设控件据此访问所选 Runtime。

别的插件可以经 `ctx.conversation.blocks` 让某个会话的编辑器变为惰性：它设置一个携带自己本地化理由的 block，输入栏就渲染同一个禁用的 textarea，并把该理由作为 placeholder——复用无 Workspace 时的那套姿态。推送方向是约束而非偏好：知道某会话发不出消息的插件（ui-model-selection，在没有适配器服务其路由时）本就依赖本包，因此本包读不到它们。模型 seat 是 block 唯一保留可用的控件——这份约定里的每个 block 都靠选模型来解除，把它一起锁上会让编辑器索要它自己拦下的那件事。block 只是提示性设计；无论客户端禁用了什么，宿主都会拒绝一个它无法路由的提示词。两者同时成立时以无 Workspace 姿态为准，因为选 Workspace 是更靠前的前提。

手机顶栏显示对话标题。下一行可切换「对话」和「轨迹」。轻触 **…** 查看「对话状态与操作」。此菜单不显示工作台入口。Chat 流会在最后一行下方预留实际悬浮重叠的 composer 高度；compact 统计 dock 只显示轮次／步骤摘要与统计入口，完整耗时和 token 分组在手机 Sheet 中展开，从而不挤占阅读行。ContextMeter 明细也使用同一套 Sheet 几何。输入触发器、命令和模型选择菜单使用共享的手机 Sheet 几何，同时保留既有焦点和提交路径。

回到底部按钮位于正文旁的行末留白区。紧凑布局保留轮次统计和顶栏辅助操作的无障碍名称与操作入口。统计浮层以可视视口限制高度，详情可滚动。已加载且展开的行始终可用于浏览器查找、跨行选择和轮次导航。导航摘要在 160 个 UTF-16 单元内保留完整字素。以触控为主或启用减少动态效果时，回到底部按钮跳过入场动画。触屏上每个可见的轮次标记独占 44px 高的一行。仅当侧边留白能容纳标记和可能出现的宽度调节柄时，导航栏才会显示。视口较矮时，可在输入区上方滚动阅读展开的上下文。

键盘弹出后，如果剩余高度不足以同时显示会话标题和输入区，对话根容器允许滚动隐藏标题。内容区在剩余框架高度内保留最多两行触摸目标所需的高度，使各宽度模式下的草稿输入区仍可滚动到可见位置。当输入区达到自身滚动视区的高度时，它进入普通文档流；正文尾部和悬浮导航不再为已不重叠的输入区预留空间。输入区与滚动视区的尺寸变化都会更新这一判断，包括浏览器页面缩放和面板调整。工作台每行保留面板标题与输入目标所需的高度；键盘占据更多高度时，可滚动工作台将工具栏移出视区。

会话宽度、输入区高度和滚动视口可用高度使用 ResizeObserver 提供的尺寸。工具栏先测量各控件分组，再更新裁剪标记，有空间时恢复标签。输入区高度和裁剪状态在动画帧更新，卸载时取消待执行的测量。窄屏紧凑布局或粗指针布局下，输入框、可见文字和测高层共用 16px 字号。

`ctx.conversation.firstEditableComposer` 在客户端生命周期内报告首个已绘制且可编辑的输入区。插件可通过这个只读快照，在用户能够输入后安排可选工作。

以触摸为主要输入方式时，打开会话或解除输入锁定后，由用户主动聚焦输入区来唤起键盘。桌面输入区恢复焦点，并在内部将光标滚动到可见位置。

输入区使用半透明的选区底色，让浅色和深色主题下选中的草稿文字与行内引用都保持可见。

触屏横屏视口高度不超过 320 CSS 像素时，输入区向软键盘请求显示「发送」操作。该操作走现有的 Enter 提交流程，包含输入法候选确认保护。编辑器始终支持多行草稿和 Shift+Enter 换行。

文字输入区在鼠标操作时至少高 24px，触摸操作时至少高 44px；触摸编辑器控件保留完整尺寸。320px 宽度下，相邻图标控件缩小点击区域之间的间距；额外控件可换行。上下文用量入口和“回到底部”操作在平板与横屏布局下保留相同触摸尺寸。

对话服务提供 `IConversation.canAttachDocument` 做实时预检，提供 `IConversation.attachDocument` 接收文档。两者均遵守会话移除、输入锁定、输入框阻止状态和同步的 `conversation/document-admission` 事件；授权插件返回 `deny` 拒绝，其余情况返回 undefined。文档管理器使用 `attachDocument`：它把已有持久 `docId` 作为就绪的输入框草稿加入对话，不会再次上传。移除管理器加入的文档只释放浏览器草稿元数据，存储中的文档仍可供历史记录和之后的会话使用。

文档上传、完成后的引用和草稿删除都跟随所寻址 Session 的 runtime。可恢复上传的全部 HTTP 与 XHR 请求携带同一个已验证账号和 runtime，恢复元数据按该归属隔离。Session 所有者失效时，不能回退到页面引导 runtime 的文档存储。

浏览器标签页暂停绘制时，文字和已附加的文档引用仍可发送。编码图片前，可见的输入区会先显示待发送消息。切到后台后仍会继续编码。

根作用域的 `conversation` 入口声明 `conversation.content`（允许当前 Session 缺席的 Component Factory，其 `views` 局部位置默认渲染 `conversation.session`），以及可选工作台使用的工具栏、空状态、面板头和侧栏显示偏好 slots。它的 `conversationViewport` Cordis 能力通过 `slots.bindStore()` 与入口共享已声明的根级 store。提供方使用当前 Session 列表和归档列表校验恢复的 Session ID，最多保留四个面板，并协调额外历史窗口而不取消任务。已注册的工作台控件在其他主面板显示时仍持有这些窗口。单会话模式、贡献卸载和已验证身份撤销会释放额外窗口；保存的具名成员保留，不随传输撤销而删除，恢复前须重新通过目录验证。若第 3 版记录的所有具名布局均无面板，则恢复时无需读取账户目录。具名工作台的选择独立于面板变化持久化，即使两个布局的面板、焦点和比例完全相同也会保存选择。切换布局会选中其中已验证的活动 Session；复制时保留活动面板及其比例。旧布局等待完整身份验证时发布 `pendingIdentity`，在对账完成前拒绝布局编辑，不会把未保存的改动报告为成功。显式 SessionProvider 实例保留各面板独立的标准 props 和 store；卸载工作台贡献后恢复单会话渲染。[工作台包](../ui-workbench/README.zh.md)负责 Workspace 选择器和面板操作。

在 Workbench 的标签和堆叠布局中，每个包含展开面板的行都会填满可用宽度。一个展开面板与 46px 折叠身份细条并排时也如此。这些呈现方式保留已保存的面板比例，面板回到更宽的一行时按该比例分配相对宽度。关闭聚焦窗格时优先选择已展开的窗格。若剩余窗格全部折叠，则展开选中的相邻窗格。删除当前工作台后，回退布局会恢复已保存的焦点。选中的窗格可用后，会话快捷键也作用于该窗格。

包含展开面板的行共享工作台滚动区的可视高度。原生横向滚动条会减少行的可用高度。完全折叠的行按内容高度布局。

Chat 业务行是彼此独立的注册表贡献，不是封闭的内建联合。Client 插件通过 declaration merging 增加类型化 `ChatNodeDataMap` key，在 `ctx.conversationEvents` 上注册 `ConversationNodeDefinition`，再向 `conversation.chat.node` 注册匹配的 keyed renderer；它无须修改会话 fold 或中央 renderer switch。稳定事件 id、append/prepend 回放、Location data 与 renderer 约束见 [Conversation Node 实操手册](../../../docs/cookbook/adding-a-conversation-node.zh.md)。

审批通过本包声明的链条接管编辑器：`ApprovalPanel` 注册为按选择器路由的 `'conversation.composer'` 配置项（ui-user-questions 模式），在审批等待未决期间取代 InputBar 占据编辑器（琥珀色条、工具名称、独立的理由——询问方提供 `displayReason` 时经本项注入的 locale 席位解析其本地化文案，否则用审计 `reason`——来自运行中调用的配对 shell 命令或格式化的非 shell 参数、一次性的拒绝／允许）。`contract/slots.ts` 中的 `PendingApproval` 领域面在运行时 `PendingWait` 载体之上拥有 wire 编码——带审计关联的 `ApprovalResponsePayload` 值；广播的 `approval/resolved` 帧使等待落定并恢复编辑器。运行时 manager 会将所有审批或问题等待通过 `SessionSummary.pendingInteraction` 投影出来，未实例化的会话也不例外；`ui-workspace` 负责其侧边栏呈现。未决等待完全离开消息流：问题（ui-user-questions）与审批（ApprovalPanel）都经编辑器接管作答，不再保留只读占位卡。编辑器底行的 Access 席位挂载 `PermissionSelect`，由 host 计算的 `permissions` 投影经标准工具包 `useProjection` 供数（key 缺席即隐藏 chip）；chip 打开 Menu 原语下拉，内置 preset id 通过当前 locale 解析，部署自定义名称保持原文；普通安全预设会立即经输入栏注入的 `command` 回调提交 `/permission <preset>`，而 `danger-full-access` 使用本地化的完全权限标签，选择后先打开页面内的 Modal 风险确认。用户勾选确认项前启用按钮始终不可用；取消、Escape、关闭按钮与点击遮罩都不会提交命令。审批提交失败时显示行内警告，原决策按钮恢复可用以供手动重试。审批详情不会超过会话滚动容器的高度；较矮面板中的整张卡片可滚动到操作区。作答后的审批正文保留完整对比度；状态色用于提示条背景与色点，状态和失败文案使用主题主文字色。手机会话设置使用共享弹窗焦点循环，紧凑输入区的扩展内容换行时避开模型和发送控件。

插件用稳定的 `id` 向 `conversation.session.header.titleMeta` 注册状态。每次注册的内容整体收纳，包括纯文本和多个并列元素。各项按 `order` 从小到大排列，同值按注册顺序显示。负值留给实时活动和电脑标识。插件自行决定样式、尺寸、键盘与点击行为，并负责权限检查。独立操作注册到 `conversation.session.header.actions`，辅助工具注册到 `conversation.session.header.utilities`。桌面菜单收起时，辅助操作按整行标题栏的宽度决定是否显示标签。

需要上报状态时，在单个根元素上用 `data-header-status` 声明 `running`（运行中）、`approval`（待审批）、`waiting`（待回复）或 `failed`（执行失败）。例如同步时显示 `<button data-header-status="running">正在同步</button>`。完成后可返回 `null` 撤下该项，或清除属性并保留结果按钮。未声明的项照常显示和收纳。插件负责提供本地化的详情，缩写应支持键盘和触摸查看。

桌面上，单个对话的标题栏始终保持一行。标题显示不全时，将鼠标停在标题上可滚动查看末尾，移开后回到开头。开启系统的减少动态效果选项后，悬停会直接显示末尾。

**+N** 表示收起的状态项数。桌面上辅助工具挤占标题时，点 **…** 可一起查看状态和工具。手机上，状态、操作和辅助工具共用视图标签和导航旁的空位。只有放不下的项才会进入 **…**，全部放得下时隐藏入口。入口按执行失败、待审批、待回复、运行中的顺序提示优先级最高的一种状态。悬停在 **+N** 上或用键盘聚焦它，可查看各类数量。展开下拉列表可查看数量和原有控件，展开本身不会触发操作。即使刚用过的按钮已禁用或消失，按 Esc 也能收起列表，焦点会回到入口。如果工具另有面板，按 Esc 会先关闭内层面板。

编辑器链的 currency 包含当前对话 `session`；ui-subagent 会选取 one-shot 或 parent 不可用的已寻址会话，并按原因显示只读文案，而普通 InputBar 会让所有已寻址 child 仅保留 Send，因为继续执行服务不公开逐 Activation 取消操作，`session.cancel` 也会绕过其所有权。
```ts type-equiv
/**
 * Composer chain currency: what ConversationRoot dispatches at its
 * renderSlotChain site. The owner declares the currency only — never a
 * per-entry contract; takeover packages narrow it in their own selectors
 * (`interactions.find(i => i.kind === ...)`), so new takeover kinds register
 * with zero owner changes.
 */
interface ComposerChainProps {
  /** Whether this pane may request automatic input focus. */
  active?: boolean
  interactions: readonly SessionPendingEntry[]
  /** Current conversation facts for feature-owned takeover selectors. */
  session: ConversationSnapshot | undefined
}
```

已记录的非用户消息渲染为默认折叠的展开项，标题栏先给出运行时为该消息投影出的角色——注入为 `上下文注入`，召回为 `跨会话召回`——其后是该投影从持久来源读出的生产者名称，因此读者无需展开即可区分 skill（技能）目录、工作区指令文件与被召回的会话。引用其他会话的直接消息在持久顺序中位于其召回行之前。Chat 快照只从紧随其后的带来源召回中关联准确标签，因此既能保留多词标题，也不会把一条召回的标签带到后续直接消息上。召回使用聊天气泡图标，其他上下文保留文档图标；来源未提供生产者名称时只显示角色。`developer/message` 工具名册更新经同一展开项呈现：单条新增或移除直接点名工具、不再展开，多条变更折叠为「工具已更新」标题并携带新增／移除计数，展开后给出紧凑名称清单——因更新没有可命名的文件或目录，生产者标签被抑制。输入框与用户气泡中的引用使用同一种行内语言：聊天气泡、文件或文件夹图标加业务色文字，不嵌套胶囊容器。与已认领的 slash command 相同，输入框引用会把完整展示文本保留在透明 textarea 中，再用对齐的 backdrop 提供颜色和开头的领域图标；宽度、换行、选择区与光标位置均由原生文本度量决定。occurrence 范围仍为序列化与边界整段删除保留结构身份，在范围内部编辑则会把剩余字符转为普通文本。草稿持久化保留展示文本与语义引用；恢复时重新生成 occurrence id，保留有效范围，并将元数据损坏的部分作为普通文本保留。旧字符串草稿仍可读取。只有引用来源才能提供可执行的命令回调。共享的 `DisclosureRow` 原子组件让该上下文界面与消息流中的其他紧凑行保持相同几何，同时保留上下文语义：展开内容区的高度会随内容自适应，最大为 141px，超出后滚动，且不会合成工具状态或摘要（[历史展开项决策](../../../.agents/notes/archived/feature/2026-07-30-web-context-injection-disclosure.md)、[生产者标签决策](../../../.agents/notes/implemented/feature/2026-08-04-web-context-source-and-steer-marks.zh.md)）。compact 屏幕和粗指针设备上的会话标签、消息操作、过程展开项与统计操作保留 44px 触控目标，操作行在需要时换行。compact 屏幕中的生产者标签可在角色旁收缩，通知摘要则独占整行换行。来源元数据使用可读的语义文字颜色。窄阅读列将目录说明和召回数量放在名称下方，compact 正文使用移动端代码排版。内容区遵循持久来源的形态：`instructions` 列出已对账文件，`catalog` 显示有数量上限的条目列表，`snapshot` 按名称分区，`notice` 在摘要下显示正文，`relay` 标识发送方，`recall` 列出来源会话与保留数量。缺失、本版本不认识或字段不可用的形态渲染 opaque 内容区，保留真实换行并列出剩余来源字段。opaque 不是兜底剩余物而是有文档的默认：恢复的、fork 的、外部写入的日志，无论其生产方是否挂载在此处，都必须渲染得出来。持久或待处理的 steering（中途引导）气泡沿用用户气泡的呈现，不加任何装饰；transcript 中唯一的 steering 信号是它出现在轮次中途的位置。

已发送的用户与 steering 消息按照和工具路径相同的文件打开策略处理文件引用：可用的工作区预览接收资源，声明支持原生打开的本地桌面提供原生打开回退。技能引用打开可选的 [`ui-skill` 源码预览](../ui-skill/README.zh.md#current-skill-source)；缺少 renderer 时显示可关闭的不可用对话框。待接纳的提交与队列预览中的引用保持不可点击。

Think 行默认保持折叠。流式摘要通过节流后的横向滚动跟随最新非空行；结算后恢复左对齐的首个可见行。摘要省略双星号强调标记。展开后以紧凑 Markdown 呈现完整推理，长流式输出也不截断正文，并通过粘性折叠按钮保持操作可达。增量 Markdown 解析器复用已完成块，原始文本继续保存在 Session 日志中（[渲染决策](../../../.agents/notes/implemented/feature/2026-09-22-complete-reasoning-markdown.zh.md)）。

聊天视图保留工具的消息流位置，但委托其展示。每个已排序的 `tool-call` Conversation Node 都通过 `conversation.chat.node` 的同名 key 分发；详情壳层则通过 `conversation.details.tool` 传递当前选中的调用。组装后的 Web bundle 为该 Chat Node key 注册 [`ui-tool`](../ui-tool/README.zh.md)，由后者渲染运行时已投影的递归 root/child 树，并负责按名称分发、通用展示和 render-intent 卡片；只有详情席位会在该 renderer 缺席时保留 raw-result fallback。路径点击通过已有鉴权预览打开工作区文件，并定位请求的行。明确声明为独立本机的 loopback Host 可以回退到桌面应用；Gateway Host 不打开服务器桌面路径。拒绝时显示原因，并保留同一请求供重试。展开的工具行提供独立侧栏详情标签；“查看”保留轨迹导航。恢复的详情标签通过 `readCallHistory` 读取确切 Session 和调用，不分页或替换可见聊天窗口。读取失败保持错误状态，关闭或替换标签会取消请求。

聊天流会将跨重试轮次连续出现的模型重试节点投影为一个稳定的弱化状态行，并用最新一次尝试更新该行；每个重试事件仍保留在运行时快照与会话日志中。前端倒计时以客户端收到事件的时刻为计划延迟的起点，避免 Host 与浏览器的时钟偏差；剩余时间向上取整到秒，且下限为 1 秒。最近一次尚未完成的重试会显示从左到右的文字渐变动画。后续轮次事实用于区分已开始的尝试与在退避期间取消的尝试，Host 的 running 位只控制实时动画；随后该行会显示静态的已完成或已取消标签。normal 策略行显示有限重试上限；always 策略行显示 `∞`。激活该行会显示最近一次重试的精确延迟和失败消息。客户端运行时会在相应重试节点到达前移除每个失败步骤的流式输出尾部；后续某次尝试成功后，该状态仍保持可见。未进入重试的终态失败会在其轮次边界渲染为持久的内联状态，展示安全文案和可选的可操作错误码，但不会提供 Host 无法兑现的操作；AUTH 文案绝不会回显提供方给出的凭据片段，Gateway 会话持久化或授权内部细节会改为本地化重试提示。

`TurnErrorItem` 会把 Gateway 会话持久化和授权内部细节替换为本地化重试提示，并省略 `UNKNOWN` 代码；服务端诊断仍保留在持久日志和 Gateway 日志中。 策略 hook 取消也显示明确停止原因及保留队列的继续方式；普通用户 Stop 不增加错误行。发出停止请求后，停止按钮会向辅助技术报告忙碌状态，直至轮次结束或取消失败。

`TodoDock` 以 `order: 0` 占用 `'conversation.input.dock'` 列表 slot（位于 Goal 与 Queue 之前），作为计划条读取 host 计算的 `todos` 投影（当前计划：其后没有更晚 `turn/start` 的最近一次 `todo/write`）并渲染 `TodoPanel`。面板接收纯列表，列表为空时自我隐藏；列表非空时默认折叠，表头显示标题及以 `·` 连接的各状态计数（如 `1 已完成 · 2 进行中 · 1 待处理`，省略零计数）。dock adapter 拥有 selection，因此面板保持为 props 的纯函数。输入区 composer 链隐藏的一切也会隐藏整个 dock。`todo_write` 工具行属于 [`ui-tool`](../ui-tool/README.zh.md)。

`QueueDock` 是 `order: 20` 的末端 input-dock 条目。队列为空时隐藏；只有一个待处理项时直接渲染该行；存在两个或更多待处理项时，默认收起为 `"<n> 条排队消息"` 表头，其按钮可展开或收起完整列表。表头暴露 `aria-expanded` 和 `aria-controls`；展开后的列表以 180px 为高度上限，并可滚动；短视口下缩为一行触控目标的高度，确保输入区仍可操作。粗指针设备上的行在所有宽度下均为 44px 控件预留空间。存在进行中的编辑或变更时，列表行会保持可见；队列清空后，下一次出现队列时会恢复默认收起状态。普通会话中的每条可见行仍是单行预览，并显示持久图片缩略图，同时提供针对精确单次入队项的编辑、删除和严格 steering 操作；本地 queued 提交回显会在 Host 携带匹配 `rpcId` 的队列项到达前，保持浏览器预览显示在同一个 dock 中。`rpcId` 属于存活 transcript 回显的队列行完全不进入 dock——该提交已在 Chat 中渲染，其入队项不得在 dock 中重复出现。已寻址 subagent 则保留只读行，因为其继续执行传输不提供 Queue 变更。如果严格 steering 输给已关闭的窗口，原单次入队项会留在 Queue 中正常投递；如果驱动器已经认领该项，正常投递就已开始。这两种已收敛的竞态都不显示失败，传输和未知错误仍会显示。批量插话跳过已消失的单条消息，队列关闭时停止。保存按钮和回车键共用一次待完成的编辑。等待保存回执时输入的新文字会保留在编辑器中，可以另行保存。

排队消息在编辑时离开队列，输入框会把改过但未发出的文字追加到已有草稿。保存中的编辑会等回执后再处理，已接受的内容不会重复追加。`IConversation.captureDraftAppender` 返回的写入函数会再次核对原会话绑定、账号、运行时、节点和写入权限。输入框锁定或只读时拒绝恢复。

Chat 的事件定义通过持久的 inbox splice 链和当前领取集合识别 next-step steering 与 next-turn 唤醒输入：被认领的非人类 Turn 开场消息渲染为独立的 `turn-trigger` 行，标题按来源本地化，且始终位于可折叠过程窗口之外；同一认领中的人类消息仍保持 steering 或 user 分类（[决策](../../../.agents/notes/implemented/bug-fix/2026-10-18-turn-trigger-and-turn-end-anchored-tail.zh.md)）。

悬停或点按用时可查看本轮开始时间。缺少时间依据时仅显示运行状态。会话统计弹窗中的累计执行时长包含当前轮，排除轮次之间的空闲。紧凑模式的统计入口在有速度数据时显示速度。分页省略最近一轮的开始事件时，[Host 计时投影](../../core/agent-loop/README.zh.md)仍能提供该轮结束后的用时。

每个 Turn 都会获得一个合成的 `turn-process` Conversation 节点，呈现在其开场输入与过程证据之间——即使日志中的 `turn/start` 先于该输入，控件仍位于开场人类输入之后——并且只在 Turn 关闭后才绘制标签：正常完成的 Turn 显示 `已完成` 或附带运行时长的 `已完成，用时 …`，已停止的 Turn 显示 `已停止`，失败的 Turn 显示 `处理失败`；消息、工具调用与 subagent 计数挂在 `data-turn-process-*` 属性上。进行中、已停止、失败以及含穿插输入的 Turn 保持证据挂载且不可折叠；没有证据的控件仅渲染为普通标签。Chat 构建器把 Turn 中助手回复之间的其余证据划分为过程分组：同时携带推理与回复的 Assistant 节点把推理部分归入分组、回复部分留在外面，分组标题取自主导活动类别并附带有界任务详情。工作详情模式的 `stepGrouping` 决定哪些 Turn 显示分组标题——compact 与 standard 下所有 Turn、detailed 下仅已关闭的 Turn（分组默认展开，启用延后折叠时最新完成的 Turn 在下一次输入前保持平铺）、verbose 下不分组；`liveProcessDetail` 只为展开中的分组标题附加正在运行的调用任务详情。折叠已完成的 Turn 会隐藏从第一条过程证据到定稿答案锚点之间的全部成员——答案步骤自身的行内推理随窗口折叠而回复保留在外——折叠的成员保持挂载以接收实时更新，同时其展开项重置为收起。输入级行（user、steering、`turn-trigger`）与 Turn 级行（system prompt、developer message、inbox next step、项目问题、过程控件、turn tail、turn error、max-tokens）从不加入窗口；独立的 model-retry 行不加入分组，但仍随其 Turn 一起折叠。折叠轮次也会隐藏最终消息内的推理，保留回答正文，即使该轮没有单独的过程行。

聊天使用工作台语言显示 Gateway 执行权限提示，会话记录保留原始停止原因。若提示排队中的消息已保留，请先检查权限和任务进度，再发送新消息继续。

本地回显在提交期间显示「发送中…」。若[回执确认](../runtime/README.zh.md#pending-queue-projection)早于匹配的队列项或消息，回显显示「电脑已收到」。回合指示器独立反映实时回合状态。

Host 带 placement 的 `session/queue` 快照也会携带待处理 steering。QueueDock 会将其过滤掉，ChatView 则把它投影为会话流末尾带复制操作的用户样式气泡——`rpcId` 仍匹配存活本地 steering 回显的行除外，这些位置继续渲染本地气泡本身。非用户来源的 next-step 项（注入上下文）改以 `context` placement 广播，领取前不在任何界面渲染。本地 transcript 与 steering 回显会经历队列接受与领取全程保持挂载，直到携带同一 `rpcId` 的持久节点渲染；当 Chat 以一条不属于任何可见输入的 open Turn 控件结尾时，第一条 transcript 回显置于该控件之前，其余回显仍在流末尾。与所有用户样式气泡一样，这里不显示 fork。Host 会等携带该 steering 的持久 `user/message` 进入 mux 流之后再退役 steering。客户端运行时接纳该实时事件时，会在发布快照前退役第一个匹配的当前 steering 单次入队项；历史事件无法隐藏后来复用同一 `MessageId` 的单次入队项。气泡交接时因而不会产生空档或重复，会立即从持久节点恢复复制操作与时钟——steering 气泡与 user 气泡一样不带分支操作（[决策](../../../.agents/notes/implemented/simplification/2026-08-06-user-bubbles-drop-the-branch-action.zh.md)）——并能在重连后从同一权威恢复。

所有输入框提交都会等待目标 Session 的队列或持久输入回执，再报告成功，包括纯文字和仅文档的消息。HTTP 接收确认本身不会清空草稿。等待录入期间，本次提交占用的文档不能移除或带入其他消息。录入前失败后可再次移除这些文档，文字和文档引用也会保留供重试。成功录入只释放本次提交的引用，用户在仅附件发送期间输入的文字会保留。

资源准入失败时，聊天区显示错误码，并可复制时间、轮次、步骤和错误码。最近一轮在第一步发生可重试的失败时，可把唯一一条纯文本用户消息恢复到空输入框，供发送前核对。含附件、工具、参与者署名、命令、提及或已遮蔽凭据时不提供恢复。`insertText` 使用 `onlyIfEmpty` 时，在插入前再次核对草稿版本、内容、附件和阶段。是否发送由用户决定。

Composer 消息提交会根据所寻址会话的运行状态和 steering 能力解析投递方式。空闲时，Enter 和 Cmd/Ctrl+Enter 都执行普通 Queue 发送。主会话运行期间，由 Host settings 支撑的 `ui-conversation.busyEnter` General Settings 偏好会把普通 Enter 和发送按钮分配为 `Queue`（默认值）或 `Steer`，Cmd/Ctrl+Enter 则执行另一种行为；本地 settings 提供方将其存入 `$DSH_HOME/settings.yaml`，因此该选择会跟随同一个用户 home 跨越 Web 端口。Shift+Enter 仍然换行。草稿为空时，Cmd/Ctrl+Enter 改为按 FIFO 顺序把仍在排队的消息全部插话进运行中的轮次（把 dock 的逐条严格 steer 操作应用于整个队列）；空草稿 + 普通 Enter 仍是无操作。这个整队列手势可用时，文本框 placeholder 会提示该手势；owner 提供的 placeholder 仍然优先。可继续 subagent 在父会话可用时遵循同一投递偏好；one-shot 子会话保持只读。运行中的发送按钮会把可操作的普通消息草稿标记为「排队发送」或「插话发送」；命令、不可用输入和待完成上传仍使用普通「发送消息」标签。`InputActions.submit()` 的其他消费者继续使用 Queue 投递。Composer Steer 复用现有尽力而为的 `session.prompt(mode: 'steer')` 约定：如果当前 next-step 窗口在接纳前关闭，AgentLoop 会把消息接纳为下一条唤醒 Queue 轮次，不显示失败，也不会丢失草稿事务。该持久化边界由[Host settings 支撑的偏好决策](../../../.agents/notes/implemented/bug-fix/2026-08-06-host-backed-web-preferences.zh.md)拥有。

普通会话运行期间，草稿为空或 owner block 使输入不可用时，主指针操作保持为 Stop。可提交的文字、图片或文档会把同一位置切换为已配置投递方式的 Send；清空或成功提交草稿后恢复 Stop。可继续 subagent 则保留相互独立的 Send 与 Stop 操作。[运行中 Send 决策](../../../.agents/notes/implemented/bug-fix/2026-09-22-busy-send-follows-enter-setting.zh.md)将按钮标签和投递方式绑定到同一个实时偏好。

在聚焦的 Chat 或 Composer 内连续两次独立按下 Escape 可停止当前运行中的 turn，并保留排队消息。间隔来自 shortcuts 服务的 `stopSequenceMs` 配置（默认 500 ms）。菜单、审批、modal、terminal、嵌入网页、输入法组合、重复按键、输入区域变化、Session 或 turn 切换都会中断该序列。该快捷键使用与 Stop 按钮相同的会话作用域取消路径。本插件将 Stop 以及不可编辑的 send／newline／queue／steer、斜杠菜单与引用菜单手势注册为 `input` 展示组的固定动作；该注册为可编辑快捷键保留独占的纯 Escape，并向 Stop 按钮的悬停与键盘聚焦 tooltip 提供 `Esc Esc` 序列展示。

逐会话 UI 状态中的选择与活跃视图位于已声明的聊天 store（`stores.ts` `createChatStore`）中；InputHub 拥有输入区状态机，并将草稿镜像到该 store 以便持久化。New Session 流程会发出根级 `conversation/draft-initialize` 事件，可携带 `prompt` 与 `clearPreviousDraft`；input hub 将其应用到所寻址 Session 的 shell——已存在时立即应用，否则在 shell 创建时应用——而聊天 store 仍是草稿的持久 owner，因此初始化后的草稿能跨重新挂载与刷新保留，正在提交的会话则拒绝该变更。首次打开会话后，非空预填草稿会保留输入实例，切换会话后仍可继续编辑，直到清空草稿。已验证账号或 Runtime 归属变化时，也会按该归属的存储记录恢复已经挂载的输入框。apply 将同一个 store handle 传给严格限定于会话的子树和聊天视图注册，因此每个会话内共享一个实例，框架拥有其生命周期。工具详情从辅助标签所有者接收明确的调用地址。组件保持纯粹：框架标准工具包提供 `useSession`／`sessionId`、全局 `useSessions`／`useWorkspaces`，以及输入状态机的 `useInput`／`inputActions`；store 表层与 inject factory 提供其余状态和回调。

Chat 在内存中为每个 Session 保留跨视图切换的语义阅读位置。重新挂载后，保存的行在后续布局变化中保持原有视口偏移，包括尚未结束的侧栏动画。读者滚动、回合导航或返回底部会释放恢复锚点。刷新页面后从底部开始。固定在底部的阅读位置同时跟随内容增长和滚动区域可用高度变化。输入区占满该高度时，自动跟随和「返回底部」会对齐输入区开头，并通过外层滚动区域显露已聚焦的草稿框；读者可继续滚动至下方控件，并保持底部跟随状态。内容区域不高于 320px 时，输入区在正常文档流中滚动，「返回底部」保持在滚动区域边缘。空会话输入组仅在完整内容能够容纳时居中；更高的附件和输入组可从开头滚动阅读。活动跳转会等待索引覆盖目标序号，待对应轮次的行挂载并滚动到位后再确认。内联推理保留独立滚动锚点，导航高亮由原消息所属轮次决定。

浏览器持久化包含选择、视图、检查状态和语义草稿文字。Gateway 记录要求已验证的账号、运行时和 Session 归属；未验证身份既不读取也不写入这些记录。独立 Host 保留本地记录。签名传输续连保留文档账号键、未发送草稿和待完成导航；确认账号改变时，先销毁原所有者，其他账号才能接纳状态。会话删除会退役写入实例，并在目录行撤下后仍移除其归属记录。旧 Gateway 记录没有账号来源证明，因此不予接纳；参见[草稿归属决策](../../../.agents/notes/implemented/bug-fix/2026-10-23-account-owned-chat-drafts.zh.md)和[升级指南](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/account-owned-chat-drafts/guide.zh.md)。

新会话准备期间锁定来源输入框，并显示“正在打开新对话…”。输入 facade 也会在提交文本、命令或附件前检查当前导航锁定，防止下一次渲染前到达的回调把消息发送到旧对话。停止操作仍可使用，其他面板和标签页保留各自的输入。

各标签页优先恢复同步的 session storage 镜像，再考虑共用持久副本，因此刷新一页不会用另一页的文字替换其草稿。切换部署模式时，入口电脑上由同一已验证账号、Runtime 和 Session 拥有的当前草稿在各自标签页继续保留。`SessionInputResolver.hasUnsavedDrafts()` 也覆盖保留的非当前输入：图片、文档引用、正在提交、待初始化草稿或没有已验证保存副本的文字会阻止销毁输入的空间导航。现有导航界面提供在另一标签页打开目标的操作，保留原输入和运行中的任务。

图片经粘贴与整页拖放进入：输入栏绑定 document 级拖拽监听（composer-bar slot 为 `kind: 'single'`，同一时刻至多一个 bar 绑定），文件拖拽悬停窗口时显示 `DropOverlay` 原子组件——纯文本拖拽不受影响，锁定或忙碌的 composer 显示禁用遮罩并拒绝 drop。同一道门按寻址会话限定入口范围：可继续子会话只接受粘贴或拖入的图片——含有普通文件或文件夹的批次被整批拒收并弹出格式不受支持的横幅，其文件选择器与文档库触发器保持禁用——一次性子会话或父会话离线的子会话则完全拒绝附件进入。两种手势共用一条对宿主 `imageLimits` 投影的加入预检（数量、单图字节、总字节）：会突破上限的加入整批拒收，立刻弹出点名上限的横幅，完全不进入附件栏。仍然到达的宿主侧拒绝按 `attachment-error` 原因映射为产品文案（`image-labels.ts` 的 `attachmentErrorText`）；用户无法解决的原因折叠为一条带原因码的发送失败文案，非附件错误码保留开发者可读的原文加错误码。已附加的图片在每条发送路径上都是提交信封的一部分：斜杠命令提交要么消费它们（声明 `images` 的 claim 经 hub 的 `commandImages` 管道序列化图片，尝试信号会取消已放弃的编码，再传给 `claim.submit`，仅在成功 outcome 后清除并释放），要么以 `command.imagesUnsupported` 通知拒绝整个提交，草稿与图片原样保留——命令不可能消费了文字却把图片留在原地。仅发送附件时，原会话保留本次发送的图片，直到收到回执。随后输入的文字和新图片可以另行提交。切换工作区时只携带未提交的图片，显式丢弃草稿也会保留正在等待回执的附件。

文档草稿存储也接受文档管理器返回的安全目标引用。这些引用指向已经复制完成的文件，因此移除 composer 草稿只释放浏览器元数据，不会删除持久目标文档；发送仍通过普通 `userdoc` 提示路径准入目标 id。

在 composer 中直接选择的文件也使用与文档管理器相同的可续传上传会话，包括有界分片、SHA-256 校验、重试，以及重新选择同一文件后继续上传。

composer 的文档控件通过浏览器附加命令打开文档管理器；conversation 包负责监听该命令，并把返回的目标引用转换为会话作用域的草稿 id。

紧凑视口和以触控为主的设备使用紧凑工具栏。Composer 根据可用宽度缩小触控区域之间的间距。空间仍不足时，上下文用量和可选的 `conversation.input.status` 控件依次下移到卡片下方，与会话统计并排。控件移动时保持挂载。在以触控为主的设备上，发送和停止共用随工具栏宽度缩放的圆形底色，触控区域保持 44px 见方。矮横屏下，圆形底色直径上限为 38px。

输入栏为 `'conversation.input.plan'`（位于本地 access 模式控件右侧）和 `'conversation.input.model'`（渲染在 pending 指示器与发送／停止控件之前）声明会话作用域的单实例 seat，并为 overlay、dock、left 和 right 输入扩展声明列表 slot。各功能包拥有相应控件及其状态；ui-conversation 提供放置位置、`locked` owner prop 和标准 slot share。前置加号按钮是 Command launcher，而非附件入口：它要求当前会话的 `InputTriggerController` 基于 textarea 当前 selection，只打开 `/` trigger 的 `command` source，同时 ui-input-trigger 既有的 `MenuView` 仍是唯一的浮层菜单与 pick 路径。不引入 File 行、file input、上传协议或第二套菜单组件。当 `plan` 投影的有效目标为 plan mode 时，InputBar 将文本框 placeholder 切换为 plan 任务措辞，经本包注册的 `conversation` locale 命名空间（`placeholder.plan` / `hint.plan` 键）本地化，并与已认领 `/plan` 命令的提示逐字共用同一份文案（经标准套件 `useProjection` 读取的 host 折叠值；owner 提供的 placeholder 优先）。另一个会话视图活跃时，待处理的 composer 接管仍保持挂载，使被阻塞的 agent（智能体）仍能收到回答；没有待处理交互时，活跃会话的 composer 归 Chat 所有。composer bar slot 本身为 `session-maybe`：没有当前会话时，同一个 bar 会让消息操作保持不可交互（machine face 均缺席、`disabled` owner prop），整张虚线卡片可经指针打开现有 Workspace picker，只读 textarea 也可通过 Enter 或 Space 打开。禁用控件会把指针事件交给卡片，卡片也会拦下 `pointerdown`，避免已打开 picker 的外点关闭与重新打开发生竞态。它不会换入一棵平行树，因此选择 Workspace 时 textarea DOM 不会被销毁；严格会话作用域的控件 seat 在会话存在之前保持为空。

composer 统计 pill 的 token 账目来自经标准套件 `useProjection` 读取的通用 token-meter 投影 `tokenUsage`：计费输入为未缓存输入、缓存读取与缓存写入之和；缓存命中率以缓存读取除以该总量。仪表盘 pill 显示全日志轮次、步骤和解码吞吐，点击后展开 LLM／工具用时与 TTFT 明细；数据库 pill 显示准确的累计 token 总量和缓存命中率，点击后展开输入、缓存和输出分桶。所有数字都来自全日志的 `sessionStats` 投影（Host 端从步边界、首 token chunk、紧凑 `assistant/attempt` 记录、工具配对与已组装消息折算），因此分页与压缩都无法改变；未组合该单元的装配回退为对可见节点做窗口折算，其字段与投影一一对应。缺少 timing 边界或 usage 采样的步骤会退出延迟数字而不是使其失真；压缩使已加载窗口不再包含 assistant 节点时，持久计数、token 与上下文分组仍保持可见。轮次、步骤、耗时、缓存与 token 标签使用同一命名空间。只要准确记账可用，已结算轮次的 assistant footer 会出现用量 pill，显示总量和缓存命中率，并点击展开提供方／模型、输入、缓存、输出与推理明细；footer 会在用量 pill 旁放置独立的本轮用时与速度 pill；有记录时，点击它可查看准确的用时、首 token 和解码速度明细。未组合 token-meter 的部署会省略 token 分组；compact 下 pill 收缩为图标触控目标，打开的 dialog 仍保留完整文字。上下文占用率渲染为 composer 尾部的 ContextMeter：模型座位之后的一枚 14px 占用圆环，由 `contextPressure` 供数，仅当分子与路由容量都已知时才渲染；点击弹出的面板把「已用百分比」标题与 `~已用 / 容量` 数字，与来自 `contextBreakdown` 投影、带 `~` 前缀的启发式组成明细行（系统提示词、工具、对话消息）及分色分段进度条并列；compact 下该明细使用共享手机 Sheet 遮罩和几何。其他插件可以通过 `conversation.context.marker` 在进度条上绘制标记，通过 `conversation.context.control` 在明细行下方加入控件。圆环与标题读取 `projectedTokens`——把提供方样本沿此后表层的增减推进到当下——因此压缩会立刻反映出来，而不必再等一整轮；组成明细行仍是纯启发式，因此加起来依然不等于标题数字（[原理](../../llm/token-meter/README.zh.md)）。占用率是刻意为之的近似值：分子与容量是两个相互独立的「后写覆盖」投影字段，并非同一次请求的原子观测。同一步骤重试时，回合尾栏和窗口统计从步骤开始计至各次尝试中的首个 token，再用最终输出 token 数除以首个 token 至完成的时长计算解码速率。正文只展示最终回复。

`src/client/apply.ts` 组装对话的各个领域。`contract/` 定义 slot、组合 props 和共享类型。`skeleton/` 渲染 Session 标题栏及其状态面板，`panel/` 管理各插件贡献的活动。`chat/`、`input/`、`queue/` 和 `settings/` 各自封装内部实现。`/client` 入口导出 loader 入口、服务类和共享类型。组件和 store factory 通过 slot 注册接入页面。

完成的一轮会物化一个有序的 `turn-tail` Conversation Node，锚定在记录在案的 `turn/end` seq 加 finalized-followup 合成偏移，因此收尾 Assistant 之后落账的已认领 steering 或 context 仍渲染在页脚之上。该行的动作区默认悬停显示，仅当本轮最后一个有意义内容是 assistant 回复时才常显；branch 交给 Host 的是记录在案的边界 seq。它由引擎维护的 `TurnLocation` 提供收尾 Assistant 和 Turn data；renderer 在该 Node 的 IconActions 之前渲染 `conversation.chat.turnTail` chain，并派发包含 Turn、收尾 seq 和 `openFile` 的 `TurnTailOwnerProps`。本包只拥有空位；`@deepseek-ai/dsh-client-ui-deliverables` 把改写工具的 `locations` 累积到 Turn data，并拥有产物行、chip 上限和文案，因此把该插件从 cordis.yml 中组合掉即可关闭该交互面，空位以零成本渲染为空。收尾正文经由同一个开关参与其中：chat 视图向可选的 `chatFileMentions` service（ctx.get；由同一插件提供）索取收尾消息的行内代码词表，并把结果接进 MarkdownText 的 `fileMentions` seam——service 缺席时正文保持死文本。同一份定稿 Markdown 还从 chat 视图获得 `fileImages`：独立的本地图片显示有界预览并打开共享灯箱，经鉴权文件路由相对被查看的工作区解析。指向图片的文件链接保留其侧边栏激活，并在指针悬停驻留或键盘聚焦后显示缩略预览；Escape 关闭缩略预览。加载失败的图片保留本地化状态与其描述文本；不做重复图片过滤。

Access 控件还会根据会话所属连接应用[当前账户资格规则](../ui-permission-presets/README.zh.md)。不可用的 Full 和 Auto 选项说明限制原因；已选 Auto 模式会保持可见，直到用户显式修改。

未发送的文本、附件和正在提交的操作独立于可见面板持有确切的 Client Session 代次。切换视图保留输入；清空或明确丢弃输入后释放该引用。运行时销毁时，无论草稿状态如何都清除引用。

草稿文档的上传和移除固定会话所属环境。已知电脑位置时直接使用文档代理；位置元数据尚未获得时，请求仍保留该会话的 Runtime 地址，不继承当前标签页的环境。无法确认会话归属时拒绝操作。

已恢复的历史对话保留历史与草稿，输入框禁用并提示新建对话。旧消息队列和审批控件不会显示为可继续执行的工作。提示绑定确切 Session，其他工作台窗格或浏览器标签页仍可独立使用新建对话。

## 概述

`ui-conversation` 拥有与 target 无关的 Conversation 组装和共享浏览器 shell。它消费 Session Controller 的 `SessionEventLikeEntry` feed，通过 `ctx.uiConversation` 暴露不依赖 React 的注册表与逐 Session binding，并通过 `ctx.uiSession` 提供 `useConversation`、`useInput` 和 `inputActions` 标准 props。它还拥有按会话的持久化图片 URL 缓存：`ctx.uiConversation.imageUrl(sessionId, attachment)` 为每个附件解析一个经会话授权的浏览器 URL，并随 Session binding 释放而撤销，因此所有 Conversation target 共享一次 `session.attachment` 读取。Chat 等具体 target 位于独立包，由各自包注册 Definition、快照 builder、View 和 renderer。

## 目录

- [设置权限](#settings-authority)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="settings-authority"></a>
## 设置权限

工作台预览所属会话工作区中的文件。本地桌面的后备打开方式会打开经核验的私有副本。需要编辑原文件时，可在工作区文件夹中定位。

忙碌状态下的 Enter 偏好以及对话显示、工作步骤密度、性能详情、链接打开方式偏好都属于账户级 settings 字段。即使处于项目作用域，它们的设置行也会使用账户 transport；在取得可写视图前拒绝变更，提供方限制以内联状态显示，最新写入失败时采用恢复后的值。通用设置的宽度滑块和填满复选框各有独立标签，并保留 44px 触控区域。宽度和字号写入使用数值，并与 Enter 偏好共用同一个账户 revision 栅栏，因此一个字段不会污染另一个字段的写入状态。工作步骤密度经 presentation-policy 表解析为已完成 turn 折叠、思考预览、过程细节三处开关，由 Chat 视图各消费点读取；性能详情开关控制已完成 turn 的用量面板与 composer 统计细节；链接打开方式在内置 Browser 标签页（没有 Browser 消费方认领 `web/browser-open` bail 时回落新标签页）与普通新标签页之间选择，且当装配未注册 Browser 标签类型时该行整体隐藏。policy 与显示控制器会随 conversation 插件释放自己的 scope 订阅，因此 HMR 与销毁不会留下设置监听器。显示设置行的紧凑变体填充工作台侧栏面板声明的 `conversation.workbench.display` 孔位，并绑定同一控制器与账户作用域。

取消手机权限确认后，焦点返回触发确认的选项。确认弹窗打开时独占指针与键盘输入；权限命令未完成、Session 被锁定或账户受限时，权限选项保持禁用。

<a id="model-experience"></a>
## 模型体验

无，因为本包渲染浏览器状态，并通过 Session Controller API 发送用户确认提交的输入，而不构造模型请求。

#### KV Cache 影响

无；Conversation 组装和浏览器输入状态不会改变提供方侧的 prompt cache。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **单轮次用量采用 fail-closed**——只有已加载窗口包含完整生命周期且每个已开始 attempt 都有安全、精确用量时，完成轮次才显示 disclosure；缺失 bucket 或矛盾总量会隐藏该 disclosure。

- **统计行的回退折算只覆盖窗口内消息流**：未组合 `sessionStats` 投影单元的装配中，所有数字由快照的 assistant `timing` 与工具 call/result 配对折算，落在已加载事件窗口之外的节点（更早的历史）不计入，数字随加载页数增长。
- **详情面板没有入口**：`ChatViewInjected.openDetails` 虽已实现却无人调用，因此以原始形式显示已选择调用的那部分在组装后的应用中不可达。没有 Input/Output/Metadata 切换、Prev/Next 步进，也没有 trajectory 深链接。
- **assistant 逐消息分页是预留 slot**：设计中已有图稿，尚未实现。已定稿的内容 IconActions 行（复制／时钟／分支）只挂在每个已结束轮次中最后一条带 text 内容的 assistant 下；轮次中间的叙述、纯 Think 节点，以及仍在产出步骤的轮次里的所有节点都不带 chrome。除非该消息同时也是已完成轮次的最后一个 transcript 节点，否则分支保持禁用；启用后，它会 fork 到该轮次末尾，在 client 端递增继承标题并打开子会话。创建后命名失败时会打开子会话，并提示在会话列表中重命名。若无法确认创建结果，源会话输入框会提示用户先检查对话列表（[决策](../../../.agents/notes/implemented/bug-fix/2026-08-02-message-fork-actions-require-completed-turn-tail.zh.md)）。
- **已发送的 user 消息无法编辑**：user 气泡保留时钟和复制；分支只存在于 assistant 回答之下（[决策](../../../.agents/notes/implemented/simplification/2026-08-06-user-bubbles-drop-the-branch-action.zh.md)）。编辑功能要与其背后的能力一起回归：既需要针对已定稿 user 消息的 client 变更，也需要 host 侧对已经消费过它的轮次给出行为（[决策](../../../.agents/notes/implemented/simplification/2026-07-31-drop-user-message-edit-stub.zh.md)）。
- **others 工具行的闪光图标是手绘近似版本**：无法在本地导出设计字形的矢量几何；等到存在精确导出后再将其提升到 ui-primitives。
- **审批面板的「始终允许此类」暂缓**：持久授权需要授权存储设计；今天只能回答允许一次／拒绝。
- **TodoPanel 将过长条目截成单行省略号**：figma 条没有换行或展开入口，完整文本无法在行内读完。
- **Queue 编辑仅支持文本**：含非文本块或文档附件的行仍显示预览。内联编辑器无法保留这些内容，因此会禁用编辑控件。文本行进入编辑模式后，删除和严格 steering 操作会被保存和取消取代；编辑器为 ui-primitives 的 `InlineEditor` 文本域，换行在重新编辑后得以保留——Enter 保存，Shift+Enter 换行，Escape 取消。
- **Queue 严格 steering 会保留完整消息**：agent 运行期间，steering 操作会以原子方式把所寻址的 Queue 单次入队项转移到当前 next-step 窗口。包含混合内容的行仍可使用此操作，因为它会转发不可变消息，而非文本投影。带 placement 的 Host 快照会在会话流末尾渲染待处理 steering，直到已消费的 `user/message` 折叠进持久 transcript（文本记录），因此立即展示、重连和回放共享同一个线性权威。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
