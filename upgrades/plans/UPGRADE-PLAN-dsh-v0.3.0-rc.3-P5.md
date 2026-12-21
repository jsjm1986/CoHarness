# CoHarness 对齐 dsh-v0.3.0-rc.3 的 P5 实施与回归记录

2026-12-17，分支 `codex/dsh-030-rc3`。延续 [P0–P3](UPGRADE-PLAN-dsh-v0.3.0-rc.3-P0-P3.md) 和 [P4](UPGRADE-PLAN-dsh-v0.3.0-rc.3-P4.md) 的隔离工作树。按[实施计划](UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)、[发布台账](../alignment/UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md)和[决策清单](../manifests/UPGRADE-MANIFEST-dsh-v0.3.0-rc.3.json)核对 138 个发布条目和 37 份迁移指南。相同变化在正式版汇总中的编号共用证据。本阶段不移动 `syncedTag` 或调整产品版本。

## 产品决策

- 管理员需显式挂载 [GitLab 提供方](../../packages/experimental/forge-gitlab/README.zh.md) 并配置非空主机列表。每次实际写入都要显示账号、目标、参数和正文并单独批准。保留 GitHub 与本地 Forge 审批，未对真实账号执行写入。
- Web 和管理后台继续使用本地 React 19、Gateway、工作台及原权限路径。保留 Node 22.19 支持、已有检索计费选择和项目数据。不对真机执行操作，移动端证据限 Android 构建和浏览器模拟。
- [归属与恢复规则](../../.agents/notes/implemented/architecture/2026-12-17-coharness-workspace-actions.zh.md)说明文件、草稿、终端及审批的有效范围。服务端先核实终端权限，再解析 Agent。全局评审、直接修改检出目录和宿主审批通道仅限个人宿主，项目管理权限不能替代。工作树基准、变更视图及重新查看遵循 Session 读权限，设置自动合并要求写权限。

## UI 31 项

| 台账条目 | 实施与兼容处理 | 验证入口 |
| --- | --- | --- |
| 3.14、8.22 | 新增 `util/text-search`，按规范化名称模糊排序、按描述子串查找。插件可跨界面语言查标题。命令、模型、快捷键、插件、技能、调度及工作区共用索引。保留旧弹窗检索选项。 | `text-search`、`ui-commands`、`ui-plugin-manager`、`ui-settings-models` 及管理后台测试 |
| 3.20、8.39 | 保留本地工作台、树形排序、会话固定与拖拽。状态面板按本机偏好停靠，向输入框拖动会话只生成引用。 | `ui-workspace`、`reference-composer.e2e.ts`、`workbench-cross-runtime-drafts.e2e.ts` |
| 3.34、6.38、8.62、8.63 | 原生剪贴板拒绝后保留失败反馈。缺少原生接口的局域网页面可用临时控件复制，恢复焦点与正反向选区。 | `clipboard.client.spec.tsx`、会话复制测试 |
| 3.46、8.80 | 保留安装清单作用域、凭据与明暗色 SVG。两套品牌分别生成 180 像素触屏图标、192 与 512 像素安装图标和 512 像素可裁剪图标，通过既有 /assets/ 路径交付。 | `pwa-manifest.e2e.ts` |
| 3.51、8.85 | 模型选择沿用本地移动端触控范围、当前账号和端点。筛选不更改选择。 | `composer-model-mobile.e2e.ts`、`ui-model-selection` |
| 3.64、8.107 | 动态包支持 `meta().stylesheets`、资源解析、分块去重和失败回滚。保留带 `data-plugin-css` 的旧包，按插件和相对路径回收。源码预览独立分块。 | `client-bundle-css.spec.ts`、`loader.client.spec.ts`、`client-plugin-live.e2e.ts` 和 `hmr-live.e2e.ts` |
| 5.11、8.31 | 沿用本地交付物、会话工具轨迹和重试记录，面板提供活动详情，交付文件走原工作台读取权限。 | `ui-conversation`、`ui-workbench`、`workspace-files.e2e.ts` |
| 5.29、8.91 | 保留发送失败、重连、拒权及模型请求错误反馈。元数据不可用时展示原文并允许稍后重新求值。 | `model-transport-recovery.e2e.ts`、`connection-recovery.e2e.ts`、`user-text.client.spec.tsx` |
| 5.42、6.41 | 本地 React 19 外壳一次接收 React、JSX 与两个 DOM 模块。未提供时沿用内置版本。增加主题、媒体查询、移动设备、文档浮层及视口钩子，旧插件可省略。 | `seed.client.spec.ts`、`ui-renderer.client.spec.tsx`、`document.client.spec.tsx` |
| 5.43、8.108 | 现有外壳共享脚本执行环境，按插件管理样式生命周期。本轮没有启用实验性 iframe 和样式作用域提供方。Loader 或启动清单显式要求独立环境时在执行前报错，避免静默按共享环境执行。 | `node-half.client.spec.ts`、`loader.client.spec.ts` 覆盖 script、style、scriptandstyle、未知值及空值 |
| 5.44 | 保留原静态链接的插槽和基础组件，新增列表项、工厂和局部子项根标记。保留本地通用设置行、className 及原扩展接口，未启用上游独立 hoc 层或已撤回的回退插件。 | `factory-slots.client.spec.tsx`、`scoped-slots.client.spec.tsx`、`shipped-composition.e2e.ts` |
| 5.50、8.111 | 会话状态汇集工具、任务、子会话的进度和细节，扩展注册停止回调后才提供确认停止。 | `session-panel.client.spec.tsx` |
| 6.04 | 会话树复用搜索索引、内容水位和已加载快照。 | `ui-workspace`、`session-reading.client.spec.ts` 及下方浏览器采样 |
| 6.15、8.75 | 窄屏抽屉与弹层保持可关闭，移除空扩展区对输入栏的占位。 | `mobile-density.e2e.ts`、`sidebar-files-responsive.e2e.ts`、`workspace-files.e2e.ts` |
| 7.06、8.33 | 核验初始请求、可选插件启动隔离、缓存复用、分页及长会话定位。 | `startup-rpc-budget.e2e.ts`、`plugin-startup-isolation.e2e.ts`、`workspace-latency.perf.ts` |
| 7.11 | 流式内容尺寸变化时重新计算浮层锚点，保留权限菜单和统计展示。 | `use-anchored-position`、`stats-paged-history.e2e.ts`、权限与输入组合测试 |

## CHAT 61 项

| 台账条目 | 主题 | 本地实现与证据 |
| --- | --- | --- |
| 3.05、3.63、6.12、7.03、8.04、8.137、9.04 | 会话状态分区和停靠、状态包与面板接口、收起时的状态计数、状态面板折叠与详情、面板意外展开 | ui-conversation/src/client/skeleton/SessionPanel.tsx、panel/activities.ts 与 chat/ChatView.tsx，session-panel.client.spec.tsx、reference-composer.e2e.ts。以现有会话插件提供 ctx.sessionPanelActivities，分组、活动与等待计数、折叠排序、详情、对提供 onStop 的扩展项二次确认停止和会话 ID。首次收起，宽栏恢复本人的停靠偏好，窄栏仅显式临时打开。服务更新不主动弹出面板。 |
| 3.06、8.05 | 未读与侧栏状态 | runtime/src/client/sessions/{reading,manager,service,pool,lineage}.ts、ui-workspace 的会话行与菜单。按已验证主体、项目和运行时记录已读水位、未读与失败状态。双方有可见内容水位时忽略仅修改元数据造成的时间变化。未建立身份或存储不可用时只保存在内存中。打开、切换、手动标记、首次同步和重连场景见 session-reading.client.spec.ts 与 manager、sessions-service、session-pool。 |
| 3.12 | 子会话历史分隔 | ui-conversation/src/client/conversation-nodes/inherited-history.ts、MessageItem.tsx。恢复最近一次 session/end-seed 边界，前置更早历史后不重复插入。见 conversation-node-definitions.client.spec.ts、seeded-history.e2e.ts。 |
| 3.19、5.36、7.09、8.47、8.69 | 长历史与大表格渲染、宽表格和图片间距、宽表格布局约束 | ui-conversation 的 ChatView 分页和滚动锚点、AssistantMarkdown.module.css 与 ui-primitives 的 MarkdownText.module.css。超宽表格由本栏原生滚动，图片保持块间距。见 chat-view.client.spec.tsx 和 composer-draft-scroll、lossless-history-wire、markdown-wide-table、markdown-images 浏览器回放。 |
| 3.24、3.33、3.48、8.17、8.56、8.82 | 空白输入召回历史、macOS 输入光标、手动路径输入与选区 | ui-conversation/src/client/input/{facade.ts,InputBar.tsx}。空白时从当前已载入的真人文本请求按序召回，相邻相同项折叠。编辑、修饰键、候选浮层、输入法和选区优先。macOS 的 Home/End 按行处理。保留本地 textarea 与引用显示层。见 input-bar、input-reference-ownership、input-reference-submit 和 reference-composer。 |
| 3.26、7.08、8.15、8.26 | 拖动会话到侧栏、拖入会话引用、文件与会话引用进入草稿 | runtime/src/client/sessions/transfer.ts 与 runtime 事件，ui-workspace 会话行、ui-subagent 会话侧栏、ui-reference 和 InputBar。只接纳同范围当前拖拽，保留原拖动排序。侧栏独立保留普通会话，引用写入先查目标会话的候选权限，再检查所有者与草稿修订，始终未发送。文件入口由 WORK 负责。见 sidebar-chat、input-bar、reference-composer。 |
| 3.39、7.17、7.23、8.41、8.42、8.45 | 切换会话保留附件、重新上线后的输入可用性、提问答案与队列草稿 | ui-conversation 的 input/hub.ts、service.ts、queue/QueueDock.tsx 与 ui-user-questions 的 QuestionComposer.tsx。沿用按会话保留附件及本地 P1 的 captureDraftAppender，同一可写绑定才恢复被撤回的编辑，等待保存确认，禁止跨身份回填或自动发送。见 queue-dock、service-orchestration 与 queue-actions、question-composer、composer-draft-scroll、file-upload-round。 |
| 3.74、6.58、8.139、8.141 | 分会话输入占位、用户消息扩展动作 | ui-conversation 提供 conversation.input.placeholder 和 conversation.chat.user-actions 槽。保留可访问默认提示，按当前会话覆盖，用户消息动作只接收持久化且有轮次起点的消息。见 input-bar、chat-view 与浏览器回放。 |
| 5.15、8.18 | 会话 ID 操作 | 沿用 session-actions/SessionId.tsx 的完整本地标识复制，新面板可复制 Host 会话标识。见 session-panel 与 reference-composer。 |
| 5.21、8.65 | 工作步骤完成态 | ui-conversation 的 ChatGroupSeat.tsx 对工具已结束但仍思考的步骤显示完成摘要。见 chat-view 与 turn-tail-actions。 |
| 5.24、5.37、8.70、8.71 | 流式浮层定位、统计视图锚点与偏好 | ui-primitives/src/useAnchoredPosition.ts 观察锚点和滚动内容变化。沿用本地统计弹层、StatsPills 偏好及 TurnUsagePanel，见 use-anchored-position、chat-stats、stats-pills、turn-usage-panel 与 stats-paged-history。 |
| 5.25、5.34、8.67 | 子会话选中状态、标题菜单截断 | 沿用 ui-subagent 的 SubagentHeaderLineage 选中状态与选中子项层级，以及样式截断和完整 displayTitle。见 ui-subagent 测试与 subagent-conversation。 |
| 5.35、8.68 | 新分支相对顺序 | ui-workspace 的 saveOrder、stores.placeForkOrder 保持新分支位于来源之前。许可列表延迟返回、账号和运行时隔离、置顶分组见 apply、tree。 |
| 6.17、8.54 | 金额与未闭合公式 | ui-primitives/src/markdown/{math,parse}.ts 区分金额、有效公式及未闭合公式，保留受限渲染和旧 Markdown。见 markdown-math、DOM 快照和 math-rendering。 |
| 6.25、8.92 | 选项标签不进入答案 | ui-user-questions 的 QuestionComposer.tsx。仅移除不造成歧义的中英文推荐标签，回顾旧记录兼容原始标签。见 question-composer 单测及回放。 |
| 6.34、8.90 | 复制不带运行状态 | ui-conversation 的 ChatView.module.css 禁止选中临时运行状态，保留正文选择及既有复制按钮。见 chat-view、message-actions，未读取系统剪贴板。 |
| 6.36、6.37、7.20、8.59、8.60 | 引用换行和消息分组、末段引用选区、跨行内代码的引用定位、末段和行内代码的引用 | ui-conversation 的 SelectionQuote.tsx、AssistantMarkdown.tsx 和 MessageItem.tsx。按同一消息内可见选区和最后一个有效矩形定位，保留换行和行内代码的屏显文字，显式点击后仅追加 Markdown 引用草稿。见 reference-composer 的真实浏览器选区和草稿校验，以及 selection-quote 对行内代码、换行、跨消息和含思考行的选区测试。 |
| 7.15、8.89 | 跳转栏可用宽度 | ui-conversation 的 TurnNavigator 按自身可用宽度适配跳转栏，保留键盘聚焦路径。见 chat-view 和 workbench 回放。 |

阅读状态和面板偏好保存在本机，不做跨设备同步。保留本地统计界面、原始工作台布局和可编辑的 Markdown 引用。原生任务只展示详情。

## WORK 18 项

- 3.25 工作台加入草稿。按窗格的环境、Session、工作目录、绑定、文件版本和草稿修订验证。离开目录会取消，已有文字和附件保持原位。见 `ui-workbench/tests/apply.client.spec.ts` 与 `workspace-files.e2e.ts`。
- 3.41、3.44、8.61 文件及目录标签从所属工作区读取元数据。缺少确认时保留原始文字，跨目录切换和失效时重新确认，未写入新的历史格式。见 `ui-primitives/src/user-text.tsx`、`ui-conversation/src/client/chat/ChatView.tsx`。
- 6.02、8.14 批量归档确认后逐个重读权限和活动，跳过当前、已固定、空白、含草稿、受限、忙碌、存在待处理项或活跃后代的会话，不自动停止任务。显示成功、跳过和失败计数。见 `ui-workspace/src/client/archive-idle.ts` 与工作区测试。
- 6.11、8.16 目录链接只读浏览必须同时满足真实路径位于工作区内和目录策略允许。跳过指向祖先、外部或文件的链接。实际读取复核，覆盖列出后改指外部。见 `api-proxy-workspace-files.spec.ts`。
- 6.59、8.140 注册 `directory.browser.native` 和 `directory.browser.web` 工厂，保留自动选择及原来显式指定的后端，避免向浏览器额外暴露宿主机目录权限。见两个 `ui-directory-picker-*` 包的回归。
- 7.40、8.130 工作台对 JS、TS、JSX、TSX、JSON、CSS、Python 源码按需加载只读 CodeMirror，基于当前授权页搜索，无法加载时保留纯文本。分页与导出继续走本地授权。见 `workspace-files.e2e.ts`、`pdf-license-bundle.client.spec.ts`。
- 3.67、8.132 持久终端入口。沿用现有用户终端和独立用户 PTY 生命周期，终端向导选择菜单增加 Agent 终端入口，读取本 Session 的持久 PTY 尾部。空 shell 和权限拒绝保留原有说明，不自动创建额外终端。见 ui-sidebar-terminal/src/client/{TerminalGuide,AgentTerminals}.tsx、terminal-controller/src/{index,client/index}.ts。
- 7.05、8.36 终端交还。操作前复核身份、权限撤回和请求，按准确 Agent、操作者与持久终端 ID 绑定。人工输入后仍可读，模型写入、信号、主动关闭均拒绝，只有接管账号在写入结束后能显式交还，Session 清理仍能回收。后端 userInput 可选，兼容其他提供方。见 terminal/tests/service.spec.ts、terminal-bash、tool-terminal、terminal-controller/tests/controller.spec.ts、ui-sidebar-terminal/tests/agent-terminals.client.spec.tsx。
- 6.21、8.57 移动端中文输入。接入终端独立 IME 事件监听与清理，去重 iOS / 移动端 composition、keyCode 229 等输入事件，保留现有 useTheme。见 ui-sidebar-terminal/src/client/terminal-ime.ts 与 terminal-body.client.spec.tsx。仅本地模拟，未操作 Android 真机。

## REVIEW 14 项

- 3.03、8.01 我的 PR 与协同评审。在现有 Session 评审面板内，显式展开 ReviewInbox 后按主机、登录用户和查询独立订阅 requested / authored / involved，保留原有草稿、单行评审、回复、待提交评审、比较与会话内卡片。证据见 client-ui-forge/src/viewer-lists.ts、review-page.host.spec.ts、viewer-lists.host.spec.ts、review*.client.spec.*。
- 3.04、8.127 行级扩展与 GitLab 查询。forgePanel 对插件开放注册、按版本取消读取、逐文件上限、按 head 与内容缓存的 diff lens。新增可选 @deepseek-ai/dsh-experimental-forge-gitlab，仅明确列出的主机生效，无默认挂载，不接管旧项目。支持嵌套 namespace、作者/状态/范围筛选及分页。GitLab 每次实际写入重新确认目标、账号、动作和内容，前后读取同一账号，旧批准、断流、取消、跨通道、无交互路径均拒绝。证据见 forge-gitlab/src/{approval,glab,commands}.ts、对应 tests、client-ui-forge/src/{lenses,confirmations}.ts 及 confirmations.host.spec.ts。
- 3.18、8.27 远端分支与延迟工作树。worktree 支持指定远端引用、只取该分支无标签、按提交定位、可重试的首次消息延迟创建、权限和路径校验、进入和离开、双向 Git 路径和所有权恢复。现有池、旧记录、SSH/沙箱隔离和本地归档流程保留，模型工具仅进入/退出，不增加网络 fetch 入口。见 worktree、tool-worktree 及 client-ui-forge/{src/worktree.ts,tests/worktree.host.spec.ts}。
- 3.32 PTC 内 Git 操作与 PR 关联。forge-session 支持原生 shell 和嵌套调用、按工具结果解析、取消清理与已有绑定去重，GitHub/GitLab 提供解析器，无反向依赖。见 forge-session/tests/github.spec.ts 与 forge-gitlab 测试。
- 5.10 跨仓库评审与暂存。评审列表可直接关联或等待目标 Session 下次消息再关联，本地文件 stage / unstage / restore 走所有者授权及 Session 沙箱，校验摘要，丢弃需额外确认。见 local-write.host.spec.ts、review-page.host.spec.ts 和 changes-tab.client.spec.tsx。
- 5.53、8.128 workspace-changes 默认 Git 命令超时 3000ms，已有显式设置优先，见 packages/deliverables/workspace-changes/tests/plugin.spec.ts。
- 6.13 变更类型和状态栏。保留产品卡片、分层、已读标记和筛选进度，增加本地动作、diff 元数据和 .gitattributes 的 dsh-review-layer 分类。
- 6.28 窄栏评审布局。复用现有响应式面板、列表折行、操作可达和对话框，见 apps/web/tests/forge-review-responsive.e2e.ts。
- 7.04 评论定位与查询筛选。保留线程行范围及 commit 定位，支持标题/编号、作者、仓库、状态和日期排序，过时读取和不同账号结果隔离。
- 7.12 变基后的差异基准。worktree metadata 与本地 branch/diff 在 rebase 后重新解析基准，见 client-ui-forge/tests/local-diff.host.spec.ts、worktree.host.spec.ts。

保留原 Session 评审页及行评论组件，新增的行级扩展接口供挂载的插件使用。宿主向每次订阅签发随机通道，写入动作携带通道，答复必须匹配通道和单次操作标识。提供 Peer 的载体还会匹配连接。没有活跃订阅、重用旧批准、跨通道、主动取消或更换登录账号均阻止写入。多步审阅中后一步的拒绝不撤销已提交的前一步。

## DOC 5 项与 AUTO 9 项

| 编号 | 处理与本地证据 |
| --- | --- |
| DOC 3.21、8.24 | `packages/skill/skill-office` 默认一个 `office` 技能，`pythonEnvironment` 区分随包与用户 Python，用户技能可覆盖。旧配置含显式 `node` 或 `cli`（含 false），或指定 `legacySkills: true`，保留原七项技能和脚本入口。普通 Web 仍显式启用创作技能，普通 SDK 仍按原有资源条件启用。Python 主运行时锁定 `pypdf 6.21.4`，核对下载散列和 BSD-3-Clause 许可，`scripts/primary-runtime/smoke.py` 真实写读 PDF。 |
| DOC 5.52、8.123 | 新 `packages/document/tool-document` 注册 `document_render`、`document_convert` 和 `document_recalculate`，`tool-office` 兼容入口复用实现，只注册旧名称。原生请求头中的任一旧名或新名可恢复配置中的工具组，PTC 恢复后重载技能。标准和 PTC 预设分域挂载。输入在 stat 与复用缓存前检查规范路径的授权，保留子代理根会话输出归属、交付、附件和自研预览。`office-kit` 0.2.5 加入受限 Poppler，自动模式只在 Poppler 不可用时回退，保留显式引擎。Linux x64 和 arm64 在清单声明时优先 glibc 原生包，保留兼容旧清单的原生或 WASM 选择以及缺包失败。 |
| DOC 7.16 | `packages/document/office-kit/src/poppler.ts` 限制时间、页数、图像和输出字节，并在失败后清理。`tool-document/src/error.ts` 传播结构化 Office 错误。`poppler-real.spec.ts` 真实渲染旋转多页 PDF、标题伪造页数 PDF，并将损坏文件识别为 invalid-document。`tool-document.spec.ts` 检查拒权、授权后文件变化、缓存再授权、格式与限额，`legacy.spec.ts` 检查旧配置、实际调用与卸载。 |
| AUTO 3.15、8.37 | `packages/client/ui-schedule/src/client` 增加八种中英文推荐、文本检索、显示任务名和三行任务摘要的删除确认。经 `ui-workspace.startRuntimeSession` 向选定环境初始化可编辑的未发草稿，保留用户编辑。覆盖菜单、空列表、环境切换、授权及确认对话，更新 `apps/web/tests/snapshots/personal-directory-refresh/availability.expected.md`。 |
| AUTO 3.38、8.66 | 本地任务只有持久化目标 Session。沿用 `session-schedule-state.ts` 对目标 Session ID 和 active 状态的双重筛选。`session-schedule-state.client.spec.ts`、`session-schedule-mark.client.spec.tsx` 和实机浏览器 `schedule-after.e2e.ts` 证明其他会话、已结束任务和未就绪目录不误标。 |
| AUTO 5.14、8.20 | `packages/todo/tool-todo/src/reminder.ts` 按原有投影回放和重建计数。提醒默认关闭，启用后默认 64 条完成的助手消息和 16384 个 UTF-16 代码单元上限。只在已接受步骤追加 `user/message`，来源为 `todo-reminder`，形式为 snapshot，写入对应 sections。旧 `todo/write` 不变。冷启动、检查点与截断测试见 `todo-reminder.spec.ts`，真实模型请求回放见 `snapshots/session/todo-reminder`。 |
| AUTO 5.22 | `packages/guard/repeat-tool-reminder` 和 `packages/bundle/base/cordis.patch.yml` 对成功的 wait_agent、job_output、ask_user_question 清空计数，失败仍计数。忽略嵌套调用，不计入 todo_write、team_task_update、update_goal 状态更新。原 repeat-tool-reminder 回放验证连续写 Todo 不误报，新 todo-reminder 回放验证连续 read 仍提醒。 |
| AUTO 5.55、8.138 | `packages/schedule/schedule/src/runtime.ts` 与 `index.ts` 提供宿主侧 `ctx.schedule.submit(id, { text })`，沿用版本 1 存储行和原绑定 Session，计时与观测共用串行入口、每分钟准入和执行中保护。观测按 UTF-8 JSON 文本限 10 MiB，作为数据与原说明一起投递。恢复与入队前检查权限和归档状态，复用待处理消息 ID，保留下一次原定触发。新增 `source-delivery.spec.ts` 七项覆盖重启、限额、撤权、归档、排队消息恢复、回执写入失败和停止。 |

标准组合只注册 `document_*`。依赖旧名的自定义配置继续使用 `tool-office`，避免同一模型同时看到两套工具。调度存储与 Session 收件箱分开提交。进程若在消费消息与保存回执之间异常退出，仍可能无法确认投递结果。

## 迁移指南

以下为决策清单中的上游目录名。AUTO 没有独立迁移指南。P5 根据本地插件职责适配，用例与保留项见上表。

- UI 使用 `client-module-metadata`、`shared-search-filter`、`client-packages-dynamic-plugins`、`factory-content-roots`、`general-settings-group-slots`、`hoc-slot-children-outlet`、`list-item-roots`、`react-19-client-runtime`、`responsive-standard-props`、`slot-class-name-props`、`theme-standard-prop`、`client-ui-rewind-removed`。
- CHAT 使用 `session-status-package`、`action-card-blocks`、`session-panel-entries`、`session-retain-conversation-facet`、`independent-action-cards`、`conversation-focus-kinds`、`session-panel-indicators`、`chat-node-presentation-hook`、`session-panel-indicator-removed`、`session-panel-activities-api`。
- WORK 使用 `directory-picker-composition`。
- REVIEW 使用 `create-worktree-tool-merged`、`forge-command-rules`、`forge-provider-hosts`、`forge-rate-limited-failure`、`archive-worktrees-without-sandbox-policy`、`forge-local-changes-head`、`forge-review-lists-host-scope`、`forge-viewer-list-rows`、`workspace-changes-timeout`、`forge-tool-missing-failure`、`forge-viewer-list-queries`。
- DOC 使用 `office-operation-tools`、`office-single-skill`、`office-tools-renamed-document`。

## 验证

以下均为本地定向回归。多轮用例存在重叠，只按范围列出。Web 使用编译后的应用和本地 Chromium，对外部服务使用隔离夹具。

| 范围 | 结果与判定 |
| --- | --- |
| 客户端与网关权限 | Node 24.22.3 运行 143 个文件共 2,917 项。Node 22.19.0 分批运行 141 个文件共 2,516 项及 2 个文件共 401 项。两版均通过。新增文档浮层、视口和显式隔离请求处理后，两版分别再验 17 个文件 351 项。包含跨环境、文件版本、工作目录、重新绑定和草稿修订变化，以及项目管理员不能直接答复宿主审批等反例。 |
| 会话交互 | Node 24 重点复验 16 个文件 489 项，另测阅读状态、拖拽、公式、键盘与工作区。Node 22 复验 41 个文件 1,268 项。两版补验内容水位和选区过滤各 104 项。31 个 Web 场景文件分批回放，修正交互预期后复验工作台、跨行代码链接及附件场景。 |
| 插件与跨账号 | `client-plugin-live`、`plugin-startup-isolation`、`hmr-live` 覆盖动态插件加载、缓存、热更新、故障隔离及草稿保留。项目协作、账号启动偏好、运行身份及跨环境工作台草稿 21 项通过。管理后台 `build:admin` 和模型、插件相关 9 个文件 206 项通过。 |
| 移动端 | `pnpm run check:android` 完成调试包、测试包、静态检查和本机单元测试，Gradle 执行 198 个任务。没有运行连接设备的任务。Web 窗口矩阵包含 17 种配置，宽度 320–1,025 像素，覆盖折叠屏、横屏和平板等，8 个文件共 45 项通过。CoHarness 和官方配置均实际构建，两个 Node 版本对两个品牌各验 2 项，检查图标尺寸、品牌颜色、透明度、内容哈希和裁剪安全区。 |
| 评审和终端 | Forge、工作树及终端用本地 Git 仓库、模拟 provider 和 CLI 验证。Node 24 最新联合回归 31 个文件 1,134 项、Node 22 为 29 个文件 966 项，最后两版各复验 8 个文件 363 项。终端专项 Node 24 通过 531 项、Node 22 含 Forge 权限用例通过 581 项，各跳过 2 个平台用例。`pty-tools-sandbox-backend` 无密钥回放通过。浏览器 13 个文件 59 项中 58 项首轮通过，余下 1 项确认模拟提供方名字由 GitHub 改为 Review，修正快照后重放通过。覆盖点击允许前零写入、多步评审、空 Shell 提示、断流、跨通道答复和重复批准。 |
| 文档和调度 | 两个 Node 版本分别运行 80 个文件 2,234 项、11 项无密钥 headless 回放、8 项 SDK 装配测试，均通过。另有 15 项文档、调度及环境恢复浏览器测试。macOS arm64 单文件通过 `sdk-office` 和 `sdk-authoring`，实际从 DOCX 生成 22,328 字节 PDF，验证 Poppler、pypdf 和默认技能。构建驱动为 Node 24.22.3，单文件载体 Node 24.24.0，工作区内置 Node 24.21.0、Python 3.12.14 保持原锁定值。 |
| 数据 | [持久化记录](../../docs/persistence-changes/2026-12-16-coharness-todo-reminder.zh.md)覆盖 8 个根，沿用 v7 的 `user/message`。两版 Node 分别以 `snapshots/session/todo-write` 的 v2、v3、v6、v7 文件为来源，在临时目录读取、追加提醒、关闭再重开，核对原待办和单条提醒。v2、v3、v6 的原字节、inode 和 mtime 保持不变，v7 仅在当前代追加。历史格式 v0–v7 共 8 份引用通过。没有重写旧代或更改现有数据库版本。 |
| 构建和交付 | Node 24.22.3 执行 `pnpm run build`，8 项通过，记录 301 个客户端产物。再次完成插件热重载实测。Gateway 类型检查和构建通过，资源、路由 3 文件 127 项通过。新增实际 PNG 响应头验证，宿主两版 Node 各 2 项通过。Web TypeScript 项目单独无输出检查通过。 |
| 仓库检查 | `hygiene` 21 项、`doc-sync` 41 项通过。新增安装图标说明后复验 2,542 组双语配对、依赖目录、430 份包摘要和文档预算。`lint:contracts-ready` 全仓通过，最后的安装图标、资源响应与测试文件另做定向 lint。`duplication` 完成，报告 61 处重复。升级记录 26 个文件和上游归属校验通过，`git diff --check` 及本阶段新增文件尾部检查通过。 |

## 长会话性能

对照同一台 macOS arm64 上的 [Chromium 脚本](../../apps/web/tests/workspace-latency.perf.ts)，每侧 5 次独立启动，88 轮固定对话。下表为毫秒，中位数后列出最小和最大值。`dsh:boot:mounted` 使用页面时钟，其他操作使用测试驱动的经过时间。点击后等待末轮内容和两次绘制回调。恢复时主动关闭事件连接，等重新订阅并核对未提交的草稿。

| 操作 | P4 | P5 | 中位数差值 |
| --- | ---: | ---: | ---: |
| Web 挂载 | 213.6（203.4–227.7） | 231.4（223.3–289.9） | +17.8 |
| 从导航到会话列表条目可见 | 548.1（530.1–981.5） | 580.3（556.1–786.2） | +32.1 |
| 点击到最后一轮绘制 | 107.9（89.1–138.8） | 116.4（108.9–123.4） | +8.5 |
| 滚动 30 帧 | 500.0（499.9–500.0） | 500.0（499.9–500.0） | +0.0 |
| 断线到重新订阅并恢复草稿 | 512.6（437.2–564.9） | 410.7（394.5–566.3） | -101.9 |

每次滚动 540 像素，P4 和 P5 中超过 25 毫秒的帧分别为 0 和 0。采样包含 Chromium 调度与本机负载，无法代表真机、生产网络或持续吞吐。最终构建在其他回归结束后单独复测。挂载、列表可见和历史绘制的中位数分别增加 17.8、32.1 和 8.5 毫秒，断线恢复中位数缩短 101.9 毫秒。较早的 P5 构建也观察到挂载中位数为 238.9 毫秒。启动耗时增加需要在试点继续观察，当前样本不足以确定原因。

## 回退与余项

本机工作树旁的 `rollback-p4` 保存 P5 开始前的源码包（25,456 个文件）和 P4 的 5 个 macOS arm64 wheel。源码包 SHA-256 为 `78ee416e56604f6fa410808dd6b9f1441af13723ee8243068f52b357face8062`，文件清单、wheel 内部完整性和 6 项 SHA-256 已校验。归档未包含线上数据或密钥。回退时在独立目录恢复匹配的宿主和组件，先验证可读性并核对试点新增数据，禁止原地覆盖 Session 代文件或降级数据库。

P6、P7 仍待实施。保留真实模型与代码托管服务验证、跨平台原生套件、Android 真机、全覆盖率、完整快照、CI、部署和恢复演练待办。未发布或修改部署。
