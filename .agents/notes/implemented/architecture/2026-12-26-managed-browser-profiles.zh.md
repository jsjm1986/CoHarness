# Agent Note: 支持明文持久化指纹的受管浏览器身份管理

Status: implemented

[English](2026-12-26-managed-browser-profiles.md) | 中文

## Problem

远程 Web 用户与 Agent 经常需要在右侧边栏浏览器中直接使用已登录的 Web 账号（如团队共享的 Google Workspace、云控制台或个人账号），且不希望在聊天中输入密码或将原始 Chrome Cookie 数据库暴露给 Runtime 的 shell 工具。如果多个账号共用同一普通浏览器或在重启后指纹随机漂移，容易触发多账号关联与风控封号；同时若多人并发访问同一登录态而缺乏独占隔离，还会造成画面信息泄露与输入冲突。

## Decision

迁移 [gateway/deploy/postgres/migrations/166_browser_profiles.sql](../../../../gateway/deploy/postgres/migrations/166_browser_profiles.sql) 新增节点作用域的受管浏览器身份表（`harness.browser_profiles`，含 `engine_kind` 与最近出口 IP/ASN/风控体检字段）、Runtime 级授权表（`harness.browser_profile_grants`）、单活独占租约表（`harness.browser_profile_leases`，通过部分唯一索引强制单身份单活）、严格 FIFO 排队表（`harness.browser_profile_queue`）与审计事件表（`harness.browser_profile_audit_events`），并在 [gateway/src/access-invalidation.ts](../../../../gateway/src/access-invalidation.ts) 中通过 `browserProfileId` 触发即时失效断开。系统支持两种作用域：管理员创建的组织级（`system`）身份——包含 Gateway 私有目录隔离托管（`managed`）以及严格限制在 `HGW_BROWSER_HOST_MOUNT_ROOTS` 内且与 Gateway、用户、项目、发布目录互不相交的宿主机 Chrome 目录挂载（`mounted_host_profile`）——以及用户在个人 Runtime 中自助管理的个人（`user`）身份。

[gateway/src/browser-profile-fingerprint.ts](../../../../gateway/src/browser-profile-fingerprint.ts) 为每个身份维护明确、明文、与宿主机 OS 一致的持久化浏览器指纹（`version`、固定 32 位十六进制 `seed`、32 位 `fingerprintSeed`、`enforcementLevel`、`platform`、`platformString`、Chrome 版本、`userAgent`、`secChUa*`、`locale`、`acceptLanguage`、`timezoneId`、`viewport`、`screen`、`hardwareConcurrency`、`deviceMemory`、`webglVendor`/`webglRenderer`、`cpuManufacturer`、`audioSampleRate`/`audioMaxChannelCount`、`webrtcPolicy`、展示脱敏密码的可选独立 `proxyServer`、`lockedAt` 与 `collisionKey`）。创建时自动避开同节点已有身份的碰撞键，原样写入 PostgreSQL 与 `<profileDir>/fingerprint.json`（`0600`），重启永不随机漂移，且在一键重置登录态时完整保留。[gateway/src/browser-profile-proxy-check.ts](../../../../gateway/src/browser-profile-proxy-check.ts) 提供真实的 HTTPS 出口 IP/ASN/机房风控体检（`1.1.1.1/cdn-cgi/trace` 与 Team Cymru DNS TXT）、出口国家到时区/语言自动对齐建议、Clash/Mihomo 多端口分流参考以及同节点跨身份 IP 碰撞告警。

[gateway/src/browser-profile-daemon.ts](../../../../gateway/src/browser-profile-daemon.ts)、[gateway/src/browser-profile-vnc-runner.ts](../../../../gateway/src/browser-profile-vnc-runner.ts)、[gateway/src/browser-profile-policy.ts](../../../../gateway/src/browser-profile-policy.ts)、[gateway/src/browser-profile-broker.ts](../../../../gateway/src/browser-profile-broker.ts) 与 [gateway/src/browser-profile-api.ts](../../../../gateway/src/browser-profile-api.ts) 将所有浏览器进程与配置目录严格收敛在 Gateway 进程与信任边界内，不挂载进任何 Runtime，并提供三层可插拔引擎梯度：`camoucat_vnc` 与 `fingerprint_chromium_vnc`（L3 C++ 内核级指纹隔离，在隔离虚拟桌面中运行并通过 `/api/browser-profiles/vnc` 以 `@novnc/novnc` 透传画面，人工登录期间零 CDP 挂载）、`chromium_headed_vnc`（L2 零 CDP 原生有头 Chrome 经 VNC 透传）以及净化后的 `chromium_lite`（L1 轻量 Chrome，管理员登录阶段禁用伪造 CDP GREASE 与 `Fetch.enable` 拦截）。优雅关停（VNC 引擎发 `xdotool ctrl+q`，`chromium_lite` 调 `Browser.close`）可确保 Cookie 与 `localStorage` 在重启后可靠落盘持久化。全链路实施四项强制安全护栏：外部 `dshShare` 访客及处于活跃协作分享中的会话一律返回 403；禁用 DevTools 快捷键与高危 `chrome://`/`devtools://`/`file://` 协议；服务端 `Fetch.enable` 对 CDP 会话执行 URL 黑/白名单（仅 `admin_maintenance` 模式放行登录与 2FA 域名）；向 Runtime 签发的本地回环 Filtered CDP Proxy 硬拦截 `Network.getAllCookies`、`Network.getCookies`、`Storage.getCookies` 等凭据窃取命令并校验 `agent` 控制权。

在 Runtime 侧，[packages/browser-use/browser-profile](../../../../packages/browser-use/browser-profile/README.zh.md)、[packages/browser-use/browser-profile-gateway](../../../../packages/browser-use/browser-profile-gateway/README.zh.md) 与 [packages/browser-use/tool-browser-profile](../../../../packages/browser-use/tool-browser-profile/README.zh.md) 构成完整的 `ctx.browserProfiles` 能力接缝，暴露按根 `SessionId` 共用独占租约的 `browser_profile_list`、`browser_profile_use` 与 `browser_profile_handoff` 工具，并兼容 `cdp_filtered` 与零 CDP `vnc_headed` 模式。在 Web UI 侧，[gateway/admin-ui/src/pages/BrowserProfilesPage.tsx](../../../../gateway/admin-ui/src/pages/BrowserProfilesPage.tsx) 提供系统身份、引擎分层、出口 IP 体检、明文指纹检视/编辑、带优雅重启验证持久化能力的 noVNC/Screencast 维护登录窗、Runtime 授权、策略与审计管理；[packages/client/ui-sidebar-browser](../../../../packages/client/ui-sidebar-browser/README.zh.md) 原生融合身份切换器、明文指纹弹窗、实时 Screencast 与按需加载的 noVNC RFB 画布、人机控制权交接条与零画面暴露排队卡片，同时保持默认 iframe 预览不受影响。

## Alternatives considered

**将 Chrome Profile 目录直接挂载进用户或项目 Runtime。** 已否决：Runtime 内的 shell 或文件工具可直接读取磁盘上的组织 Cookie 与本地存储，破坏凭据隔离边界。

**每次启动随机生成或隐藏黑盒指纹。** 已否决：重启指纹漂移及同节点多账号指纹碰撞易触发目标站点风控封号，也不利于代理与地域配置核对；将全部指纹字段明文持久化方可确保可观测且防漂移。

**依赖 CDP `Emulation.setUserAgentOverride` 或 JS 属性劫持应对强风控站点。** 已否决：DevTools 协议挂载、伪造 GREASE 品牌头与 JS 层补丁会被现代 WebAuthn/Cloudflare/Arkose 检测识破；高风控账号改用 C++ 内核级防关联浏览器（`camoucat_vnc` / `fingerprint_chromium_vnc`）并在隔离虚拟桌面中以零 CDP RFB 方式完成人工登录。

**允许多个会话同时观看或操作同一受管浏览器。** 已否决：多会话并发容易泄露敏感页面内容并造成键鼠冲突，改为按根会话严格独占与 FIFO 排队，排队期间零画面暴露。

## Consequences

组织与个人用户可在右侧边栏浏览器中获得持久化、多账号防关联、可人机协同的登录身份能力，同时将浏览器数据目录与原始 Cookie 严格留在 Gateway 边界内。一期身份绑定单台计算节点（表结构已预留 `node_id` 以便后续跨节点路由）；开启 `HGW_BROWSER_PROFILES=on` 的节点需为 `chromium_lite` 安装 Chrome/Chromium，并为 L2/L3 零 CDP VNC 身份提供 `Xvfb + openbox + x11vnc`（Linux）或 Docker 镜像 `coharness-browser-xvfb`（`gateway/deploy/browser-vnc/`）及 Camoucat / Fingerprint-Chromium 二进制。
