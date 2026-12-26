# Agent Note: 支持明文持久化指纹的受管浏览器身份管理

Status: implemented

[English](2026-12-26-managed-browser-profiles.md) | 中文

## Problem

远程 Web 用户与 Agent 经常需要在右侧边栏浏览器中直接使用已登录的 Web 账号（如团队共享的 Google Workspace、云控制台或个人账号），且不希望在聊天中输入密码或将原始 Chrome Cookie 数据库暴露给 Runtime 的 shell 工具。如果多个账号共用同一普通浏览器或在重启后指纹随机漂移，容易触发多账号关联与风控封号；同时若多人并发访问同一登录态而缺乏独占隔离，还会造成画面信息泄露与输入冲突。

## Decision

迁移 [gateway/deploy/postgres/migrations/166_browser_profiles.sql](../../../../gateway/deploy/postgres/migrations/166_browser_profiles.sql) 新增节点作用域的受管浏览器身份表（`harness.browser_profiles`，含 `engine_kind` 与最近出口 IP/ASN/风控体检字段）、Runtime 级授权表（`harness.browser_profile_grants`）、单活独占租约表（`harness.browser_profile_leases`，通过部分唯一索引强制单身份单活）、严格 FIFO 排队表（`harness.browser_profile_queue`）与审计事件表（`harness.browser_profile_audit_events`），并在 [gateway/src/access-invalidation.ts](../../../../gateway/src/access-invalidation.ts) 中通过 `browserProfileId` 触发即时失效断开。系统支持两种作用域：管理员创建的组织级（`system`）身份——包含 Gateway 私有目录隔离托管（`managed`）以及严格限制在 `HGW_BROWSER_HOST_MOUNT_ROOTS` 内且与 Gateway、用户、项目、发布目录互不相交的宿主机 Chrome 目录挂载（`mounted_host_profile`）——以及用户在个人 Runtime 中自助管理的个人（`user`）身份。

[gateway/src/browser-profile-fingerprint.ts](../../../../gateway/src/browser-profile-fingerprint.ts) 为每个身份维护明确、明文、与宿主机 OS 一致的持久化浏览器指纹（`version`、固定 32 位十六进制 `seed`、32 位 `fingerprintSeed`、`enforcementLevel`、`platform`、`platformString`、Chrome 版本、`userAgent`、`secChUa*`、`locale`、`acceptLanguage`、`timezoneId`、`viewport`、`screen`、`hardwareConcurrency`、`deviceMemory`、`webglVendor`/`webglRenderer`、`cpuManufacturer`、`audioSampleRate`/`audioMaxChannelCount`、`webrtcPolicy`、展示脱敏密码的可选独立 `proxyServer`、`lockedAt` 与 `collisionKey`）。创建时自动避开同节点已有身份的碰撞键，原样写入 PostgreSQL 与 `<profileDir>/fingerprint.json`（`0600`），重启永不随机漂移，且在一键重置登录态时完整保留。[gateway/src/browser-profile-proxy-check.ts](../../../../gateway/src/browser-profile-proxy-check.ts) 提供真实的 HTTPS 出口 IP/ASN/机房风控体检（`1.1.1.1/cdn-cgi/trace` 与 Team Cymru DNS TXT）、出口国家到时区/语言自动对齐建议、Clash/Mihomo 多端口分流参考以及同节点跨身份 IP 碰撞告警。

[网关](../../../../gateway/src/browser-profile-api.ts)按节点和根会话协调独占租约。同一根会话的每位授权成员可共同观看，个人或项目的其他根会话按 FIFO 等待。每次晋升都重新核对授权。交接给不同根会话时，[连接管理器](../../../../gateway/src/browser-profile-broker.ts)断开前一代订阅，[浏览器守护进程](../../../../gateway/src/browser-profile-daemon.ts)关闭旧实例，保留磁盘登录状态。外部分享访客和有活跃可写分享的会话无法使用共享身份。撤权、到期和成员变更触发权限复核。移除共同观看的成员时，仍有权限的租约持有者保持连接。重置期间停止新申请和晋升，外部挂载只能解绑。

[模型工具](../../../../packages/browser-use/tool-browser-profile/README.zh.md)提供身份列表、占用和交接。后台项目任务从网关执行记录解析执行人，工具结果仅返回租约或排队状态。管理员在[管理端](../../../../gateway/admin-ui/src/pages/BrowserProfilesPage.tsx)确认登录时提交当前维护租约 ID。只有该租约的持有者可确认。启动失败只回收该次新建的租约。

指纹概览单独显示复制结果，避免写入延迟时在另一个身份下误报成功。重试会清除上一次的提示。失败提示省略指纹内容和浏览器返回的错误原文。

管理端只接受当前身份最近一次详情请求的响应。关闭详情或重新打开同一身份时，之前的读取失效。写入等待服务端答复期间，页面固定操作目标。后续读取失败时，租约可能已转交他人，因此页面暂停身份操作。读取失败或关闭页面都不会释放租约。

草稿在刷新时保留已编辑的字段。读到已保存的代理发生变化时，编辑器将草稿与刷新前显示的地址比较。读到的地址与草稿一致后，后续刷新可更新该地址。指纹保存成功时，编辑器将提交后的输入与本次提交的完整地址比较，凭据也参与比较。两次比较都忽略首尾空白。地址等价时，编辑器采用返回的脱敏地址，下一次提交省略代理。只更换同一主机的密码也算修改。

只有按身份 ID 体检才会沿用已保存的凭据并在该身份下记录出口。编辑器单独体检未保存的代理。每条结果只对应当前草稿中的一次请求。编辑代理会使该请求失效，即使两组凭据对应的显示地址相同。迟到的回执仍可更新已保存的历史记录。由于更换凭据后显示地址可能不变，指纹时间戳变化时，已保存代理的体检建议也会失效。编辑器分别保留建议值和手填值，撤回建议时会恢复先前的手填值或最新保存值。

网关从加锁的记录中保留请求省略的策略字段。提交整个草稿可能覆盖其他管理员的改动。控制台在保存前按整秒比较时长，按去除首尾空白和重复项后的非空行比较规则。只有已保存的值发生变化时，才用新值替换与原值等价的草稿文字，以免响应在两次按键间到达时清除末尾的小数点或换行。回执丢失时，编辑器保留对已提交字段的显式回改，直到读到变化或后续保存确认该字段。策略没有变化时不发请求，避免新增审计记录和触发浏览器失效处理。多人同时修改同一字段时，仍以后写入的值为准。

两份授权目录各自加载和重试，管理端在两者均加载成功后才接受新增授权。[操作说明](../../../../gateway/README.zh.md#shared-sign-in-state)列出恢复步骤。网关仍负责解析目标 ID 并检查授权和租约归属。

## Alternatives considered

**将 Chrome Profile 目录直接挂载进用户或项目 Runtime。** 已否决：Runtime 内的 shell 或文件工具可直接读取磁盘上的组织 Cookie 与本地存储，破坏凭据隔离边界。

**每次启动随机生成或隐藏黑盒指纹。** 已否决：重启指纹漂移及同节点多账号指纹碰撞易触发目标站点风控封号，也不利于代理与地域配置核对；将全部指纹字段明文持久化方可确保可观测且防漂移。

**依赖 CDP `Emulation.setUserAgentOverride` 或 JS 属性劫持应对强风控站点。** 已否决：DevTools 协议挂载、伪造 GREASE 品牌头与 JS 层补丁会被现代 WebAuthn/Cloudflare/Arkose 检测识破；高风控账号改用 C++ 内核级防关联浏览器（`camoucat_vnc` / `fingerprint_chromium_vnc`）并在隔离虚拟桌面中以零 CDP RFB 方式完成人工登录。

**允许多个会话同时观看或操作同一受管浏览器。** 已否决：多会话并发容易泄露敏感页面内容并造成键鼠冲突，改为按根会话严格独占与 FIFO 排队，排队期间零画面暴露。

## Consequences

[VNC 后端](../../../../gateway/src/browser-profile-vnc-runner.ts)使用独立 Xvfb 显示或 Docker 容器。机器级共享桌面不能隔离身份。VNC 会话由人工操作。需要执行网址或开发者工具限制时使用 `chromium_lite`。维护画面连接到管理员选定的节点，账户画面连接到 Runtime 所在节点。两条路径在 WebSocket 握手时都校验签发票据的节点标识。
