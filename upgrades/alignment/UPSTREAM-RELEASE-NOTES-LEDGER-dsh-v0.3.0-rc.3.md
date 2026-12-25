# DSH 0.3.0-rc.3 增量发布条目与迁移指引

本表从 [0.2.2-rc.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.3) 之后的十次发布提取中文区的项目符号，每条保留原始次序和发布链接。英文区一一对应，不重复计数。编号点前为发布序号，点后为该版中文条目序号。每份原始说明的 SHA-256 见[决策清单](../manifests/UPGRADE-MANIFEST-dsh-v0.3.0-rc.3.json)。

同一变化可能多次出现。0.3.0-rc.1 是从 0.2.2-rc.5 起的汇总，其中 122 条直接指回较早条目，其他合并或扩写的内容独立列出。重复项随同一主题验收一次。迁移指南目录取自目标树，目录版本可能表示变化发生前的版本。

“必核”要求证明已覆盖或修复缺口，“适配”要求在本地实现中承接，“保留”沿用现有行为，“暂缓”保留为单独评审的可选项，“排除”表示本轮不移植。P6 的试点、保留和排除范围见[实施记录](../plans/UPGRADE-PLAN-dsh-v0.3.0-rc.3-P6.md)。主题编号对应下表的本地入口和验收条件。阶段顺序及放行条件见[升级计划](../plans/UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)。

## 主题与可观察结果

| 主题 | 本地入口 | 实施范围 | 验收场景 |
| --- | --- | --- | --- |
| ENV · 工具链与原生产物 | [package.json](../../package.json) | 核准 Node 支持区间与 pnpm 锁文件，在 CI、安装器、原生插件和远端 helper 使用同一运行时清单。 | 新旧最低版本预检、各平台打包安装与原生模块加载，记录不再支持的节点。 |
| CDS · Cordis 事件、加载与热更新 | [vendor/README.md](../../vendor/README.md) | 按本地 vendoring 记录重放改动，核对 emit 聚合错误、取消监听、同名依赖解析及热替换。 | 监听器中途退出或抛错、配置覆盖、模块未求值和重复卸载均有回归，用真实 Loader 启动。 |
| PRIV · 日志、遥测与请求元数据 | [packages/session/session-log-deepseek](../../packages/session/session-log-deepseek) | 在实际模型路由和最终上报端点核验授权，分别审查会话正文、父子标识、设备信息及批处理。 | 模拟官方、自定义和重定向端点，未经明确授权的端点收到零条会话日志，撤权后停止待发送批次。 |
| NET · 连接与远程鉴权 | [gateway](../../gateway) | 保留 Gateway 的组织、项目、设备和运行代次校验，只移植保活、断线恢复与失效处理。 | 双账号、双端口、撤权、进程换代和弱网重连均不能复用失效权限或重复投递审批。 |
| SAND · 工作区、浏览器与执行授权 | [packages/context/execution-authority](../../packages/context/execution-authority) | 分开审查 cwd、工作区根、链接目录与 worktree 元数据，复核浏览器驱动权限和资源释放，保持沙箱和项目授权交集。 | 只读、越界写、关联工作树、授权过期及取消后的子进程清理均覆盖真实后端。 |
| SESS · 会话构建和持久化 | [packages/core/session](../../packages/core/session) | 拆分 Session 接口、存活实例和事件访问，迁移创建、打开、派生、尾部追加及释放责任。 | JSONL 与 Gateway 各自覆盖并发、重启、取消、派生和写后可读，已提交的旧代逐字节不变。 |
| DB · 本地格式与 SQLite | [packages/session/session-persistence-sqlite](../../packages/session/session-persistence-sqlite) | 保留本地格式链和压缩表，隔离上游同名包。独立评估查询、统计和归档能力。 | 用副本验证格式识别、相邻升级、压缩读写及未知库拒绝，无跨实现写入、隐式导入或版本回退。 |
| PROJ · 状态、投影与列表 | [packages/session/session-projection](../../packages/session/session-projection) | 把状态与客户端视图分开，迁移缓存、出错单元水位、按事件通知和列表查询。 | 全量回放与缓存命中结果一致，单元失败可见，重连无跳帧，私有状态不会进入共享视图。 |
| AG · Agent 创建、收件箱与预设 | [packages/core/agent](../../packages/core/agent) | 收敛到 ctx.agents，先迁移真实调用者，再处理旧 agents 配置及恢复资格。 | 旧 profile、首次发言、打断、步骤前异常和无预设历史不会丢消息、重复创建或隐式改权限。 |
| CTX · 系统提示、上下文与压缩 | [packages/core/system-prompt](../../packages/core/system-prompt) | 按来源记录提示增量，检查时间、目录、引用、历史裁剪和压缩重建对本地记忆与项目上下文的影响。 | 相同日志重放出相同模型请求，时区、目录变化及压缩后工具清单准确，私有上下文隔离。 |
| SUB · 子代理与团队 | [packages/subagent](../../packages/subagent) | 逐个迁移可继续声明、历史继承、容量、状态、模型及权限变更，保留 CoHarness 的任务寻址规则。 | 父子会话、任务认领、取消、模型失败、团队重连及并发上限可复现，关闭后无迟到通知。 |
| TOOL · 工具组合与调用 | [packages/core/tools](../../packages/core/tools) | 从 setExecutor 迁移到 setRoot，核对 Agent 工具集、条件注册、错误码、父调用、审批与 UI 呈现。 | Native、PTC 和受限预设分别验证可见与可调用集合，禁用工具不可因插件开启而重现。 |
| PTC · PTC 与工作进程 | [packages/ptc-runtime](../../packages/ptc-runtime) | 联动宿主、bootstrap、工作进程及 SSH helper，显式选择程序格式，登记仍引用 Python 运行时的组合。 | 混合协议在首个程序前明确失败，重连和目录切换重置状态，超时传到嵌套工具，首尾进程均可清理。 |
| FS · 文件与搜索工具 | [packages/fs](../../packages/fs) | 对齐二进制写入、部分搜索结果、超大输出和补丁默认值，复核本地编辑工具组合。 | 本地、沙箱和 SSH 字节一致，权限失败可区分，无效路径不产生引用，补丁失败不会静默丢改动。 |
| EXEC · 可切换执行主机 | [packages/ssh](../../packages/ssh) | 仅交付管理员独立登记、单独授权的 B 机验证。保留现有 SSH 和受管选路。个人通用跨主机与远端 Node 供应单独留稿。 | 普通机器和验证机互斥。用户确认目标与仓库，每次确认文件清单、删除项、基线、目录和固定命令，变更或撤权即拒绝，完成与中断后清理。 |
| MODEL · 模型路由和重试 | [packages/llm/model-provider-config](../../packages/llm/model-provider-config) | 映射模型目录、推理档位、错误分类和图片上传，保持项目密钥与个人配置隔离。 | 空响应、坏参数、限流、切换模型溢出和多图取消都有界终止，重试不重复执行工具。 |
| PI · pi-ai 与自定义模型 | [packages/llm/llm-pi-ai](../../packages/llm/llm-pi-ai) | 单独审查 pi-ai 补丁、目录、推理选项、图片预算与 OAR 独立依赖。 | 同名路由、目录外模型、工具切换、网关错误分类和 OAR 启动分别通过。 |
| WEB · 检索、抓取与计量 | [packages/web](../../packages/web) | 保留已存提供方，未配置时固定使用 Search API。仅管理员显式启用后按模型路由，保留请求事件和用量结算。 | 官方与第三方模型、显式覆盖、无模型调用、网络失败和预算结算各测一例。 |
| SDK · SDK、ACP 与运行组合 | [packages/sdk](../../packages/sdk) | 同步 TypeScript 和 Python 的创建、恢复、时区、权限与流式字段，分开核对最小和预设组合。 | 两个 SDK、ACP、headless 和打包后的 Python 运行时回放同一用例，最小组合无意外工具。 |
| MCP · MCP 工具与资源 | [packages/mcp](../../packages/mcp) | 对照现有代次管理，迁移工具懒加载、分服务器配置、资源、取消和失效恢复。 | 同名服务器重载时旧回调不生效，工具列表随授权变化，显式导入前无凭据复制。 |
| CON · 第三方连接器与 IM | [packages/mcp](../../packages/mcp) | 暂缓新增连接器和 IM，保留既有 MCP 与 Webhook。默认组合不加载新工具、不绑定账号、不发起额外传输。 | 出厂组合不出现新工具或额外请求。未来另验解绑、凭据到期、群聊权限、附件与身份映射。 |
| PLUGIN · 插件市场、配置与技能 | [packages/boot/plugin-manager](../../packages/boot/plugin-manager) | 保留管理员控制、版本批准及持久配置，映射 Git 来源、检查工具、重载和设置入口。 | 私有来源、安装脚本授权冲突、版本切换和重启后配置一致，普通成员无法越权操作。 |
| UI · 客户端插件与布局 | [packages/client/runtime](../../packages/client/runtime) | 在本地 React 19 组合验证动态模块、样式回收、插槽、主题、弹窗和窄屏宿主。 | 真实构建加载、卸载、重载插件，切换工作台和 Android 窄屏，焦点、滚动与样式不泄漏。 |
| CHAT · 会话列表、消息和输入 | [packages/client/ui-conversation](../../packages/client/ui-conversation) | 将状态、未读、草稿、引用、提问、渲染和输入修复映射到本地客户端。 | 双会话切换及断线恢复后草稿、附件和答案完整，未读按用户隔离，长会话不跳滚动位置。 |
| WORK · 工作区、文件视图与终端 | [packages/client/ui-sidebar-files](../../packages/client/ui-sidebar-files) | 对齐文件树、目录选择、终端交接、引用和工作区操作，走原有权限路径。 | 越界链接、目录切换、终端接管、中英文输入及归档时活跃会话均有可见反馈。 |
| REVIEW · 代码审阅与工作树 | [packages/experimental/forge](../../packages/experimental/forge) | 保留 GitHub 和本地 Forge。GitLab 仅允许显式配置的主机，每次写入均独立审批。适配评审列表、行评论、工作树基准与限流。 | 多仓库和多账号间结果隔离，变基后差异准确，评论锚点及写入确认可核实。 |
| DOC · Office 与文档交付 | [packages/document](../../packages/document) | 标准预设使用 document_*，保留旧 tool-office 配置和历史记录，文档读取与预览沿用项目授权。 | 旧会话可读，工具说明与产物入口对应，损坏文档有界失败，跨空间文档仍需授权。 |
| CUA · 电脑操作与投屏 | [packages/computer-use](../../packages/computer-use) | 保留现有驱动。单窗口操作和 Web 临时预览分别默认关闭，预览只供当前操作者查看。暂缓辅助程序分发、专用 MCP 组合与指针轨迹。 | 在真实 macOS 和 Windows 验证撤权、取消、按键释放、窗口选择与预览隔离，未授权设备不启动。 |
| AUTO · 计划、任务和提醒 | [packages/schedule](../../packages/schedule) | 调度观测沿用原会话和任务存储。成功等待清空重复计数，待办提醒默认关闭。 | 重启和撤权后任务不重复执行，真实等待不触发重复调用提示，提醒可回放。 |
| LAB · 续跑、时间线、侧聊与诊断 | [packages/experimental/inspector](../../packages/experimental/inspector) | 可选启用任务树、时间线、侧聊、诊断和恢复。自动续跑仅覆盖首轮纯文本且能证明模型请求尚未发出的输入。 | 重复启动、未完成外部写入、拒绝恢复及跨用户读取均有安全结果。 |
| VOICE · 语音识别与朗读 | [packages/experimental/speech-to-text-sensevoice](../../packages/experimental/speech-to-text-sensevoice) | 保留本地 SenseVoice。云听写和朗读分别默认关闭，单独开通，按次授权，可随时停止。 | 关闭后无网络请求，撤权中止录音和播放，不跨会话继续。 |
| ACCOUNT · 个人账号、历史导入和官方推荐 | [gateway](../../gateway) | 沿用团队身份与历史范围，排除官方账号登录、个人历史灌入、个性化和反馈默认挂载。 | 出厂工具、请求和设置页无新增账号依赖或数据上报，受限聊天模式保持原有工具集合。 |
| SHARE · 分享与协作 | [gateway](../../gateway) | 保留本地成员权限和协作实现，只比较共享重连、图片和只读视图。 | 移除成员后旧链接和流失效，观察者无法执行写操作。 |
| DESK · 上游桌面发行与原生预览 | [apps/web](../../apps/web) | 本轮不移植 Electron 发行渠道、远程默认配置、安装器与共享纹理，浏览器通用问题另核。 | 发布清单未加入桌面端产物，Web、Android 和现有节点安装路径不变。 |
| QA · 测试、生成物与交付 | [scripts](../../scripts) | 以本地工作流为准，逐项复核脚手架、构建、发布脚本、生成目录、许可证与快照变化。 | 从干净检出复现构建、快照和安装，保留版本摘要与上版回退演练记录。 |

## 1. [dsh-v0.2.2-rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.4)

2026-11-17 发布，共 2 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 1.01 | 异常模型响应的处理 | MODEL | 必核 | P4 |  |
| 1.02 | 桌面分享创建 | SHARE | 保留 | P6 |  |

## 2. [dsh-v0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)

2026-11-18 发布，共 1 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 2.01 | 按模型路由检索与计量 | WEB | 适配 | P4 |  |

## 3. [dsh-v0.2.3-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.1)

2026-11-22 发布，共 75 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 3.01 | 私有 Git 插件源 | PLUGIN | 适配 | P4 |  |
| 3.02 | 任务树、阻塞与报告 | LAB | 适配 | P6 |  |
| 3.03 | 我的 PR 与协同评审 | REVIEW | 适配 | P5 |  |
| 3.04 | 行级扩展与 GitLab | REVIEW | 适配 | P5 |  |
| 3.05 | 会话状态分区和停靠 | CHAT | 适配 | P5 |  |
| 3.06 | 未读与侧栏状态 | CHAT | 适配 | P5 |  |
| 3.07 | 设备配对和登录链接 | NET | 保留 | P1 |  |
| 3.08 | 连接器登录与自动续期 | CON | 暂缓 | P6 |  |
| 3.09 | 七类外部服务接入 | CON | 暂缓 | P6 |  |
| 3.10 | 团队开关与成本提示 | SUB | 必核 | P3 |  |
| 3.11 | 模型选择、消息来源与结果投递 | SUB | 必核 | P3 |  |
| 3.12 | 子会话历史分隔 | CHAT | 适配 | P5 |  |
| 3.13 | 列表与引用候选延迟 | PROJ | 必核 | P2 |  |
| 3.14 | 跨语言模糊筛选 | UI | 适配 | P5 |  |
| 3.15 | 自动化推荐和删除交互 | AUTO | 适配 | P5 |  |
| 3.16 | 图片并发与限流 | MODEL | 必核 | P4 |  |
| 3.17 | 抓取失败原因 | WEB | 适配 | P4 |  |
| 3.18 | 远端分支与延迟创建工作树 | REVIEW | 适配 | P5 |  |
| 3.19 | 长历史与大表格渲染 | CHAT | 适配 | P5 |  |
| 3.20 | 布局与排序 | UI | 适配 | P5 |  |
| 3.21 | Office 技能归并和 PDF 读取 | DOC | 适配 | P5 |  |
| 3.22 | 压缩摘要预览 | CTX | 适配 | P3 |  |
| 3.23 | 应用菜单和快捷键 | DESK | 排除 | P6 |  |
| 3.24 | 空白输入召回历史 | CHAT | 适配 | P5 |  |
| 3.25 | 文件插入草稿 | WORK | 适配 | P5 |  |
| 3.26 | 拖动会话到侧栏 | CHAT | 适配 | P5 |  |
| 3.27 | 自定义推理级别 | MODEL | 必核 | P4 |  |
| 3.28 | 读者动作范围 | SHARE | 保留 | P6 |  |
| 3.29 | 切换路由后超长上下文恢复 | MODEL | 必核 | P4 |  |
| 3.30 | 上传无响应和取消 | MODEL | 必核 | P4 |  |
| 3.31 | 单文件运行时恢复旧会话 | SDK | 必核 | P4 |  |
| 3.32 | PTC 内 Git 操作与 PR 关联 | REVIEW | 适配 | P5 |  |
| 3.33 | macOS 输入光标 | CHAT | 适配 | P5 |  |
| 3.34 | 剪贴板拒绝后反馈 | UI | 适配 | P5 |  |
| 3.35 | Windows 安装与卸载 | DESK | 排除 | P6 |  |
| 3.36 | Windows 外部应用启动 | DESK | 排除 | P6 |  |
| 3.37 | 账户子窗口关闭 | DESK | 排除 | P6 |  |
| 3.38 | 任务标记误报 | AUTO | 适配 | P5 |  |
| 3.39 | 切换会话保留附件 | CHAT | 必核 | P5 |  |
| 3.40 | 重启提示与真实生效状态 | PLUGIN | 适配 | P4 |  |
| 3.41 | 排除不存在的文件引用 | WORK | 适配 | P5 |  |
| 3.42 | 个性化视图后台创建 | ACCOUNT | 排除 | P6 |  |
| 3.43 | 大文件和海量匹配 | FS | 适配 | P3 |  |
| 3.44 | 切换目录后的引用归属 | WORK | 适配 | P5 |  |
| 3.45 | 任务领取与重复完成 | SUB | 必核 | P3 |  |
| 3.46 | PWA 安装图标 | UI | 适配 | P5 |  |
| 3.47 | 桌面诊断历史 | DESK | 排除 | P6 |  |
| 3.48 | 手动路径输入与选区 | CHAT | 适配 | P5 |  |
| 3.49 | 超限图片缩放 | PI | 适配 | P4 |  |
| 3.50 | 同主机多端口登录隔离 | NET | 必核 | P1 |  |
| 3.51 | 模型菜单点击范围 | UI | 适配 | P5 |  |
| 3.52 | 按来源更新指令与 SDK 时区 | CTX | 适配 | P3 |  |
| 3.53 | Loader、YAML 与配置约束 | CDS | 必核 | P1 |  |
| 3.54 | 检查工具合并 | PLUGIN | 适配 | P4 |  |
| 3.55 | 客户端读取插件配置 | PLUGIN | 适配 | P4 |  |
| 3.56 | 补丁热更新 | CDS | 必核 | P1 |  |
| 3.57 | 设置入口迁移 | PLUGIN | 适配 | P4 |  |
| 3.58 | 跨平台输入授权 | CUA | 适配 | P6 |  |
| 3.59 | MCP 入口与调用模式 | CUA | 保留 | P6 |  |
| 3.60 | 持久执行、结果检查和 Python 退出 | PTC | 必核 | P3 |  |
| 3.61 | 错误分类与字段迁移 | TOOL | 必核 | P3 |  |
| 3.62 | 导出与私有子路径收敛 | QA | 必核 | P7 |  |
| 3.63 | 状态包与面板接口 | CHAT | 适配 | P5 |  |
| 3.64 | 样式挂载和类名规则 | UI | 适配 | P5 |  |
| 3.65 | 目录根与工作树进出授权 | SAND | 必核 | P1 |  |
| 3.66 | 推荐默认显示 | ACCOUNT | 排除 | P6 |  |
| 3.67 | 持久终端入口 | WORK | 适配 | P5 |  |
| 3.68 | 可选 SQLite 存储 | DB | 保留 | P2 |  |
| 3.69 | 鉴权抽象与 API 凭据 | MODEL | 必核 | P4 |  |
| 3.70 | 派生历史及 parentSource | SESS | 必核 | P2 |  |
| 3.71 | 只读列表和受限跨会话消息 | PROJ | 暂缓 | P2 |  |
| 3.72 | 恢复时指定权限 | SDK | 必核 | P4 |  |
| 3.73 | 可用并发槽与占用 | SUB | 必核 | P3 |  |
| 3.74 | 分会话输入占位 | CHAT | 适配 | P5 |  |
| 3.75 | 按需暴露工具 | MCP | 适配 | P4 |  |

## 4. [dsh-v0.2.3-alpha.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.2)

2026-11-22 发布，共 1 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 4.01 | Node 最低版本调整 | ENV | 必核 | P1 |  |

## 5. [dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)

2026-11-28 发布，共 63 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 5.01 | 云端听写 | VOICE | 适配 | P6 |  |
| 5.02 | 语音播报 | VOICE | 适配 | P6 |  |
| 5.03 | 原生文档演示 | DESK | 排除 | P6 |  |
| 5.04 | IM 消息与任务双向交互 | CON | 暂缓 | P6 |  |
| 5.05 | 连接器目录和试连 | CON | 暂缓 | P6 |  |
| 5.06 | 历史指令与工具变化 | CTX | 适配 | P3 |  |
| 5.07 | 子会话输入、图片和停止 | SUB | 必核 | P3 |  |
| 5.08 | 目录链接读写分离 | SAND | 保留 | P1 |  |
| 5.09 | 关联工作树暂存与提交 | SAND | 必核 | P1 |  |
| 5.10 | 跨仓库评审与暂存 | REVIEW | 适配 | P5 |  |
| 5.11 | 查看交付、工具和重试轨迹 | UI | 适配 | P5 |  |
| 5.12 | 程序交互 | PTC | 必核 | P3 |  |
| 5.13 | 时间线摘要和暂停反馈 | LAB | 适配 | P6 |  |
| 5.14 | 待办遗漏提示 | AUTO | 适配 | P5 |  |
| 5.15 | 会话 ID 操作 | CHAT | 适配 | P5 |  |
| 5.16 | macOS 全屏侧栏 | DESK | 排除 | P6 |  |
| 5.17 | 输入框引用插件 | PLUGIN | 适配 | P4 |  |
| 5.18 | 更新检查进度 | PLUGIN | 适配 | P4 |  |
| 5.19 | 模型排序及凭据编辑 | MODEL | 必核 | P4 |  |
| 5.20 | 步骤前失败保留消息 | AG | 必核 | P3 |  |
| 5.21 | 工作步骤完成态 | CHAT | 适配 | P5 |  |
| 5.22 | 等待动作的重复计数 | AUTO | 适配 | P5 |  |
| 5.23 | 低权限请求与升级授权 | SAND | 必核 | P1 |  |
| 5.24 | 流式浮层定位 | CHAT | 适配 | P5 |  |
| 5.25 | 子会话选中状态 | CHAT | 适配 | P5 |  |
| 5.26 | CLI 版本预检退出 | SDK | 必核 | P4 |  |
| 5.27 | HTTP 连接失效后恢复 | MCP | 必核 | P4 |  |
| 5.28 | 时间读数标识 | CTX | 适配 | P3 |  |
| 5.29 | 发送与检索错误提示 | UI | 适配 | P5 |  |
| 5.30 | 安装脚本授权与重试 | PLUGIN | 适配 | P4 |  |
| 5.31 | 源码启动扫码状态 | NET | 保留 | P1 |  |
| 5.32 | Zod 依赖去重 | ENV | 必核 | P1 |  |
| 5.33 | 操作中状态和长错误 | PLUGIN | 适配 | P4 |  |
| 5.34 | 标题菜单截断 | CHAT | 适配 | P5 |  |
| 5.35 | 新分支相对顺序 | CHAT | 适配 | P5 |  |
| 5.36 | 宽表格和图片间距 | CHAT | 适配 | P5 |  |
| 5.37 | 统计视图锚点与偏好 | CHAT | 适配 | P5 |  |
| 5.38 | 非法参数可重试 | PI | 适配 | P4 |  |
| 5.39 | 账户重登录后的模型偏好 | ACCOUNT | 排除 | P6 |  |
| 5.40 | 桌面分享登录与断线续连 | SHARE | 保留 | P6 |  |
| 5.41 | 补丁编辑默认值 | FS | 适配 | P3 |  |
| 5.42 | React 运行时及类型 | UI | 保留 | P5 |  |
| 5.43 | 脚本和样式隔离 | UI | 适配 | P5 |  |
| 5.44 | 插槽与基础组件分片 | UI | 适配 | P5 |  |
| 5.45 | 应用身份、启动与观察 | CUA | 适配 | P6 |  |
| 5.46 | 按组合定位同名插件 | CDS | 必核 | P1 |  |
| 5.47 | 追加部署模型路由 | PI | 适配 | P4 |  |
| 5.48 | 默认检查工具与 MCP 服务 | SDK | 必核 | P4 |  |
| 5.49 | 遥测批处理 | PRIV | 必核 | P1 |  |
| 5.50 | 长任务进度反馈 | UI | 适配 | P5 |  |
| 5.51 | 端到端写入二进制 | FS | 必核 | P3 |  |
| 5.52 | 文档工具、PDF 引擎和 Linux 原生库 | DOC | 适配 | P5 |  |
| 5.53 | 工作区变更命令超时 | REVIEW | 适配 | P5 |  |
| 5.54 | 分服务器启停 | MCP | 适配 | P4 |  |
| 5.55 | 任务观测输入 | AUTO | 适配 | P5 |  |
| 5.56 | 父子请求标识 | PRIV | 必核 | P1 |  |
| 5.57 | 单次选择执行环境 | EXEC | 适配 | P6 |  |
| 5.58 | Native 与 PTC 注册表 | TOOL | 必核 | P3 |  |
| 5.59 | 结果检查提示 | PTC | 必核 | P3 |  |
| 5.60 | SQL 统计和闲置归档 | DB | 保留 | P2 |  |
| 5.61 | 堆诊断与报告保护 | QA | 必核 | P7 |  |
| 5.62 | 更新渠道 | DESK | 排除 | P6 |  |
| 5.63 | 侧聊分支 | LAB | 适配 | P6 |  |

## 6. [dsh-v0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)

2026-12-05 发布，共 62 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 6.01 | 中断后续跑 | LAB | 适配 | P6 |  |
| 6.02 | 工作区批量归档 | WORK | 适配 | P5 |  |
| 6.03 | 大量会话与历史图片启动 | PROJ | 必核 | P2 |  |
| 6.04 | 侧栏交互性能 | UI | 适配 | P5 |  |
| 6.05 | QQ 附件与转发 | CON | 暂缓 | P6 |  |
| 6.06 | Telegram 双身份 | CON | 暂缓 | P6 |  |
| 6.07 | 机器人绑定与管理 | CON | 暂缓 | P6 |  |
| 6.08 | 调用步骤展示 | PTC | 必核 | P3 |  |
| 6.09 | Office 纹理同步 | DESK | 排除 | P6 |  |
| 6.10 | 推理选项可用性 | MODEL | 必核 | P4 |  |
| 6.11 | 目录链接定位 | WORK | 适配 | P5 |  |
| 6.12 | 收起时的状态计数 | CHAT | 适配 | P5 |  |
| 6.13 | 变更类型和状态栏 | REVIEW | 适配 | P5 |  |
| 6.14 | Messages 非法参数重试 | MODEL | 必核 | P4 |  |
| 6.15 | 窄屏抽屉浮层 | UI | 适配 | P5 |  |
| 6.16 | 嵌套错误栈与无栈标识 | QA | 必核 | P7 |  |
| 6.17 | 金额与未闭合公式 | CHAT | 适配 | P5 |  |
| 6.18 | 弱网恢复 | NET | 必核 | P1 |  |
| 6.19 | 共享页载入 | SHARE | 保留 | P6 |  |
| 6.20 | 安装详情按钮 | PLUGIN | 适配 | P4 |  |
| 6.21 | 移动端中文输入 | WORK | 必核 | P5 |  |
| 6.22 | 未处理异常与宿主存活 | PTC | 必核 | P3 |  |
| 6.23 | 恢复和派生时的状态提示 | PTC | 必核 | P3 |  |
| 6.24 | 导入会话轮次排序 | ACCOUNT | 排除 | P6 |  |
| 6.25 | 选项标签不进入答案 | CHAT | 适配 | P5 |  |
| 6.26 | 非活跃窗口首次点击 | DESK | 排除 | P6 |  |
| 6.27 | 无文本取消原因 | TOOL | 必核 | P3 |  |
| 6.28 | 窄栏评审布局 | REVIEW | 适配 | P5 |  |
| 6.29 | 网关转发错误归类 | PI | 适配 | P4 |  |
| 6.30 | 本地子任务终止状态 | SUB | 必核 | P3 |  |
| 6.31 | 服务器增删提示 | MCP | 适配 | P4 |  |
| 6.32 | 工作区变更后重建 | PTC | 必核 | P3 |  |
| 6.33 | 观看者图片 | SHARE | 保留 | P6 |  |
| 6.34 | 复制不带运行状态 | CHAT | 适配 | P5 |  |
| 6.35 | 不思考档位 | PI | 适配 | P4 |  |
| 6.36 | 引用换行和消息分组 | CHAT | 适配 | P5 |  |
| 6.37 | 末段引用选区 | CHAT | 适配 | P5 |  |
| 6.38 | 局域网复制兼容 | UI | 适配 | P5 |  |
| 6.39 | 流式 GET 与 HEAD 请求体 | NET | 必核 | P1 |  |
| 6.40 | 会话实例与数据拆分 | SESS | 必核 | P2 |  |
| 6.41 | 可替换 React 注入 | UI | 适配 | P5 |  |
| 6.42 | TypeScript 双版本构建 | ENV | 必核 | P1 |  |
| 6.43 | 中间版本目录迁移 | PI | 适配 | P4 |  |
| 6.44 | 远程配置缓存 | DESK | 排除 | P6 |  |
| 6.45 | 非授权网关禁传会话日志 | PRIV | 必核 | P1 |  |
| 6.46 | 会话批量上报字段 | PRIV | 必核 | P1 |  |
| 6.47 | 服务查找异常 | CDS | 必核 | P1 |  |
| 6.48 | 监听快照和统一报错 | CDS | 必核 | P1 |  |
| 6.49 | 热替换只读已求值模块 | CDS | 必核 | P1 |  |
| 6.50 | 插件升级技能 | PLUGIN | 适配 | P4 |  |
| 6.51 | 侧聊派生与通知 | LAB | 适配 | P6 |  |
| 6.52 | 本地辅助程序分发 | CUA | 暂缓 | P6 |  |
| 6.53 | 输入方式和窗口控制 | CUA | 适配 | P6 |  |
| 6.54 | 多桌面及可见性 | CUA | 适配 | P6 |  |
| 6.55 | 历史操作展示 | CUA | 保留 | P6 |  |
| 6.56 | 模型目录初始化 | MODEL | 必核 | P4 |  |
| 6.57 | 工具的执行环境声明 | EXEC | 适配 | P6 |  |
| 6.58 | 用户消息扩展动作 | CHAT | 适配 | P5 |  |
| 6.59 | 目录选择复用 | WORK | 适配 | P5 |  |
| 6.60 | 反馈由投影维护 | ACCOUNT | 排除 | P6 |  |
| 6.61 | 桌面三种更新渠道 | DESK | 排除 | P6 |  |
| 6.62 | 本地与 SSH 选择 | EXEC | 适配 | P6 |  |

## 7. [dsh-v0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1)

2026-12-11 发布，共 44 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 7.01 | 个人历史和聊天模式 | ACCOUNT | 排除 | P6 |  |
| 7.02 | 设备在线状态与管理 | NET | 保留 | P1 |  |
| 7.03 | 状态面板折叠与详情 | CHAT | 适配 | P5 |  |
| 7.04 | 评论定位与查询筛选 | REVIEW | 适配 | P5 |  |
| 7.05 | 终端交还 | WORK | 适配 | P5 |  |
| 7.06 | 首页、插件页及流式延迟 | UI | 适配 | P5 |  |
| 7.07 | 避免重复扫描子会话 | SUB | 必核 | P3 |  |
| 7.08 | 拖入会话引用 | CHAT | 适配 | P5 |  |
| 7.09 | 宽表格布局约束 | CHAT | 适配 | P5 |  |
| 7.10 | 手工添加目录外模型 | MODEL | 必核 | P4 |  |
| 7.11 | 流式权限菜单定位 | UI | 适配 | P5 |  |
| 7.12 | 变基后的差异基准 | REVIEW | 适配 | P5 |  |
| 7.13 | 飞书半开连接恢复 | CON | 暂缓 | P6 |  |
| 7.14 | 配置覆盖与保存 | PLUGIN | 必核 | P4 |  |
| 7.15 | 跳转栏可用宽度 | CHAT | 适配 | P5 |  |
| 7.16 | 损坏文档的错误处理 | DOC | 必核 | P5 |  |
| 7.17 | 重新上线后的输入可用性 | CHAT | 适配 | P5 |  |
| 7.18 | 不完整检索结果 | FS | 适配 | P3 |  |
| 7.19 | 工具集变化后的 Anthropic 路由 | PI | 适配 | P4 |  |
| 7.20 | 跨行内代码的引用定位 | CHAT | 适配 | P5 |  |
| 7.21 | 设置到插件管理的导航 | PLUGIN | 适配 | P4 |  |
| 7.22 | 热更新避免重复重启 | CDS | 必核 | P1 |  |
| 7.23 | 提问答案与队列草稿 | CHAT | 必核 | P5 |  |
| 7.24 | 图片上下文估算 | PI | 适配 | P4 |  |
| 7.25 | 安装前查看连接器 | CON | 暂缓 | P6 |  |
| 7.26 | Office 缩放与拖动 | DESK | 排除 | P6 |  |
| 7.27 | 嵌套工具取消传播 | PTC | 必核 | P3 |  |
| 7.28 | Agent 统一创建入口 | AG | 必核 | P3 |  |
| 7.29 | 状态归属和投影拆分 | PROJ | 必核 | P2 |  |
| 7.30 | 侧聊重命名与归档 | LAB | 适配 | P6 |  |
| 7.31 | 主线程诊断 | LAB | 适配 | P6 |  |
| 7.32 | 插槽检查 | LAB | 适配 | P6 |  |
| 7.33 | 应用级授权 | CUA | 适配 | P6 |  |
| 7.34 | 操作悬浮预览 | CUA | 适配 | P6 |  |
| 7.35 | 账户请求标识 | PRIV | 必核 | P1 |  |
| 7.36 | 系统环境字段 | PRIV | 必核 | P1 |  |
| 7.37 | 批量替代逐事件发送 | PRIV | 必核 | P1 |  |
| 7.38 | 外部服务器配置导入 | MCP | 暂缓 | P4 |  |
| 7.39 | 连接器工具版本 | CON | 暂缓 | P6 |  |
| 7.40 | CodeMirror 预览 | WORK | 适配 | P5 |  |
| 7.41 | 预设组合 | SDK | 必核 | P4 |  |
| 7.42 | 受限程序 API | PTC | 必核 | P3 |  |
| 7.43 | Linux 发行包 | DESK | 排除 | P6 |  |
| 7.44 | 最终目录与请求适配 | PI | 适配 | P4 |  |

## 8. [dsh-v0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1)

2026-12-12 发布，共 147 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 8.01 | 我的 PR 与协同评审 | REVIEW | 适配 | P5 | 3.03 |
| 8.02 | 外部授权、配置导入与按需工具 | CON | 暂缓 | P6 |  |
| 8.03 | 设备在线状态与管理 | NET | 保留 | P1 | 7.02 |
| 8.04 | 会话状态分区和停靠 | CHAT | 适配 | P5 | 3.05 |
| 8.05 | 未读与侧栏状态 | CHAT | 适配 | P5 | 3.06 |
| 8.06 | 个人历史和聊天模式 | ACCOUNT | 排除 | P6 | 7.01 |
| 8.07 | 云端听写 | VOICE | 适配 | P6 | 5.01 |
| 8.08 | 私有 Git 插件源 | PLUGIN | 适配 | P4 | 3.01 |
| 8.09 | 语音播报 | VOICE | 适配 | P6 | 5.02 |
| 8.10 | 中断后续跑 | LAB | 适配 | P6 | 6.01 |
| 8.11 | 任务树、阻塞与报告 | LAB | 适配 | P6 | 3.02 |
| 8.12 | 侧聊派生与通知 | LAB | 适配 | P6 | 6.51 |
| 8.13 | QQ、Telegram 和飞书接入 | CON | 暂缓 | P6 |  |
| 8.14 | 工作区批量归档 | WORK | 适配 | P5 | 6.02 |
| 8.15 | 文件与会话引用进入草稿 | CHAT | 适配 | P5 |  |
| 8.16 | 目录跳转与链接目录只读浏览 | WORK | 适配 | P5 |  |
| 8.17 | 空白输入召回历史 | CHAT | 适配 | P5 | 3.24 |
| 8.18 | 会话 ID 操作 | CHAT | 适配 | P5 | 5.15 |
| 8.19 | 历史指令与工具变化 | CTX | 适配 | P3 | 5.06 |
| 8.20 | 待办遗漏提示 | AUTO | 适配 | P5 | 5.14 |
| 8.21 | 输入框引用插件 | PLUGIN | 适配 | P4 | 5.17 |
| 8.22 | 跨语言模糊筛选 | UI | 适配 | P5 | 3.14 |
| 8.23 | 抓取失败原因 | WEB | 适配 | P4 | 3.17 |
| 8.24 | Office 技能归并和 PDF 读取 | DOC | 适配 | P5 | 3.21 |
| 8.25 | 压缩摘要预览 | CTX | 适配 | P3 | 3.22 |
| 8.26 | 拖动会话到侧栏 | CHAT | 适配 | P5 | 3.26 |
| 8.27 | 工作树权限、基准、关联和创建流程 | REVIEW | 适配 | P5 |  |
| 8.28 | 子会话输入、图片和停止 | SUB | 必核 | P3 | 5.07 |
| 8.29 | 父子状态、权限及失败投递 | SUB | 必核 | P3 |  |
| 8.30 | 调用步骤展示 | PTC | 必核 | P3 | 6.08 |
| 8.31 | 查看交付、工具和重试轨迹 | UI | 适配 | P5 | 5.11 |
| 8.32 | 图片并发、限流、超时和取消 | MODEL | 必核 | P4 |  |
| 8.33 | 启动、历史加载与长会话性能 | UI | 适配 | P5 |  |
| 8.34 | 模型排序及凭据编辑 | MODEL | 必核 | P4 | 5.19 |
| 8.35 | 插件管理状态及安装授权 | PLUGIN | 适配 | P4 |  |
| 8.36 | 终端交还 | WORK | 适配 | P5 | 7.05 |
| 8.37 | 自动化推荐和删除交互 | AUTO | 适配 | P5 | 3.15 |
| 8.38 | 应用菜单和快捷键 | DESK | 排除 | P6 | 3.23 |
| 8.39 | 布局与排序 | UI | 适配 | P5 | 3.20 |
| 8.40 | 步骤前失败保留消息 | AG | 必核 | P3 | 5.20 |
| 8.41 | 提问答案与队列草稿 | CHAT | 必核 | P5 | 7.23 |
| 8.42 | 切换会话保留附件 | CHAT | 必核 | P5 | 3.39 |
| 8.43 | 切换路由后超长上下文恢复 | MODEL | 必核 | P4 | 3.29 |
| 8.44 | 热更新避免重复重启 | CDS | 必核 | P1 | 7.22 |
| 8.45 | 重新上线后的输入可用性 | CHAT | 适配 | P5 | 7.17 |
| 8.46 | 工具集变化后的 Anthropic 路由 | PI | 适配 | P4 | 7.19 |
| 8.47 | 宽表格布局约束 | CHAT | 适配 | P5 | 7.09 |
| 8.48 | 弱网恢复 | NET | 必核 | P1 | 6.18 |
| 8.49 | 流式 GET 与 HEAD 请求体 | NET | 必核 | P1 | 6.39 |
| 8.50 | CLI 版本预检退出 | SDK | 必核 | P4 | 5.26 |
| 8.51 | 账户重登录后的模型偏好 | ACCOUNT | 排除 | P6 | 5.39 |
| 8.52 | 原生和 pi-ai 非法工具参数重试 | MODEL | 必核 | P4 |  |
| 8.53 | 大文件和海量匹配 | FS | 适配 | P3 | 3.43 |
| 8.54 | 金额与未闭合公式 | CHAT | 适配 | P5 | 6.17 |
| 8.55 | 非活跃窗口首次点击 | DESK | 排除 | P6 | 6.26 |
| 8.56 | macOS 输入光标 | CHAT | 适配 | P5 | 3.33 |
| 8.57 | 移动端中文输入 | WORK | 必核 | P5 | 6.21 |
| 8.58 | 导入会话轮次排序 | ACCOUNT | 排除 | P6 | 6.24 |
| 8.59 | 引用换行和消息分组 | CHAT | 适配 | P5 | 6.36 |
| 8.60 | 末段和行内代码的引用 | CHAT | 适配 | P5 |  |
| 8.61 | 文件存在性与目录切换 | WORK | 适配 | P5 |  |
| 8.62 | 局域网复制兼容 | UI | 适配 | P5 | 6.38 |
| 8.63 | 剪贴板拒绝后反馈 | UI | 适配 | P5 | 3.34 |
| 8.64 | Office 缩放与拖动 | DESK | 排除 | P6 | 7.26 |
| 8.65 | 工作步骤完成态 | CHAT | 适配 | P5 | 5.21 |
| 8.66 | 任务标记误报 | AUTO | 适配 | P5 | 3.38 |
| 8.67 | 标题菜单截断 | CHAT | 适配 | P5 | 5.34 |
| 8.68 | 新分支相对顺序 | CHAT | 适配 | P5 | 5.35 |
| 8.69 | 宽表格和图片间距 | CHAT | 适配 | P5 | 5.36 |
| 8.70 | 统计视图锚点与偏好 | CHAT | 适配 | P5 | 5.37 |
| 8.71 | 流式浮层定位 | CHAT | 适配 | P5 | 5.24 |
| 8.72 | 配置覆盖与保存 | PLUGIN | 必核 | P4 | 7.14 |
| 8.73 | Windows 安装与卸载 | DESK | 排除 | P6 | 3.35 |
| 8.74 | 网关转发错误归类 | PI | 适配 | P4 | 6.29 |
| 8.75 | 窄屏抽屉浮层 | UI | 适配 | P5 | 6.15 |
| 8.76 | 低权限请求与升级授权 | SAND | 必核 | P1 | 5.23 |
| 8.77 | Windows 外部应用启动 | DESK | 排除 | P6 | 3.36 |
| 8.78 | 账户子窗口关闭 | DESK | 排除 | P6 | 3.37 |
| 8.79 | 嵌套错误栈与无栈标识 | QA | 必核 | P7 | 6.16 |
| 8.80 | PWA 安装图标 | UI | 适配 | P5 | 3.46 |
| 8.81 | 嵌套工具取消传播 | PTC | 必核 | P3 | 7.27 |
| 8.82 | 手动路径输入与选区 | CHAT | 适配 | P5 | 3.48 |
| 8.83 | 单文件运行时恢复旧会话 | SDK | 必核 | P4 | 3.31 |
| 8.84 | 手工添加目录外模型 | MODEL | 必核 | P4 | 7.10 |
| 8.85 | 模型菜单点击范围 | UI | 适配 | P5 | 3.51 |
| 8.86 | 个性化视图后台创建 | ACCOUNT | 排除 | P6 | 3.42 |
| 8.87 | 桌面诊断历史 | DESK | 排除 | P6 | 3.47 |
| 8.88 | 不思考档位 | PI | 适配 | P4 | 6.35 |
| 8.89 | 跳转栏可用宽度 | CHAT | 适配 | P5 | 7.15 |
| 8.90 | 复制不带运行状态 | CHAT | 适配 | P5 | 6.34 |
| 8.91 | 发送与检索错误提示 | UI | 适配 | P5 | 5.29 |
| 8.92 | 选项标签不进入答案 | CHAT | 适配 | P5 | 6.25 |
| 8.93 | 错误名、编码及取消说明 | TOOL | 必核 | P3 |  |
| 8.94 | macOS 全屏侧栏 | DESK | 排除 | P6 | 5.16 |
| 8.95 | 时间读数标识 | CTX | 适配 | P3 | 5.28 |
| 8.96 | 不完整检索结果 | FS | 适配 | P3 | 7.18 |
| 8.97 | Zod 依赖去重 | ENV | 必核 | P1 | 5.32 |
| 8.98 | Node 下限与 React、TypeScript 配套 | ENV | 必核 | P1 |  |
| 8.99 | Loader、事件、访问错误及 HMR | CDS | 必核 | P1 |  |
| 8.100 | 按组合定位同名插件 | CDS | 必核 | P1 | 5.46 |
| 8.101 | Agent 统一创建入口 | AG | 必核 | P3 | 7.28 |
| 8.102 | 生命周期、状态与投影职责 | SESS | 必核 | P2 |  |
| 8.103 | 模型目录初始化 | MODEL | 必核 | P4 | 6.56 |
| 8.104 | 派生历史及 parentSource | SESS | 必核 | P2 | 3.70 |
| 8.105 | 恢复时指定权限 | SDK | 必核 | P4 | 3.72 |
| 8.106 | 预设组合 | SDK | 必核 | P4 | 7.41 |
| 8.107 | 动态包、样式与分片规范 | UI | 适配 | P5 |  |
| 8.108 | 脚本和样式隔离 | UI | 适配 | P5 | 5.43 |
| 8.109 | 客户端读取插件配置 | PLUGIN | 适配 | P4 | 3.55 |
| 8.110 | 检查工具合并 | PLUGIN | 适配 | P4 | 3.54 |
| 8.111 | 长任务进度反馈 | UI | 适配 | P5 | 5.50 |
| 8.112 | 按来源更新指令与 SDK 时区 | CTX | 适配 | P3 | 3.52 |
| 8.113 | 目录、图片及请求默认值 | PI | 适配 | P4 |  |
| 8.114 | 追加部署模型路由 | PI | 适配 | P4 | 5.47 |
| 8.115 | 鉴权抽象与 API 凭据 | MODEL | 必核 | P4 | 3.69 |
| 8.116 | 平台标识及推理档位 | PRIV | 必核 | P1 |  |
| 8.117 | Native 与 PTC 注册表 | TOOL | 必核 | P3 | 5.58 |
| 8.118 | 持久执行、能力限制与环境重建 | PTC | 必核 | P3 |  |
| 8.119 | 补丁编辑默认值 | FS | 适配 | P3 | 5.41 |
| 8.120 | 端到端写入二进制 | FS | 必核 | P3 | 5.51 |
| 8.121 | 只读列表和受限跨会话消息 | PROJ | 暂缓 | P2 | 3.71 |
| 8.122 | 可用并发槽与占用 | SUB | 必核 | P3 | 3.73 |
| 8.123 | 文档工具、PDF 引擎和 Linux 原生库 | DOC | 适配 | P5 | 5.52 |
| 8.124 | 跨平台输入、授权与可见性 | CUA | 适配 | P6 |  |
| 8.125 | 操作悬浮预览 | CUA | 适配 | P6 | 7.34 |
| 8.126 | MCP 入口与调用模式 | CUA | 保留 | P6 | 3.59 |
| 8.127 | 行级扩展与 GitLab 查询 | REVIEW | 适配 | P5 |  |
| 8.128 | 工作区变更命令超时 | REVIEW | 适配 | P5 | 5.53 |
| 8.129 | 原生文档演示 | DESK | 排除 | P6 | 5.03 |
| 8.130 | CodeMirror 预览 | WORK | 适配 | P5 | 7.40 |
| 8.131 | 推荐默认显示 | ACCOUNT | 排除 | P6 | 3.66 |
| 8.132 | 持久终端入口 | WORK | 适配 | P5 | 3.67 |
| 8.133 | SQL 统计和闲置归档 | DB | 保留 | P2 | 5.60 |
| 8.134 | 读者动作与断线续连 | SHARE | 保留 | P6 |  |
| 8.135 | 卡顿与插槽检查 | LAB | 适配 | P6 |  |
| 8.136 | 堆诊断与报告保护 | QA | 必核 | P7 | 5.61 |
| 8.137 | 状态包与面板接口 | CHAT | 适配 | P5 | 3.63 |
| 8.138 | 任务观测输入 | AUTO | 适配 | P5 | 5.55 |
| 8.139 | 用户消息扩展动作 | CHAT | 适配 | P5 | 6.58 |
| 8.140 | 目录选择复用 | WORK | 适配 | P5 | 6.59 |
| 8.141 | 分会话输入占位 | CHAT | 适配 | P5 | 3.74 |
| 8.142 | 插件升级技能 | PLUGIN | 适配 | P4 | 6.50 |
| 8.143 | 桌面三种更新渠道 | DESK | 排除 | P6 | 6.61 |
| 8.144 | 远程配置缓存 | DESK | 排除 | P6 | 6.44 |
| 8.145 | Linux 发行包 | DESK | 排除 | P6 | 7.43 |
| 8.146 | 非授权网关禁传会话日志 | PRIV | 必核 | P1 | 6.45 |
| 8.147 | 环境元数据与批量发送 | PRIV | 必核 | P1 |  |

## 9. [dsh-v0.3.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2)

2026-12-14 发布，共 5 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 9.01 | 内置插件开关 | CUA | 适配 | P6 |  |
| 9.02 | 分发辅助程序签名 | CUA | 必核 | P1 |  |
| 9.03 | 旧 agents 声明兼容加载 | AG | 必核 | P3 |  |
| 9.04 | 面板意外展开 | CHAT | 适配 | P5 |  |
| 9.05 | 专用 MCP 组合 | CUA | 暂缓 | P6 |  |

## 10. [dsh-v0.3.0-rc.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3)

2026-12-16 发布，共 6 条。

| 编号 | 变化摘要 | 主题 | 建议 | 阶段 | 同项参照 |
| --- | --- | --- | --- | --- | --- |
| 10.01 | 默认启用与引导 | CUA | 保留 | P6 |  |
| 10.02 | 预览指针轨迹 | CUA | 暂缓 | P6 |  |
| 10.03 | 聊天预设的工具集隔离 | TOOL | 必核 | P3 |  |
| 10.04 | 排除提示浮窗的截屏 | CUA | 必核 | P1 |  |
| 10.05 | Windows 失败或取消时释放输入 | CUA | 必核 | P1 |  |
| 10.06 | Windows 临时窗口与缩放 | CUA | 必核 | P1 |  |

## 目标树中的迁移指南

144 份中文指南按路径与对应英文版配对。链接固定到目标提交，覆盖 140 份新增和 4 份修订。部分较早的指引在后续版本再次调整，例如执行环境更名和 PTC 协议更新。实现以目标树的最终接口为准。

| 指南目录 | 上游指引 | 状态 | 主题 |
| --- | --- | --- | --- |
| v0.2.1-alpha.1 | [python-ptc-sandbox](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.1-alpha.1/python-ptc-sandbox/guide.zh.md) | 修订 | PTC |
| v0.2.1-rc.3 | [computer-use-helper-permissions](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.1-rc.3/computer-use-helper-permissions/guide.zh.md) | 修订 | CUA |
| v0.2.2-alpha.3 | [office-operation-tools](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-alpha.3/office-operation-tools/guide.zh.md) | 修订 | DOC |
| v0.2.2-rc.1 | [cua-native-platform](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.1/cua-native-platform/guide.zh.md) | 修订 | CUA |
| v0.2.2-rc.1 | [package-export-cleanup](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.1/package-export-cleanup/guide.zh.md) | 新增 | QA |
| v0.2.2-rc.1 | [ptc-bootstrap-protocol](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.1/ptc-bootstrap-protocol/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.1 | [ptc-inspect-output](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.1/ptc-inspect-output/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.1 | [ptc-scoped-repl-default](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.1/ptc-scoped-repl-default/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.1 | [web-fetch-transport-error-codes](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.1/web-fetch-transport-error-codes/guide.zh.md) | 新增 | WEB |
| v0.2.2-rc.2 | [client-module-metadata](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/client-module-metadata/guide.zh.md) | 新增 | UI |
| v0.2.2-rc.2 | [connection-page-peer](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.zh.md) | 新增 | NET |
| v0.2.2-rc.2 | [cordis-root-and-intercept-metadata](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/cordis-root-and-intercept-metadata/guide.zh.md) | 新增 | CDS |
| v0.2.2-rc.2 | [cua-agents-without-preset](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/cua-agents-without-preset/guide.zh.md) | 新增 | CUA |
| v0.2.2-rc.2 | [cua-macos-provider](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/cua-macos-provider/guide.zh.md) | 新增 | CUA |
| v0.2.2-rc.2 | [cua-partial-observations](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/cua-partial-observations/guide.zh.md) | 新增 | CUA |
| v0.2.2-rc.2 | [deepseek-files-timeout](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/deepseek-files-timeout/guide.zh.md) | 新增 | MODEL |
| v0.2.2-rc.2 | [experimental-tool-error-codes](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/experimental-tool-error-codes/guide.zh.md) | 新增 | TOOL |
| v0.2.2-rc.2 | [package-export-cleanup](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/package-export-cleanup/guide.zh.md) | 新增 | QA |
| v0.2.2-rc.2 | [python-ptc-removal](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/python-ptc-removal/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.2 | [session-status-package](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/session-status-package/guide.zh.md) | 新增 | CHAT |
| v0.2.2-rc.2 | [shared-search-filter](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/shared-search-filter/guide.zh.md) | 新增 | UI |
| v0.2.2-rc.2 | [shell-fs-tool-error-codes](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.2/shell-fs-tool-error-codes/guide.zh.md) | 新增 | TOOL |
| v0.2.2-rc.3 | [action-card-blocks](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/action-card-blocks/guide.zh.md) | 新增 | CHAT |
| v0.2.2-rc.3 | [client-hmr-plugin-events-stream](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/client-hmr-plugin-events-stream/guide.zh.md) | 新增 | NET |
| v0.2.2-rc.3 | [cordis-inspect-tool](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/cordis-inspect-tool/guide.zh.md) | 新增 | PLUGIN |
| v0.2.2-rc.3 | [cordis-loader-entry-validation](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/cordis-loader-entry-validation/guide.zh.md) | 新增 | CDS |
| v0.2.2-rc.3 | [create-worktree-tool-merged](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/create-worktree-tool-merged/guide.zh.md) | 新增 | REVIEW |
| v0.2.2-rc.3 | [deepseek-file-policy](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/deepseek-file-policy/guide.zh.md) | 新增 | MODEL |
| v0.2.2-rc.3 | [deepseek-refusal-code](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/deepseek-refusal-code/guide.zh.md) | 新增 | MODEL |
| v0.2.2-rc.3 | [deepseek-request-auth](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/deepseek-request-auth/guide.zh.md) | 新增 | MODEL |
| v0.2.2-rc.3 | [forge-command-rules](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/forge-command-rules/guide.zh.md) | 新增 | REVIEW |
| v0.2.2-rc.3 | [forge-provider-hosts](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/forge-provider-hosts/guide.zh.md) | 新增 | REVIEW |
| v0.2.2-rc.3 | [profile-context-overlay-paths](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/profile-context-overlay-paths/guide.zh.md) | 新增 | PLUGIN |
| v0.2.2-rc.3 | [ptc-mcp-image-values](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/ptc-mcp-image-values/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.3 | [ptc-output-limit](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/ptc-output-limit/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.3 | [ptc-tool-result-inspection](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/ptc-tool-result-inspection/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.3 | [session-fork-source](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/session-fork-source/guide.zh.md) | 新增 | SESS |
| v0.2.2-rc.3 | [session-panel-entries](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/session-panel-entries/guide.zh.md) | 新增 | CHAT |
| v0.2.2-rc.3 | [session-retain-conversation-facet](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/session-retain-conversation-facet/guide.zh.md) | 新增 | CHAT |
| v0.2.2-rc.3 | [settings-section-plugins-page](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/settings-section-plugins-page/guide.zh.md) | 新增 | PLUGIN |
| v0.2.2-rc.3 | [subagent-initial-task-source](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/subagent-initial-task-source/guide.zh.md) | 新增 | SUB |
| v0.2.2-rc.3 | [subagent-model-selection-live-setting](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/subagent-model-selection-live-setting/guide.zh.md) | 新增 | SUB |
| v0.2.2-rc.3 | [upstream-skills-base-row](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/upstream-skills-base-row/guide.zh.md) | 新增 | PLUGIN |
| v0.2.2-rc.3 | [working-directory-tool-removed](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.3/working-directory-tool-removed/guide.zh.md) | 新增 | SAND |
| v0.2.2-rc.4 | [forge-rate-limited-failure](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.4/forge-rate-limited-failure/guide.zh.md) | 新增 | REVIEW |
| v0.2.2-rc.4 | [web-search-deepseek-model-default](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.4/web-search-deepseek-model-default/guide.zh.md) | 新增 | WEB |
| v0.2.2-rc.4 | [workspace-write-boundary-follows-root](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.4/workspace-write-boundary-follows-root/guide.zh.md) | 新增 | SAND |
| v0.2.2-rc.5 | [archive-worktrees-without-sandbox-policy](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/archive-worktrees-without-sandbox-policy/guide.zh.md) | 新增 | REVIEW |
| v0.2.2-rc.5 | [compaction-summary-preview](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/compaction-summary-preview/guide.zh.md) | 新增 | CTX |
| v0.2.2-rc.5 | [cua-activity-helper](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/cua-activity-helper/guide.zh.md) | 新增 | CUA |
| v0.2.2-rc.5 | [cua-held-inputs](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/cua-held-inputs/guide.zh.md) | 新增 | CUA |
| v0.2.2-rc.5 | [cua-system-input](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/cua-system-input/guide.zh.md) | 新增 | CUA |
| v0.2.2-rc.5 | [independent-action-cards](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/independent-action-cards/guide.zh.md) | 新增 | CHAT |
| v0.2.2-rc.5 | [list-agents-capacity](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/list-agents-capacity/guide.zh.md) | 新增 | SUB |
| v0.2.2-rc.5 | [office-single-skill](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/office-single-skill/guide.zh.md) | 新增 | DOC |
| v0.2.2-rc.5 | [personalized-recommendations-bundle-retired](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/personalized-recommendations-bundle-retired/guide.zh.md) | 新增 | ACCOUNT |
| v0.2.2-rc.5 | [pi-image-resize-defaults](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/pi-image-resize-defaults/guide.zh.md) | 新增 | PI |
| v0.2.2-rc.5 | [ptc-default-scoped-repl](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/ptc-default-scoped-repl/guide.zh.md) | 新增 | PTC |
| v0.2.2-rc.5 | [sdk-prompt-time-zone](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/sdk-prompt-time-zone/guide.zh.md) | 新增 | SDK |
| v0.2.2-rc.5 | [session-query-inspect-session-removed](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/session-query-inspect-session-removed/guide.zh.md) | 新增 | PROJ |
| v0.2.2-rc.5 | [system-prompt-integrations](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.5/system-prompt-integrations/guide.zh.md) | 新增 | CTX |
| v0.2.3-alpha.1 | [node-24-22-3](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.1/node-24-22-3/guide.zh.md) | 新增 | ENV |
| v0.2.3-alpha.2 | [apply-patch-default-on](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/apply-patch-default-on/guide.zh.md) | 新增 | FS |
| v0.2.3-alpha.2 | [bundle-row-package-selection](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/bundle-row-package-selection/guide.zh.md) | 新增 | CDS |
| v0.2.3-alpha.2 | [client-packages-dynamic-plugins](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/client-packages-dynamic-plugins/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [conversation-focus-kinds](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/conversation-focus-kinds/guide.zh.md) | 新增 | CHAT |
| v0.2.3-alpha.2 | [cordis-inspect-providers-host-runner](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/cordis-inspect-providers-host-runner/guide.zh.md) | 新增 | PLUGIN |
| v0.2.3-alpha.2 | [cua-macos-show](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/cua-macos-show/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.2 | [cua-windows-partial-observations](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/cua-windows-partial-observations/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.2 | [desktop-channel-convergence](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/desktop-channel-convergence/guide.zh.md) | 新增 | DESK |
| v0.2.3-alpha.2 | [factory-content-roots](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/factory-content-roots/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [forge-local-changes-head](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/forge-local-changes-head/guide.zh.md) | 新增 | REVIEW |
| v0.2.3-alpha.2 | [forge-review-lists-host-scope](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/forge-review-lists-host-scope/guide.zh.md) | 新增 | REVIEW |
| v0.2.3-alpha.2 | [forge-viewer-list-rows](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/forge-viewer-list-rows/guide.zh.md) | 新增 | REVIEW |
| v0.2.3-alpha.2 | [general-settings-group-slots](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/general-settings-group-slots/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [headless-session-preset](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/headless-session-preset/guide.zh.md) | 新增 | AG |
| v0.2.3-alpha.2 | [hoc-slot-children-outlet](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/hoc-slot-children-outlet/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [invalid-tool-arguments-code](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/invalid-tool-arguments-code/guide.zh.md) | 新增 | MODEL |
| v0.2.3-alpha.2 | [list-item-roots](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/list-item-roots/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [office-tools-renamed-document](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/office-tools-renamed-document/guide.zh.md) | 新增 | DOC |
| v0.2.3-alpha.2 | [react-19-client-runtime](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/react-19-client-runtime/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [responsive-standard-props](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/responsive-standard-props/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [sdk-cordis-inspect](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/sdk-cordis-inspect/guide.zh.md) | 新增 | SDK |
| v0.2.3-alpha.2 | [session-panel-indicators](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/session-panel-indicators/guide.zh.md) | 新增 | CHAT |
| v0.2.3-alpha.2 | [slot-class-name-props](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/slot-class-name-props/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [sqlite-event-rows](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/sqlite-event-rows/guide.zh.md) | 新增 | DB |
| v0.2.3-alpha.2 | [theme-standard-prop](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/theme-standard-prop/guide.zh.md) | 新增 | UI |
| v0.2.3-alpha.2 | [time-context-reminder](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/time-context-reminder/guide.zh.md) | 新增 | CTX |
| v0.2.3-alpha.2 | [tool-registry-roots](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md) | 新增 | TOOL |
| v0.2.3-alpha.2 | [voice-input-cloud-default](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/voice-input-cloud-default/guide.zh.md) | 新增 | VOICE |
| v0.2.3-alpha.2 | [windows-cua-identities](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/windows-cua-identities/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.2 | [workspace-changes-timeout](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.2/workspace-changes-timeout/guide.zh.md) | 新增 | REVIEW |
| v0.2.3-alpha.3 | [chat-node-presentation-hook](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/chat-node-presentation-hook/guide.zh.md) | 新增 | CHAT |
| v0.2.3-alpha.3 | [cordis-emit-error-isolation](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/cordis-emit-error-isolation/guide.zh.md) | 新增 | CDS |
| v0.2.3-alpha.3 | [cordis-listener-removal-snapshot](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/cordis-listener-removal-snapshot/guide.zh.md) | 新增 | CDS |
| v0.2.3-alpha.3 | [cua-application-authorization](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/cua-application-authorization/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.3 | [cua-macos-other-spaces](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/cua-macos-other-spaces/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.3 | [cua-macos-window-obscured](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/cua-macos-window-obscured/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.3 | [cua-system-input-default](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/cua-system-input-default/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.3 | [desktop-files-remote](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/desktop-files-remote/guide.zh.md) | 新增 | DESK |
| v0.2.3-alpha.3 | [desktop-three-channels](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/desktop-three-channels/guide.zh.md) | 新增 | DESK |
| v0.2.3-alpha.3 | [directory-picker-composition](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/directory-picker-composition/guide.zh.md) | 新增 | WORK |
| v0.2.3-alpha.3 | [environment-protocol-1](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/environment-protocol-1/guide.zh.md) | 新增 | EXEC |
| v0.2.3-alpha.3 | [liveshare-plugin-offer-waits-for-bundles](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/liveshare-plugin-offer-waits-for-bundles/guide.zh.md) | 新增 | SHARE |
| v0.2.3-alpha.3 | [macos-cua-foreground-input](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/macos-cua-foreground-input/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.3 | [message-feedback-live-sessions](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/message-feedback-live-sessions/guide.zh.md) | 新增 | ACCOUNT |
| v0.2.3-alpha.3 | [models-remote](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/models-remote/guide.zh.md) | 新增 | MODEL |
| v0.2.3-alpha.3 | [pi-ai-model-catalog](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/pi-ai-model-catalog/guide.zh.md) | 新增 | PI |
| v0.2.3-alpha.3 | [pi-ai-request-defaults](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/pi-ai-request-defaults/guide.zh.md) | 新增 | PI |
| v0.2.3-alpha.3 | [ptc-state-loss](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/ptc-state-loss/guide.zh.md) | 新增 | PTC |
| v0.2.3-alpha.3 | [session-construction-data](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/session-construction-data/guide.zh.md) | 新增 | SESS |
| v0.2.3-alpha.3 | [session-data-package](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/session-data-package/guide.zh.md) | 新增 | SESS |
| v0.2.3-alpha.3 | [session-empty-seed](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/session-empty-seed/guide.zh.md) | 新增 | SESS |
| v0.2.3-alpha.3 | [session-panel-indicator-removed](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/session-panel-indicator-removed/guide.zh.md) | 新增 | CHAT |
| v0.2.3-alpha.3 | [session-store-package](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/session-store-package/guide.zh.md) | 新增 | SESS |
| v0.2.3-alpha.3 | [tool-call-parent](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.3/tool-call-parent/guide.zh.md) | 新增 | TOOL |
| v0.2.3-alpha.4 | [agent-creation-registry](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/agent-creation-registry/guide.zh.md) | 新增 | AG |
| v0.2.3-alpha.4 | [app-cast-frame-rate](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/app-cast-frame-rate/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.4 | [cua-macos-window-watches](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/cua-macos-window-watches/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.4 | [cua-windows-user-active](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/cua-windows-user-active/guide.zh.md) | 新增 | CUA |
| v0.2.3-alpha.4 | [declarative-agent-config](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/declarative-agent-config/guide.zh.md) | 新增 | AG |
| v0.2.3-alpha.4 | [deepseek-chat-import-bundle-retired](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/deepseek-chat-import-bundle-retired/guide.zh.md) | 新增 | ACCOUNT |
| v0.2.3-alpha.4 | [exec-host-rename](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.zh.md) | 新增 | EXEC |
| v0.2.3-alpha.4 | [exec-host-ssh-bootstrap-settings](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-ssh-bootstrap-settings/guide.zh.md) | 新增 | EXEC |
| v0.2.3-alpha.4 | [exec-host-ssh-node-runtime](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-ssh-node-runtime/guide.zh.md) | 新增 | EXEC |
| v0.2.3-alpha.4 | [forge-tool-missing-failure](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/forge-tool-missing-failure/guide.zh.md) | 新增 | REVIEW |
| v0.2.3-alpha.4 | [forge-viewer-list-queries](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/forge-viewer-list-queries/guide.zh.md) | 新增 | REVIEW |
| v0.2.3-alpha.4 | [pi-ai-1-9-model-catalog](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/pi-ai-1-9-model-catalog/guide.zh.md) | 新增 | PI |
| v0.2.3-alpha.4 | [projection-cache-cached-snapshot-options](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/projection-cache-cached-snapshot-options/guide.zh.md) | 新增 | PROJ |
| v0.2.3-alpha.4 | [ptc-bootstrap-protocol](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/ptc-bootstrap-protocol/guide.zh.md) | 新增 | PTC |
| v0.2.3-alpha.4 | [session-data-service-binding](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/session-data-service-binding/guide.zh.md) | 新增 | SESS |
| v0.2.3-alpha.4 | [session-panel-activities-api](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/session-panel-activities-api/guide.zh.md) | 新增 | CHAT |
| v0.2.3-alpha.4 | [session-projection-publication](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/session-projection-publication/guide.zh.md) | 新增 | PROJ |
| v0.2.3-alpha.4 | [session-projection-stopped-units](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/session-projection-stopped-units/guide.zh.md) | 新增 | PROJ |
| v0.2.3-alpha.4 | [session-state-map](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/session-state-map/guide.zh.md) | 新增 | PROJ |
| v0.2.3-alpha.4 | [subagent-continuable-provider](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/subagent-continuable-provider/guide.zh.md) | 新增 | SUB |
| v0.2.3-alpha.4 | [unrecorded-session-preset](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/unrecorded-session-preset/guide.zh.md) | 新增 | AG |
| v0.2.3-alpha.4 | [working-directory-context-plugin](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/working-directory-context-plugin/guide.zh.md) | 新增 | CTX |
| v0.3.0-alpha.1 | [client-ui-rewind-removed](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-alpha.1/client-ui-rewind-removed/guide.zh.md) | 新增 | UI |
| v0.3.0-rc.1 | [cua-bundle-retired](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.1/cua-bundle-retired/guide.zh.md) | 新增 | CUA |
| v0.3.0-rc.2 | [chat-tools](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.2/chat-tools/guide.zh.md) | 新增 | TOOL |
| v0.3.0-rc.2 | [computer-use-skill](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.2/computer-use-skill/guide.zh.md) | 新增 | CUA |
| v0.3.0-rc.2 | [cua-default-enabled](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.2/cua-default-enabled/guide.zh.md) | 新增 | CUA |
| v0.3.0-rc.2 | [cua-native-cleanup](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.2/cua-native-cleanup/guide.zh.md) | 新增 | CUA |
