# CoHarness 对齐 dsh-v0.3.0-rc.3 的 P4 实施与回归记录

2026-12-16，分支 `codex/dsh-030-rc3`。延续 [P0–P3](UPGRADE-PLAN-dsh-v0.3.0-rc.3-P0-P3.md) 的审计起点和隔离工作树，对照[阶段计划](UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)和[发布台账](../alignment/UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md)逐项处理 69 个条目。MODEL 18 项、PI 14 项、WEB 3 项、MCP 5 项、PLUGIN 20 项、SDK 9 项。重复发布的条目共用验收场景。7.38 按台账暂缓，5.18 沿用管理员分步更新流程。真实提供方和平台验证仍待完成。

## 检索、抓取与计量

| 台账条目 | 本地行为 | 验证 |
| --- | --- | --- |
| 2.01 | 保留已存的 `searchProvider`。没有配置的项目固定使用 `deepseek-search-api`。仅管理员显式打开 `routeSearchByModel` 后，`deepseek-official` 和 `deepseek-account` 走原生 Messages 检索（按模型 token 计费），其余模型及无模型调用走 Search API。关闭后恢复原有选择。手动选择 Messages 时开启自动路由，也能查看和关闭 Search API 的问题片段选项。缺少所选提供方时报告错误，不自动切换计费途径。一次批量检索使用同一份请求上下文，保留请求事件、模型权限、凭据撤回、预算预留和结算。 | `web.spec.ts`、`tool-web.spec.ts`、`web-search-deepseek`、`api-proxy-config.spec.ts`，浏览器覆盖管理员切换、重载持久化和恢复手动选择。 |
| 3.17、8.23 | 抓取区分 DNS、证书与 TLS、拒绝连接、超时、中断、不可达和其他传输错误。保留显式取消和总期限，沿用公网地址筛选、解析地址固定、跨域重定向限制和托管代理。 | `web-fetch-http` 网络故障与重定向测试，`web-search-round.e2e.ts`。 |

## 模型路由、重试与 pi-ai

表中测试文件按包名和文件名定位。保留本地个人、组织、项目和管理员配置、Gateway 权限与计量逻辑。

| 编号 | 处理与边界 | 证据 |
| --- | --- | --- |
| 1.01 MODEL | 停止但无内容时返回 EMPTY_RESPONSE。拒答先保留用量，再以 CONTENT_REFUSED 结束。异常中断、协议错误与拒答分开，避免误报完成。 | llm-deepseek/stream.spec.ts、runtime.spec.ts，llm-pi-ai/convert.spec.ts，empty-response-retry-current（仅更新 v7 policyKey） |
| 3.16、8.32 MODEL | 文件上传最多 3 路。限流时共享退避，初值 500 ms，单文件最多重试 2 次。按消息顺序还原引用，仅替换失效 ID，保留并发下的 ID 复用与缓存隔离。 | llm-deepseek/file-store.spec.ts、files-api.spec.ts、runtime.spec.ts，40 张图片失效 30 张时只上传 70 次 |
| 3.27 MODEL | 自定义推理档按实际协议和模型配置校验，保留兼容网关手工模型声明，Gemini 限于其可接受的等级。 | llm-pi-ai/catalog.spec.ts、adapter.spec.ts、ui-settings-models/provider-form.client.spec.tsx |
| 3.29、8.43 MODEL | TokenMeter.answeredRoute 读取最后成功回答时的请求头，兼容旧来源。自动恢复与手动摘要都优先最近回答者，保留显式摘要覆盖和用户选中的后续请求路由。 | token-meter/token-meter.spec.ts、compaction-basic/compaction-loop-repro.spec.ts 的 TwoWindowAdapter 首次 small 失败、big 摘要、small 重试三段实测。另有手动压缩与 route-compaction.spec.ts |
| 3.30 MODEL | 默认文件超时 20 s，可配置。超时可在预算内整体回退内联，显式取消、撤销、策略拒绝不会以回退绕过授权。 | llm-deepseek/files-upload-cancel.spec.ts（本地未响应 HTTP）、files-api.spec.ts、runtime.spec.ts |
| 3.49 PI | Attachment 的编码目标和单图硬限制分离，降画质后如仍超限则按比例缩小。1×1 超限返回 IMAGE_REQUEST_TOO_LARGE。DeepSeek 默认目标 2 MiB，硬限 32 MiB。旧 imageMaxBytes 仍可读，超过上限时按 32 MiB 处理且不改写设置。新旧字段并用拒绝。 | attachment-local、attachment、llm-deepseek/runtime.spec.ts 与 pi-ai-image-limits 的真实 v7 回放 |
| 3.69、8.115 MODEL | resolveAuth(connection, endpoint) 校验来源，保留凭据归属、撤销信号和策略拒绝。文件缓存按端点与凭据头哈希隔离。保留 deepseek-web-search 经 prepareOperation 和模型访问策略。设备配对留给 P6 评审。 | llm-deepseek/route-credential.spec.ts、adapter.spec.ts、search-operation.spec.ts、llm-deepseek-api-key、credentials 测试 |
| 5.19、8.34 MODEL | 两类模型编辑器保留同提供方内拖动与按键排序、草稿和展开状态。个人密钥掩码、替换、取消，明确保存后才清除。项目桥和管理员只读边界沿用原逻辑。 | ui-settings-models/components.client.spec.tsx、provider-form.client.spec.tsx、project-store.client.spec.ts、apps/web/tests/models-settings.e2e.ts、admin-model-view-drafts.e2e.ts |
| 5.38 PI | pi-ai 原生工具参数在完成时检查 JSON 对象，错误按 INVALID_TOOL_ARGUMENTS 参与重试，前次失败不执行工具。 | llm-pi-ai/completed-tool-arguments.spec.ts、tool-argument-streaming.spec.ts |
| 5.47、8.114 PI | 新增 @deepseek-ai/dsh-llm-pi-ai/provider 同级路由配置行。与原 providers 字典共同注册，生命周期和重载独立，重复及受管保留名称被拒绝。部署配置属于 external，个人编辑器无权接管。 | llm-pi-ai/provider-rows.spec.ts、src/provider-row.ts、src/registry.ts、两级 locale |
| 6.10 MODEL | deepseek-official 与 deepseek-account 默认不再提供 off，模型默认值为 off 时保留。历史会话原值及标签保留，第三方选择不受影响。 | ui-model-selection/model-select.client.spec.tsx、composer-model-mobile.e2e.ts |
| 6.14、8.52 MODEL | Messages 与 pi-ai 采用相同可重试参数错误码，失败上报保留原因。正常策略增加 INVALID_TOOL_ARGUMENTS。 | llm-retry/invalid-tool-arguments.spec.ts、llm-deepseek/stream.spec.ts、llm-pi-ai/completed-tool-arguments.spec.ts，deepseek-messages-invalid-tool-history 回放 |
| 6.29、8.74 PI | 将上游响应的 HTTP 状态、请求 ID、Retry-After 与网关错误映射到统一失败类型，保留端点缓存、取消与自研思考流处理。 | llm-pi-ai/convert.spec.ts、adapter.spec.ts、native-stream.spec.ts |
| 6.35、8.88 PI | 根据实际模型思考能力生成可选项及默认值，off 由原生协议编码，不为无思考能力的模型添加无效开关。 | llm-pi-ai/catalog.spec.ts、adapter.spec.ts |
| 6.43 PI | 跳过中间目录部署，直接迁移至 1.9.0。重新生成数据后运行 --check。旧补丁移除前核对安装包，流式工具参数逐片重解析已由依赖自身移除。 | llm-pi-ai/scripts/gen-provider-data.ts、catalog-provider-ids.spec.ts、tool-argument-streaming.spec.ts |
| 6.56、8.103 MODEL | 沿用宿主 llm.models 和 session.models 分离的 RPC。仅从授权后可见的组构造 routableProviders，default 仅在准确模型可见时返回。保留当前自研默认值入口。上游仅用于 deepseek-account 首登的初始化写入留给 P6 评审，当前不增设未授权写入口。 | host/apiproxy/api-proxy-config.spec.ts、api-proxy-models.spec.ts、apps/web/tests/default-model.e2e.ts |
| 7.10、8.84 MODEL | 目录提供建议，模型设置允许按准确 ID 新增未列出模型。与已有模型排序后保存并重新打开验证。 | models-settings.e2e.ts 及 apps/web/tests/snapshots/models-settings/ |
| 7.19、8.46 PI | 保留 Anthropic 支持的会话内工具声明更新，全部为延迟加载工具时补充锚定占位，避免无有效声明。 | llm-pi-ai/conversation-updates.spec.ts、pi-ai-conversation-updates 回放 |
| 7.24 PI | 按所选模型与每个图片出现位置计入视觉 token，已卸载/纯文本模型改用文字占位，计量无需读取图片。 | llm-pi-ai/adapter.spec.ts、image-policy.spec.ts，pi-ai-image-limits 中 [1372, 0] |
| 7.44、8.113 PI | pi-ai 与 OAR 锁定 1.9.0。catalog 有值时按模型采用尺寸和预算，未声明容量回退 1,000,000/128,000。保留 Gemini 签名补丁与本地凭据来源，OAR 按阶段返回稳定错误并保留取消语义。 | patches/@earendil-works__pi-ai@1.9.0.patch、llm-pi-ai/compat-upgrade.spec.ts、native-auth.spec.ts、image-policy.spec.ts、subagent-oar/subagent-oar.spec.ts |

## MCP 与 Cordis 检查

- 3.54、8.110 按 rc.3 合并为 `cordis_inspect({})` 和 `cordis_inspect({query:{platform,provider,method,input}})`。Host runner 持有 Service、Event、Config、Builtin、Tool 五个提供者和生成目录。保留本地 `listForAgent`、已授权成员和在线窗口过滤、`cordis_inspect_self`、显式 `@pluginId`、拒绝动态代码工具，以及 `dsh-tool-cordis/host` 旧行和历史 list/query 卡片。新调用仅公布统一工具及本地 self。ACP 原先预期“未注册”的 Service、Event 现在返回真实工具和事件定义。迁移调用方、技能、测试、生成器及当前 v7 快照，保留 v2 至 v6 与 historical-cordis。
- 3.75 `toolLoading` 默认 `eager`，可选 `on-demand`。按服务器列目录，按 Agent 装入完整定义，共用原有工具限制、代次与凭据撤销机制。拒绝不再有效的旧 loader，部分拒绝回滚整批，凭据变更清空选择。新增 mcp-on-demand 真实无密钥回放，验证工具首轮隐藏、装入后可见、HTTP 回环服务器只收到一次 ping。
- 5.27 复核 P1 已提前完成的过期 HTTP 会话恢复。保留同一代重建、仅明确拒绝且完整定义一致时重试、禁用重连和定义变化时不重放。session-expiry、reconnect、generation 全部通过。
- 5.54 新增 `@deepseek-ai/dsh-mcp-manager/server` 自包含入口，单行 disabled 控制启停，拒绝行内 enabled 和名称冲突。旧字典及插件注册、显式凭据、热更新、清理失败保留。whenSettled(signal) 等首次连接，取消时返回仍在连接的名称，供 SDK 使用。真实 HMR 检查新增、禁用、删除、重启恢复且兄弟工具不重建。CLI 验证错误行独立拒绝。
- 6.31 服务器名和服务器指令变更、移除提供替换和撤回提示，资源工具与提示仅在对应作用域存在活动服务器时注册。资源访问缺少权限范围内服务器返回 INVALID_ARGS。修复 session-snapshot 对多块提示仅读首块的问题，逐段保留检查。首次请求不重发同值多段指令由 runtime 协同修复。
- 7.38 按发布台账暂缓外部 MCP 配置导入。未扫描或复制外部工具的服务器和凭据。账号、OAuth 和外部连接器仍由后续阶段决定。本次均为 mock、回环服务和隔离临时 profile，未访问生产服务或真实密钥。

## 插件管理、引用与配置

| 台账条目 | 实施和保留决策 | 验证 |
| --- | --- | --- |
| 3.01、8.08 | 支持多级 Git 路径和带 `.git` 的私有仓库。保留历史 HTTPS 查询参数、版本片段、SSH 和 scp 写法。展示和比较依赖时，移除 HTTP(S) 地址中主机名前的用户信息。不要把密钥放进仓库地址或查询参数。 | `install-spec.spec.ts`、`grammar.spec.ts`，覆盖保存后再解析。 |
| 3.40 | 区分持久配置、实际启用状态和重启需求。沿用热替换、失败状态和管理员版本选择。 | `manager.spec.ts`、`package-reload.spec.ts`、`plugin-administration.e2e.ts`。 |
| 3.54、8.110 | 统一检查工具，保留历史卡片和本地授权。 | 见上节 Cordis 检查以及 SDK 回放。 |
| 3.55、8.109 | 使用 `describePluginConfig` 和 `setPluginConfig` 读取与保存，保持项目可见性和管理权限。 | `api-proxy-config.spec.ts`、`plugin-config.e2e.ts`。 |
| 3.57、7.21 | 保持本地设置页与插件管理页分工，沿用授权导航与成员只读显示。 | `ui-settings-plugins`、`ui-plugin-manager`。 |
| 5.17、8.21 | 输入框的 @ 候选来自当前可见的已安装插件。直接用户消息可以用 `@[label](dsh-plugin:@acme/plugin)` 引用。最多 8 个包，每包最多 12 行。注入前复核读取权限，省略配置和托管安装路径。跳过历史回放和未通过处理的消息，记录本轮引用信息。 | `plugin-reference.client.spec.ts`、`plugin-reference.spec.ts`、`plugin-reference` 无密钥回放，覆盖权限撤回。 |
| 5.18 | 管理员手动刷新目录，显示忙碌状态和操作提示。保留指定来源和版本、停用、卸载、安装、按需批准脚本的分步流程。本阶段沿用现有管理策略，未加入自动探测外部源和一键升级。 | 两套管理界面与插件管理浏览器测试。 |
| 5.30、8.35 | 脚本批准绑定待批准清单。外部信息返回后和写入或运行前复核权限，拒绝过期批准和冲突。两套界面离开页面后取消待处理操作。 | `build-approval.spec.ts`、`plugin-install-approve.e2e.ts`、Gateway 插件测试。 |
| 5.33、6.20 | 保留安装详情和操作中状态，长错误和待批准清单可滚动。 | `ui-plugin-manager`、`gateway/admin-ui/src/plugins`。 |
| 6.50、8.142 | 提供 `dsh-upgrade-plugin` 技能，按本地管理员授权和回退流程升级。 | `agent-preset/tests/skills.spec.ts`。 |
| 7.14、8.72 | 每次组合重新读取 CLI 传入的 `overlayPaths`，兼容旧 `overlays`。仅本地已有的用户配置覆盖层参与写入。托管环境继续隔离用户目录。保留锁顺序、注释、`!!js` 和符号链接。配置编辑器激活失败时仅在文件未被外部改动时恢复原文。 | `config-editor/tests/home.spec.ts` 使用真实 Loader，另有 `app-boot`、`hmr` 的 `profile.spec.ts` 和插件管理测试。 |

## SDK、ACP 与运行组合

| 台账条目 | 实现和证据 |
| --- | --- |
| 3.31、8.83 | JSONL 迁移验证器在单文件载体中使用文件系统路径。SQLite 字典和 SQL 已纳入 SEA 资源，恢复本地文档服务。scripts/smoke-python-runtime.py 的 sdk-restart 在隔离目录创建 V3、两次加载、验证原字节和已发布前缀不变，恢复本身无模型请求。 |
| 3.72、8.105 | TS `resumeSession(id, { permissionMode })`、Python `resume_session(id, {"permission_mode": ...})`、JSON-RPC `session/resume`。打开前校验，发布前应用，省略保持已保存的权限。未知参数、缺服务、未知预设、子会话直开均拒绝。单元测试覆盖恢复期间自动排队的任务。两套真实回放验证跨重启切换到 read-only。 |
| 5.26、8.50 | 顶层 Commander 返回退出状态，launcher 设置 process.exitCode 正常排空事件循环。保留原入口和管理参数。Node 24.22.3 与 22.19.0 各 6 项真实 beforeExit 通过。 |
| 5.48 | sdk-app 默认注册只读 cordis_inspect、cordis_inspect_self、MCP 首连等待。配置 startupWaitMs 默认服务器为 0、SDK 配置为 5000。超时诊断并继续，迟到工具后续可用。sdk-minimal 不隐式增加检查工具，原自定义 persistent-tools 显式关闭。空 MCP 不产生提示。多段纯文本且有 source.sections 的系统消息使用与适配器相同的双换行比较，首次不重复、变化仍替换、恢复一致，投影 13/13。 |
| 7.41、8.106 | 新增 @deepseek-ai/dsh-sdk-preset，共用安装的 Web 预设目录和现有本地记忆、文档、Gateway 权限提供方。新会话记录选择，恢复读取最后选择事件或头，缺失按当前默认。通过配置选择本地 standard/minimal/ptc/cordis 四种预设，沿用独立 sdk-minimal。真实 SDK 通过换默认后恢复旧 minimal 和新建 standard，再分别启动 ptc 与 cordis。 |

SDK 和 ACP 新会话在提供文件系统时解析进程路径，恢复继续保留旧目录。ACP 保留模型选择，撤回拒绝前的当前消息。可选 timeZone/time_zone 未提供时不添加字段。保留原流式通知、子智能体生命周期和双向审批。运行时诊断写 stderr，Python 通过 deepseek_harness.runtime 记录 PID 与行。

兼容处理包括 session-log-deepseek 的上传白名单。llm-replay 的 prepare 不提供 endpoint，按本地策略拒绝，serial-created 和 subagent-dsh-sdk-diagnostic 最新输出不再虚构 delivery-accepted。未放宽真实上传策略，已发行旧代输入均保持原字节。Python advanced/restart 只对每次运行创建的 127.0.0.1 端口显式授权，验证成功路径。

## 本地验证

各组有重叠，单列运行结果。测试环境为 macOS arm64，Node 24.22.3 和最低支持版 22.19.0。未向外部模型或生产 Gateway 发送请求。

| 范围 | 结果与限制 |
| --- | --- |
| 模型、附件、凭据、OAR、压缩、配置与客户端 | 两版 Node 各 3,716 项通过、6 项条件跳过，旧图片预算兼容补测各 160 项通过。目录重建后校验通过。7 项 headless 回放与 6 组 Chromium 的 30 项回放通过。默认模型页面首轮一次等待超时，整组原样重跑通过。 |
| MCP、Cordis、工具与 RPC | 两版 Node 各 41 个文件、856 项通过。Node 24 的 headless 与 ACP 回放 16 项，Node 22 抽查 4 项。会话快照工具 153 项通过、1 项跳过。服务器行配置源码和构建产物各 1 项，另测分页、插件创建、集成检查及两套 PTC。 |
| 检索、抓取、插件、配置和工作区约束 | 84 个文件，在两版 Node 各通过 1,867 项。新增问题片段控件用例后在两版分别复跑插件设置的 8 个文件，各通过 145 项。`plugin-reference` 在 Node 24 源码与构建版、Node 22 构建版均通过。 |
| 会话与请求 | 两版 Node 各通过 16 个文件、288 项。覆盖不可变代次、相邻迁移、旧 Gateway 事件、压缩字典、SQLite 差分、请求重建、系统提示与恢复。另在各版本以普通 Node 执行构建后的 JSONL 迁移 Worker，各 2 项通过。 |
| 管理界面与数据库 | `gateway/admin-ui` 类型检查与构建通过，模型和插件 9 个文件共 206 项通过。补齐独立管理界面的模型排序图标导出。隔离 PostgreSQL 17 上的插件清单、状态、管理和节点内容证明共 4 个文件、36 项通过。 |
| 编译后的 Web 应用 | 插件配置、管理、脚本授权、技能、搜索 5 组常规回放共 24 项通过，2 项只在功能矩阵中执行。自动检索的可访问性快照包含原有手动选择和问题片段开关，覆盖停用片段、关闭自动路由、重开 Search API 的持久性。 |
| 触控和功能矩阵 | 开启 `DSH_FEATURE_MATRIX=1` 后分两组执行上述浏览器文件，4 个文件 24 项、插件管理 2 项，全部通过。修复启动选项的触控高度后，Chromium 上 19 个管理状态、18 种屏幕尺寸共 342 个组合全部通过，检查了页面宽度、44 像素触控目标与可点击区域。 |
| SDK 与 ACP | Node 24 SDK 源码和构建模式各 31 项回放通过，Node 22 构建模式抽查 7 项。两版各 22 项构建产物验证。Node 22 单测的 SQLite 实验警告触发一条 stderr 断言，仅在该测试关闭该类警告后复跑通过。Python 259 项通过、3 项平台条件跳过。 |
| 发布载体 | 用 Node 24.22.3 运行 `scripts/build-exe-for-python-sdk.ts --skip-build --targets=node24-macos-arm64`。检查 4 个预设和 210 个工作区包的依赖。macOS arm64 单文件内置 Node 24.24.0。`sdk-default`、`sdk-mcp`、`sdk-minimal`、`sdk-minimal-in-history`、`sdk-dynamic-tools`、`sdk-snapshot`、`sdk-custom`、`sdk-restart` 八组直接验证通过。离线构建本地版本 `0.2.1rc1.post1` 的 4 个运行时 wheel 和 1 个 SDK wheel，独立环境 `uv pip check` 通过，安装后的运行时与单文件逐字节一致。仓库外安装验证覆盖默认、MCP 和重启三组。 |
| 同输入一致性 | 隔离用户目录和本机回环服务，以相同输入运行构建后的 TypeScript SDK、ACP stdio、headless、独立虚拟环境的 Python 单文件 SDK。外层两个 Node 版本均验证四端各请求一次，结果同为 `runtime smoke ok`。 |

单文件的 SHA-256 为 `9f6686976acad55f30406516ed40c9b71f95b3db19d09b0fbf648424b14e3454`。调整网页设置界面后复核了 SDK 服务、Agent 循环、SQLite 持久化、MCP 管理器与客户端五个编译模块，哈希与打包时一致。打包器静态扫描报告 363 条模块查找警告，包括测试工具与客户端模块，连续两次按模块计数相同。上述直接运行和安装验证均通过，未执行到的依赖路径仍需在发布前审查。

冻结安装覆盖 396 个工作区项目。根构建 8 项、管理端构建与浏览器类型检查、全仓 `lint:contracts-ready`、交叉重复度、`hygiene` 21 项、`doc-sync` 41 项、包归属与 26 份升级记录校验通过。问题片段开关补测后又重建客户端和根工程，复跑相关文件的 lint。管理端 Vite 提示部分分块在代码压缩后、gzip 前仍超过 500 kB。核对了发布台账、候选清单和本记录的 69 个条目编号及分组。

## 复验入口

以下命令使用仓库根目录与已安装的工作区依赖。Web 回放需先完成根构建与 Gateway 管理端构建，并提供 Playwright 的 Chromium。分别以 Node 24.22.3 和 22.19.0 执行定向单测时，使用对应 Node 的 `node` 命令调用 Vitest。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run build:admin
pnpm run lint:contracts-ready
pnpm run duplication
pnpm run hygiene
pnpm run doc-sync
pnpm run verify-upstream-sovereignty
pnpm run verify-upgrade-records
node node_modules/vitest/vitest.mjs run --maxWorkers=2 packages/web/ packages/boot/plugin-manager/ packages/boot/plugin-market/ packages/boot/config-editor/ packages/boot/app-boot/tests/profile.spec.ts packages/boot/hmr/tests/profile.spec.ts packages/host/apiproxy/tests/api-proxy-config.spec.ts packages/preset/agent-preset/tests/skills.spec.ts packages/client/ui-plugin-manager/ packages/client/ui-plugin-market/ packages/client/ui-settings-plugins/ packages/bundle/base/tests scripts/client-bundle-purity.spec.ts scripts/check-workspace-constraints.spec.ts
node node_modules/vitest/vitest.mjs run --config vitest.keyless-e2e.config.ts --project built-smoke --maxWorkers=1 packages/session/session-persistence-jsonl/tests/built-migration-worker.e2e.ts
DSH_EXAMPLE_MODE=lib DSH_SNAPSHOT=replay node node_modules/vitest/vitest.mjs run --config vitest.web.config.ts --maxWorkers=1 apps/web/tests/plugin-config.e2e.ts apps/web/tests/plugin-administration.e2e.ts apps/web/tests/plugin-install-approve.e2e.ts apps/web/tests/skill-tool-row.e2e.ts apps/web/tests/web-search-round.e2e.ts
```

## 兼容与回退

- [当前同步基线](../../scripts/upstream-sync.json)仍为 `dsh-v0.2.2-rc.3`。沿用现有产品版本与 Node 支持区间。[归属表](../alignment/UPSTREAM-ALIGNMENT-MATRIX-dsh-v0.2.2-rc.3.json)将 `mcp/mcp-resources` 列为本地适配，将新增 `bundle/sdk-preset` 列为本地维护。
- 保持 Session JSONL 和 SQLite 版本不变，插件引用按[持久化说明](../../docs/persistence-changes/2026-12-16-coharness-plugin-reference.md)写入。保留已发布的旧代数据。升级验证和回退预演使用隔离副本，禁止覆盖、移动或删除已提交代。回退时还原对应代码、锁文件与备份配置，独立保留各代日志和 SQLite 数据，不假设旧程序可以读取新数据。
- 设备授权和首次账号配置留给 P6。真实计费、生产凭据撤销、真实私有 Git、Linux、Windows、Android、CI、完整覆盖率与全量回放、备份恢复演练及部署验收尚未签收。P5–P7 仍按计划推进，P7 完成前不更新同步基线。
