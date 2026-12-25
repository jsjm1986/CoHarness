# CoHarness 对齐 DSH 0.3.0-rc.3 的 P6 实施记录

2026-12-17 在隔离工作树按 [P6 范围](UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)复核上游 `181d6850adc0aee018af2e4d66def7f42f23e3be`。本轮涉及 8 个主题、94 个发布编号和 35 份迁移指南。90 项归 P6，另 4 项电脑操作的基础修复沿用 P1 验收。用户最终仅选择独立 B 机验证，个人通用跨主机与远端运行时供应保存在交付树以外。所有新增能力默认关闭。P7、生产验收和版本切换待办，活动标签仍为 `dsh-v0.2.2-rc.3`。

| 主题 | 发布条目 | 指南 | 结论 |
| --- | ---: | ---: | --- |
| EXEC | 3 | 4 | 仅交付管理员独立登记、单独授权的 B 机验证。保留现有 SSH 和受管选路。个人通用跨主机与远端 Node 供应单独留稿。 |
| CON | 12 | 0 | 暂缓新增连接器和 IM，保留既有 MCP 与 Webhook。默认组合不加载新工具、不绑定账号、不发起额外传输。 |
| CUA | 20 | 23 | 保留现有驱动。单窗口操作和 Web 临时预览分别默认关闭，预览只供当前操作者查看。暂缓辅助程序分发、专用 MCP 组合与指针轨迹。 |
| LAB | 12 | 0 | 可选启用任务树、时间线、侧聊、诊断和恢复。自动续跑仅覆盖首轮纯文本且能证明模型请求尚未发出的输入。 |
| VOICE | 4 | 1 | 保留本地 SenseVoice。云听写和朗读分别默认关闭，单独开通，按次授权，可随时停止。 |
| ACCOUNT | 11 | 3 | 沿用团队身份与历史范围，排除官方账号登录、个人历史灌入、个性化和反馈默认挂载。 |
| SHARE | 6 | 1 | 保留本地成员权限和协作实现，只比较共享重连、图片和只读视图。 |
| DESK | 26 | 3 | 本轮不移植 Electron 发行渠道、远程默认配置、安装器与共享纹理，浏览器通用问题另核。 |

## EXEC 专用验证机

1. 管理员在[验证机页面](../../gateway/admin-ui/src/pages/VerificationPage.tsx)单独登记 B 机。迁移 [161](../../gateway/deploy/postgres/migrations/161_verification_hosts.sql) 新建空的机器和授权表，不从普通 SSH 清单复制。地址去除登录前缀和末尾点、忽略大小写后，登记双方均拒绝与普通 SSH 或计算节点同名。不同别名可能指向同一实体，管理员还需移除旧入口，对 B 机设置独立的系统身份。
2. 在 B 机备好独立非特权账户、已提交的 Git 基线、Node 和固定摘要的新版辅助程序。把页面显示的 UUID 写入由 root 管理的 `/etc/coharness/verification-id`。目录与文件不能是符号链接，其他用户不能改写。新版辅助程序在该机拒绝普通 SSH 运行时请求。旧辅助程序缺少身份回显，无法充当验证机。管理员维护项目与账号授权对、仓库目录及命名的固定参数数组，独立启用机器。部署设置见[网关说明](../../gateway/README.zh.md#专用验证机)。
3. `HGW_VERIFICATION_HOSTS=on` 只为普通团队项目挂载 [verify_on_host](../../packages/experimental/tool-verify-host/README.zh.md)。网关依次校验项目归属、当前节点、运行实例、单一已验证执行者、写权限、计算权限和独立授权。管理端更改采用版本检查，编辑后机器停用。验证机变更由 PostgreSQL 在提交后通知所属节点，现有执行流单独协商撤权。变更使该节点上待决的验证授权失效，普通 SSH 与终端继续运行。授权流中断会撤销两类授权。恢复节点治理数据时排除本地验证机身份和授权。
4. A 机仍由原有会话和文件服务决定。用户首次按会话、账号、机器、版本和目录确认，再逐次核对目标、基线提交、临时目录、确切参数、时限、文件路径、增删、字节和 SHA-256。只向操作者发送审批请求，自动策略无法代答。连接、传输和启动命令前复核授权。模型只能选择验证机编号、任务名、当前会话的改动路径和受限超时。没有任意主机、自由命令、后台、提权、主机切换或运行时供应入口。
5. 仅传输当前会话在项目根目录中留下文件写入或审阅证据的选定 UTF-8 文件和删除项。按会话、创建时间、事件序号、时间及审阅 ID 绑定可选 `.verification` 摘要，原审阅 JSON 和 ID 保持不变。审批后重读，证据过期、字节变化、越界、符号链接、敏感路径、二进制、超限或旧数据缺证据均拒绝传输。B 机只从已确认的 Git 提交还原私有副本，不带入脏工作树，不执行 Git 钩子或网络拉取。前台任务只返回有界输出，完成、取消、连接中断和租约失效均走回收流程。
6. B 机需要 Linux 完整 bubblewrap 或 Landlock。部分沙箱会在文件传输前被拒绝。沙箱约束写入，管理员还要隔离网络、生产凭据和敏感读取。硬断电或无法确认进程已停时需人工检查残留。原 SSH 支持平台、注册、Session 头、工作目录和路由保持原值。

## CUA 窗口授权和预览

[单窗口提供方](../../packages/experimental/cua-window/README.zh.md)与现有电脑操作驱动共享排他授权。设置 `HGW_DESKTOP_ID` 和 `HGW_CUA_WINDOW` 后，管理员用绝对路径与摘要固定辅助程序，用应用别名、选择器和授权身份限定应用。每次建立通道重验身份，只处理屏幕当前空间内可见、唯一匹配的窗口，允许列出、观察、点击、按键、滚动和输入。清理阶段释放输入，撤权时终止操作。保留现有 MCP 入口和历史记录显示。暂缓自动安装、应用启动、跨桌面控制、前台回退、额外 MCP 组合、悬浮指针和默认开启。

`preview` 为单独开关，默认关闭。启用后由 Web 操作者主动打开，已确认的当前主体、会话、作用域、授权租约和窗口选择共同决定能否读取一帧。普通状态查询不截屏。隐藏、离开、授权变更或超时即停止，丢弃迟到结果。画面不入聊天、模型上下文或会话存储。未引入 Electron 共享纹理。

## VOICE 听写与朗读

- [听写](../../docs/subsystems/voice-input.zh.md)保留本地 SenseVoice、下载源、旧选择和草稿。启用可选语音层后，另设 `COHARNESS_CLOUD_DICTATION=1`，用户选择云提供方并逐条确认目的地。仅提交当前单声道录音，结果进入未发送草稿。提供方失效要求重新选择。
- [朗读](../../docs/subsystems/read-aloud.zh.md)使用独立插件和 `COHARNESS_CLOUD_READ_ALOUD=1`。试听只提交固定例句。朗读从存储重新取得已完成回复的文字，排除围栏代码和非文字块。试听和朗读分别批准，临时许可绑定主体、会话、消息、目的地及操作，禁止重复分段。停止、切换或失权后阻止后续请求。音频和授权令牌不写会话，已经外发的内容无法撤回。

## LAB 可选功能

在可选层中启用时间线时，模型报告默认关闭。手工直接注册插件应显式设置 `reportsEnabled: false` 以避免额外请求。恢复和诊断限定可信独立主机。恢复策略默认询问。即使启用自动模式，首轮在请求前正常释放、持久证据一致且被单次消费才允许继续。崩溃、未知历史、SSH、协作项目、工具执行、分支和请求已发出的情况均不会自动重跑。

| 编号 | 行为及证据 |
| --- | --- |
| 3.02 | `packages/experimental/timeline` 引入任务树、委派、阻塞、回执、报告、检查点和恢复。`tests/{tasks,delegation,receipts,reports,checkpoint,transfer}.spec.ts` 覆盖状态约束、错误、导入和模型模拟。 |
| 5.13 | 同包右侧时间线、输入栏摘要、暂停请求与实际生效分离。`tests/{summary,feedback,controls}.spec.ts`、`tests/{progress,card,dock,panel}.client.spec.tsx`。 |
| 5.63 | `packages/experimental/client-ui-sidechat` 以 `session.fork` 的显式 `forkPurpose: 'sidechat'` 从已完成轮次创建，侧栏和主会话分别持有草稿。`packages/{api/remotes,client/runtime,host/apiproxy}` 在派生发布前初始化，拒绝无处理器、无权限和未知 purpose。原生 fork 不依赖实验插件。`api-proxy-fork.spec.ts`、`branch.host.spec.ts` 和 `apps/web/tests/lab-sidechat.e2e.ts`。 |
| 6.01 | `packages/experimental/session-auto-resume` 的 `domain.ts`、`index.ts` 实现恢复卡片、持久标记、限流、稳定期和逐项人工确认。默认 ask。自动路径要求首轮纯文本、精确输入 ID、Host 正常释放且请求尚未交给模型，并在排队前持久消费许可。`tests/{service,composition}.host.spec.ts` 和恢复卡片用例。 |
| 6.51 | 侧聊以本会话专有可忽略标记记录，不继承待办、活动计划或目标。只读偏好由系统提示加入和撤回，工具调用仍受 Host 权限保护。活动面板提供运行、需处理、失败和完成状态，显式引用只向所属主会话草稿添加可见文本。`src/{fork,policy,projection}.ts`，`tests/sidechat.client.spec.ts`。 |
| 7.30 | 侧聊支持重命名、复制 ID、空闲归档确认与撤销，活动和待交互时禁用归档。`snapshots/web/lab-sidechat.expected.md` 记录三种对话框状态。 |
| 7.31 | `packages/experimental/inspector` 可选 `profileStalls`，独立 Worker 心跳与滚动 V8 采样，按条数和单条字节数限制内存。仅经已认证的可信本机通道查询，禁用时不提供下载。`tests/{stall-tracker,stall-profiler,plugin-routes,worker-lifecycle}.host.spec.ts` 测试真阻塞采样、未认证和非本机拒绝、协作开启后拒绝、关闭回收。 |
| 7.32 | `packages/experimental/client-ui-slot-inspector` 在已启用开发者工具的本机 Web 主机上可选显示 Slots 页。展示注册、渲染位置、高亮和属性。读取有界且不调用 getter，敏感键隐去。`tests/{mount,inspect-value,react-occurrence,slot-dom,sources}.client.spec.*`。 |
| 8.10 | 同 6.01。未知事件、请求已发、工具参与、证据丢失、未经正常关闭和复核不一致均不自动继续。含协作或执行授权的部署不记录恢复、不给出恢复列表，`packages/host/apiproxy/tests/remote-policy-coverage.spec.ts` 覆盖 watch/decide 两项策略。 |
| 8.11 | 同 3.02。`timeline/src/storage.ts` 继承会话写权限，异步等待后复查。客户端按所属 runtime 路由。受管项目不能借导入检查点自动发送提示。`tests/storage.spec.ts`、`tests/actions.client.spec.ts` 和跨进程 `tests/persistence-process.e2e.ts`。 |
| 8.12 | 同 6.51。活动与草稿按所选主会话和所属项目复核，异步创建完成后不得抢占新选择。 |
| 8.135 | 同 7.31、7.32。开发者工具按需装载，诊断数据留在本地，CPU 文件和浏览器属性可能含私有数据，不应公开分享。 |

## CON、ACCOUNT、SHARE 和 DESK

保留原 MCP、Webhook、网关团队身份和显式配置的模型提供方。此次未引入新 IM、外部连接器、个人历史灌入、官方登录流程、推荐或反馈默认上报。出厂真实 Web 组合核对工具全集、受限模式和启动请求。原有协作按本地项目权限处理，覆盖重连、只读、权限撤回和旧会话。安装器、Electron 发行渠道和远程默认值维持现状。未操作手机、未改 Android 客户端发行路径。

## 本地验证和限制

- Node 24.22.3 与 22.19.0 各通过兼容性回归 113 文件 2,570 项，覆盖会话迁移、协作、MCP、Webhook、桌面与权限。分组回归还包括 SSH、审批及审阅 42 文件 436 项，实验功能 49 文件 1,007 项及独立跨进程测试，语音与授权模块和 Web 假服务。组间有交集。最终对两个 Node 版本分别复验 B 机、网关执行授权、电脑操作与窗口试点，均为 18 文件 414 项通过。
- 与真实 PostgreSQL 17 配合检查空表迁移、普通与验证机器双向互斥、授权和停用、治理恢复及 HTTP 访问。含专用撤权的六文件复验通过 123 项。其余网关复验 319 项通过，1 项仅在 Linux 执行的 systemd 测试在 macOS 跳过。网关构建及完整类型检查通过，最后复验 SSH 管理和验证机 9 项通过。Admin 的 146 项测试、类型检查和构建通过。用模拟数据在 1280 和 390 像素宽度的 Chromium 查看管理页和编辑界面。
- 在隔离 Linux arm64 容器里用真实 Git、辅助程序、RPC 和完整 Landlock 验证选定文件、删除项、排除未选文件、固定命令成功、源目录不变、取消时结束进程及断流清理。传输使用本地进程管道，未登录实际 B 机。macOS 辅助程序源代码通过 Swift 调试构建，未启动。原生驱动通过模拟通道验证权限、身份、截图隔离和输入释放。云端测试使用合成音频及隔离服务。
- 装包 Web 的 10 文件 38 项覆盖出厂组合、协作、只读、设置、启动请求、专用验证拒绝、云语音和侧聊。复核侧聊输入栏实际宽度与引用行为，修复共享侧栏布局。插件配置补录默认关闭的插槽检查项后通过 12 项。最终制品对语音、验证机、侧聊、插件配置、子会话、引用与默认组合复验 8 文件 34 项通过。9 项无密钥电脑操作与 MCP 快照通过，原 MCP 样本只补充系统提示分段和重置元数据，提示文本与工具清单未变。
- 冻结锁文件离线安装和根构建 8 个步骤通过。类型感知 lint 通过。升级记录 26 份、翻译配对 2,558 组、发布归属和同步主权检查通过。hygiene 首次汇总通过 18 项、失败 3 项。doc-sync 首次汇总通过 27 项、失败 14 项。修复后按失败子项分别复核，包括依赖、许可证、类型转换、生成目录、文档类型检查和文档测试。未重新整组运行两套门禁。

## Web 性能

在同一台 macOS arm64 上以[实际装包的 Web 组合](../../apps/web/tests/workspace-latency.perf.ts)打开固定 88 轮对话。两组各 5 次冷浏览器启动，独立上下文，无复用的浏览器缓存。下表单位为毫秒，中位数后列最小和最大值。挂载取页面 `dsh:boot:mounted`，列表从打开页面到定位器报告可见，绘制等待末轮内容和两次绘制回调，断线模拟关闭事件通道并确认重新订阅和草稿恢复。

| 操作 | P5 | P6 | 中位数差值 |
| --- | ---: | ---: | ---: |
| Web 挂载 | 231.4（223.3–289.9） | 238.3（230.5–313.8） | +6.9 |
| 从导航到会话列表条目可见 | 580.3（556.1–786.2） | 635.4（524.5–983.6） | +55.1 |
| 点击到最后一轮绘制 | 116.4（108.9–123.4） | 126.7（98.9–128.5） | +10.3 |
| 滚动 30 帧 | 500.0（499.9–500.0） | 500.0（499.9–500.1） | +0.0 |
| 断线到重新订阅并恢复草稿 | 410.7（394.5–566.3） | 502.3（453.2–574.4） | +91.7 |

每次滚动 540 像素。P5 和 P6 超过 25 毫秒的帧分别为 0 和 0。最终构建在其它检查停止后单独复验。会话列表中位数增加 55.1 毫秒，另用每帧检查目标行尺寸和可见样式的探针复测。5 次独立复测中，页面首次可见中位数为 524.7 毫秒，定位器报告为 615.0 毫秒。一次页面在 593.9 毫秒显示，定位器在 1,020.8 毫秒返回。静态检查并行时另 5 次测量的差距为 410–430 毫秒，符合在 Playwright 定位重试间隔增至 500 毫秒时出现的采样延迟。P5 无逐帧探针数据，不能据此断言实际页面的差异全部来自定位器。

重连中位数增加 91.7 毫秒。现有[客户端退避](../../packages/client/connection/src/client/connection.ts)首次断线随机等待 250–500 毫秒，P6 没有更改此策略。独立复测 5 次，断线至发起新连接为 299–481 毫秒，从发起到重新订阅、完成绘制且草稿可读又用 53–101 毫秒。小样本不能排除实际回退，P7 须在相同负载下对两个构建同时采集页面可见、发起连接与恢复时间。

## 回退与放行条件

停用验证机并确认在途任务结束或清理，再关闭部署开关并重启相应运行时。独立停用云听写、朗读、窗口和实验层，保留普通 SSH、网关成员权限、MCP、Webhook 与本地语音。保留验证机登记和授权表和审阅旁文件，不回写已提交的会话代际。新增消息来源按[同版记录](../../docs/persistence-changes/2026-12-17-coharness-optional-message-sources.zh.md)处理，旧会话无须补录主机选择。回退旧构建前需在副本确认能识别已有事件，并按发布流程恢复相匹配的数据库与制品。

真实 B 机 SSH、原生 macOS 和 Windows 交互、云端接口、真实手机、全量覆盖率及快照、跨平台 CI、备份恢复和部署仍待验收。本阶段没有发布、修改线上数据或切换同步标签。

## 条目与迁移依据

原始发布次序及上游链接见[增量台账](../alignment/UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md)。下表按主题列示，重复条目共用上述验收。

| 主题 | 编号 | 变化 | 处理 |
| --- | --- | --- | --- |
| EXEC | 5.57 | 单次选择执行环境 | P6 适配 |
| EXEC | 6.57 | 工具的执行环境声明 | P6 适配 |
| EXEC | 6.62 | 本地与 SSH 选择 | P6 适配 |
| CON | 3.08 | 连接器登录与自动续期 | P6 暂缓 |
| CON | 3.09 | 七类外部服务接入 | P6 暂缓 |
| CON | 5.04 | IM 消息与任务双向交互 | P6 暂缓 |
| CON | 5.05 | 连接器目录和试连 | P6 暂缓 |
| CON | 6.05 | QQ 附件与转发 | P6 暂缓 |
| CON | 6.06 | Telegram 双身份 | P6 暂缓 |
| CON | 6.07 | 机器人绑定与管理 | P6 暂缓 |
| CON | 7.13 | 飞书半开连接恢复 | P6 暂缓 |
| CON | 7.25 | 安装前查看连接器 | P6 暂缓 |
| CON | 7.39 | 连接器工具版本 | P6 暂缓 |
| CON | 8.02 | 外部授权、配置导入与按需工具 | P6 暂缓 |
| CON | 8.13 | QQ、Telegram 和飞书接入 | P6 暂缓 |
| CUA | 3.58 | 跨平台输入授权 | P6 适配 |
| CUA | 3.59 | MCP 入口与调用模式 | P6 保留 |
| CUA | 5.45 | 应用身份、启动与观察 | P6 适配 |
| CUA | 6.52 | 本地辅助程序分发 | P6 暂缓 |
| CUA | 6.53 | 输入方式和窗口控制 | P6 适配 |
| CUA | 6.54 | 多桌面及可见性 | P6 适配 |
| CUA | 6.55 | 历史操作展示 | P6 保留 |
| CUA | 7.33 | 应用级授权 | P6 适配 |
| CUA | 7.34 | 操作悬浮预览 | P6 适配 |
| CUA | 8.124 | 跨平台输入、授权与可见性 | P6 适配 |
| CUA | 8.125 | 操作悬浮预览 | P6 适配 |
| CUA | 8.126 | MCP 入口与调用模式 | P6 保留 |
| CUA | 9.01 | 内置插件开关 | P6 适配 |
| CUA | 9.02 | 分发辅助程序签名 | P1 必核 |
| CUA | 9.05 | 专用 MCP 组合 | P6 暂缓 |
| CUA | 10.01 | 默认启用与引导 | P6 保留 |
| CUA | 10.02 | 预览指针轨迹 | P6 暂缓 |
| CUA | 10.04 | 排除提示浮窗的截屏 | P1 必核 |
| CUA | 10.05 | Windows 失败或取消时释放输入 | P1 必核 |
| CUA | 10.06 | Windows 临时窗口与缩放 | P1 必核 |
| LAB | 3.02 | 任务树、阻塞与报告 | P6 适配 |
| LAB | 5.13 | 时间线摘要和暂停反馈 | P6 适配 |
| LAB | 5.63 | 侧聊分支 | P6 适配 |
| LAB | 6.01 | 中断后续跑 | P6 适配 |
| LAB | 6.51 | 侧聊派生与通知 | P6 适配 |
| LAB | 7.30 | 侧聊重命名与归档 | P6 适配 |
| LAB | 7.31 | 主线程诊断 | P6 适配 |
| LAB | 7.32 | 插槽检查 | P6 适配 |
| LAB | 8.10 | 中断后续跑 | P6 适配 |
| LAB | 8.11 | 任务树、阻塞与报告 | P6 适配 |
| LAB | 8.12 | 侧聊派生与通知 | P6 适配 |
| LAB | 8.135 | 卡顿与插槽检查 | P6 适配 |
| VOICE | 5.01 | 云端听写 | P6 适配 |
| VOICE | 5.02 | 语音播报 | P6 适配 |
| VOICE | 8.07 | 云端听写 | P6 适配 |
| VOICE | 8.09 | 语音播报 | P6 适配 |
| ACCOUNT | 3.42 | 个性化视图后台创建 | P6 排除 |
| ACCOUNT | 3.66 | 推荐默认显示 | P6 排除 |
| ACCOUNT | 5.39 | 账户重登录后的模型偏好 | P6 排除 |
| ACCOUNT | 6.24 | 导入会话轮次排序 | P6 排除 |
| ACCOUNT | 6.60 | 反馈由投影维护 | P6 排除 |
| ACCOUNT | 7.01 | 个人历史和聊天模式 | P6 排除 |
| ACCOUNT | 8.06 | 个人历史和聊天模式 | P6 排除 |
| ACCOUNT | 8.51 | 账户重登录后的模型偏好 | P6 排除 |
| ACCOUNT | 8.58 | 导入会话轮次排序 | P6 排除 |
| ACCOUNT | 8.86 | 个性化视图后台创建 | P6 排除 |
| ACCOUNT | 8.131 | 推荐默认显示 | P6 排除 |
| SHARE | 1.02 | 桌面分享创建 | P6 保留 |
| SHARE | 3.28 | 读者动作范围 | P6 保留 |
| SHARE | 5.40 | 桌面分享登录与断线续连 | P6 保留 |
| SHARE | 6.19 | 共享页载入 | P6 保留 |
| SHARE | 6.33 | 观看者图片 | P6 保留 |
| SHARE | 8.134 | 读者动作与断线续连 | P6 保留 |
| DESK | 3.23 | 应用菜单和快捷键 | P6 排除 |
| DESK | 3.35 | Windows 安装与卸载 | P6 排除 |
| DESK | 3.36 | Windows 外部应用启动 | P6 排除 |
| DESK | 3.37 | 账户子窗口关闭 | P6 排除 |
| DESK | 3.47 | 桌面诊断历史 | P6 排除 |
| DESK | 5.03 | 原生文档演示 | P6 排除 |
| DESK | 5.16 | macOS 全屏侧栏 | P6 排除 |
| DESK | 5.62 | 更新渠道 | P6 排除 |
| DESK | 6.09 | Office 纹理同步 | P6 排除 |
| DESK | 6.26 | 非活跃窗口首次点击 | P6 排除 |
| DESK | 6.44 | 远程配置缓存 | P6 排除 |
| DESK | 6.61 | 桌面三种更新渠道 | P6 排除 |
| DESK | 7.26 | Office 缩放与拖动 | P6 排除 |
| DESK | 7.43 | Linux 发行包 | P6 排除 |
| DESK | 8.38 | 应用菜单和快捷键 | P6 排除 |
| DESK | 8.55 | 非活跃窗口首次点击 | P6 排除 |
| DESK | 8.64 | Office 缩放与拖动 | P6 排除 |
| DESK | 8.73 | Windows 安装与卸载 | P6 排除 |
| DESK | 8.77 | Windows 外部应用启动 | P6 排除 |
| DESK | 8.78 | 账户子窗口关闭 | P6 排除 |
| DESK | 8.87 | 桌面诊断历史 | P6 排除 |
| DESK | 8.94 | macOS 全屏侧栏 | P6 排除 |
| DESK | 8.129 | 原生文档演示 | P6 排除 |
| DESK | 8.143 | 桌面三种更新渠道 | P6 排除 |
| DESK | 8.144 | 远程配置缓存 | P6 排除 |
| DESK | 8.145 | Linux 发行包 | P6 排除 |

指南目录取自目标提交的 `docs/upgrade-guide/<版本>/<目录>/guide.zh.md`。适配主题只启用前文列出的子集。

| 主题 | 迁移指南 |
| --- | --- |
| EXEC | `v0.2.3-alpha.3/environment-protocol-1`、`v0.2.3-alpha.4/exec-host-rename`、`v0.2.3-alpha.4/exec-host-ssh-bootstrap-settings`、`v0.2.3-alpha.4/exec-host-ssh-node-runtime` |
| CUA | `v0.2.1-rc.3/computer-use-helper-permissions`、`v0.2.2-rc.1/cua-native-platform`、`v0.2.2-rc.2/cua-agents-without-preset`、`v0.2.2-rc.2/cua-macos-provider`、`v0.2.2-rc.2/cua-partial-observations`、`v0.2.2-rc.5/cua-activity-helper`、`v0.2.2-rc.5/cua-held-inputs`、`v0.2.2-rc.5/cua-system-input`、`v0.2.3-alpha.2/cua-macos-show`、`v0.2.3-alpha.2/cua-windows-partial-observations`、`v0.2.3-alpha.2/windows-cua-identities`、`v0.2.3-alpha.3/cua-application-authorization`、`v0.2.3-alpha.3/cua-macos-other-spaces`、`v0.2.3-alpha.3/cua-macos-window-obscured`、`v0.2.3-alpha.3/cua-system-input-default`、`v0.2.3-alpha.3/macos-cua-foreground-input`、`v0.2.3-alpha.4/app-cast-frame-rate`、`v0.2.3-alpha.4/cua-macos-window-watches`、`v0.2.3-alpha.4/cua-windows-user-active`、`v0.3.0-rc.1/cua-bundle-retired`、`v0.3.0-rc.2/computer-use-skill`、`v0.3.0-rc.2/cua-default-enabled`、`v0.3.0-rc.2/cua-native-cleanup` |
| VOICE | `v0.2.3-alpha.2/voice-input-cloud-default` |
| ACCOUNT | `v0.2.2-rc.5/personalized-recommendations-bundle-retired`、`v0.2.3-alpha.3/message-feedback-live-sessions`、`v0.2.3-alpha.4/deepseek-chat-import-bundle-retired` |
| SHARE | `v0.2.3-alpha.3/liveshare-plugin-offer-waits-for-bundles` |
| DESK | `v0.2.3-alpha.2/desktop-channel-convergence`、`v0.2.3-alpha.3/desktop-files-remote`、`v0.2.3-alpha.3/desktop-three-channels` |
