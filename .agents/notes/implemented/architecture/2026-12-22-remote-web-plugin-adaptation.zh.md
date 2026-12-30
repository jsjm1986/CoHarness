# Agent Note: 远程 Web UI 插件适配、工作区文件传输与保存到我的文档

Status: implemented

[English](2026-12-22-remote-web-plugin-adaptation.md) | 中文

## Problem

当 CoHarness 部署在 Gateway 后的远程 Host 上并由用户通过浏览器访问时，面向本机桌面的打开动作（`nativeOpen`、`open-in-app`、`settings.openDocument`、`agentPresets.openLocation`）会失败或误在服务端宿主机执行，而不是作用于用户的浏览器。与此同时，对话产物、代码差异、计划文档、终端滚屏、远程桌面画面、时间线报告、记忆条目、轨迹数据、会话日志以及朗读音频虽然能在浏览器中查看，却缺少直接下载、工作区文件上传，以及将产物显式保存到「我的文档」的统一路径。

## Decision

四处远程本机打开门禁将服务端桌面启动能力限定在受信任的回环请求内：`ApiProxyService` 拒绝非受信任远程调用者的 `nativeOpen` 且 `host.describe.canOpenPath` 在非回环下返回 `false`；`open-in-app` 对 `isTrustedRequest === false` 的远程请求返回 HTTP 403，`ui-open-in-app` 将 403 视为功能不可用而非瞬时错误；`ui-settings-general` 在非回环下隐藏原始配置文件打开入口；`ui-agent-preset` 依据 `canOpenPath` 与 `isTrustedRequest` 控制 `openLocation`。

共享的工作区文件传输通道通过 Host API 代理以流式方式承载浏览器下载和上传，不在 RPC JSON 中整份缓冲文件：`packages/host/apiproxy` 在既有 Session 授权、规范路径包含校验、符号链接检查及 `workspace-files/authorize` 策略下提供 `GET`/`HEAD /api/workspaceFiles.download` 与 `POST /api/workspaceFiles.upload`；`packages/client/runtime` 导出 `downloadWorkspaceFile`、`uploadWorkspaceFile`、`downloadBlob`、`downloadTextFile`、`safeDownloadFilename` 与 `observeUserDocSave`。

文件请求不经过 RPC 的会话转换。客户端解析会话标识，将原始编号传给所属 Host，并单独传递 Runtime，使用当前连接时也保留这一信息。文档和工作区下载都先核验附件响应头，再由浏览器从同源地址下载。这样无需弹窗权限，页面也无需缓存完整文件。下载结果以浏览器记录为准。「保存到我的文档」成功后，文档库清除已缓存的分页和游标，下次读取时即可看到新副本。

文档位置按电脑和空间标识区分。网关的位置列表统一决定权限标签与写操作。重新核验只读已加载范围内的权限，保留电脑提供的名称和用户的分页位置。列表不完整或请求失败时，不能把缺少某条记录当作撤权。上传返回 403 会触发新的权限查询，之前的响应无法恢复过期的可编辑标签。失去读取权限时，页面会取消该电脑和空间中尚未完成的下载检查。下载返回 403 会立即清除该位置的旧内容，文件返回 404 则保留其他文档和权限。

`@deepseek-ai/dsh-client-ui-documents` 提供可选的 Cordis 服务 `ctx.userDocSave`（`SaveToDocumentsService`），并在每次保存时呈现 `SaveToDocumentsDialog` 以及位于 `shell.overlay` 的短暂 Toast 快捷跳转。用户每次点击均可编辑文件名，在个人空间与受管多电脑下已授权的可写项目空间间选择（只读项目默认落到个人空间并给出提示），选择或行内新建目标文件夹，并通过既有 `resumable-v1` 文档协议上传字节。消费方插件保持既有必填 `inject` 列表不变，通过 `observeUserDocSave(ctx)` 观察 `ctx.userDocSave`。

覆盖 P0、P1、P2 插件的远程 Web 适配统一将浏览器下载与 `ctx.userDocSave` 结合：`ui-plan` 增加复制 Markdown、下载 `.md` 与保存；`ui-workbench` 增加预览顶栏下载/保存、HTML 新标签页打开、Markdown 复制，以及文件浏览器行内下载/保存与上传；`ui-deliverables` 增加远程 `NativeOpenMenu` 动作、`ReviewTab` 文件下载/保存/统一 `.diff` 导出，以及 `ProducedFiles` 在文件树中定位；`ui-sidebar-files` 增加单文件下载/保存/复制相对路径与顶栏上传；`ui-primitives`（`ImageLightbox`）与 `ui-attachment` 增加缩放、图片下载与保存；`ui-conversation` 与 `ui-tool` 增加助手回复 Markdown 与已结束工具输出的下载/保存；`session-log-export` 通过 `addressRuntimeUrl` 路由多电脑 `dshRuntime` URL、增加客户端 Markdown 导出/保存与 ZIP 保存到我的文档（对不支持原始产物的 SQLite 后端继续保留 Host HTTP 501），并注册 `sidebar.workspaces.session.menu.item` 快捷入口；`ui-sidebar-terminal` 增加原生 xterm 可点击 `http(s)://` 链接并在标签菜单中提供复制/粘贴/导出/保存，保持终端画布整洁；`ui-remote-desktop` 增加 PNG 截图下载/保存与 noVNC 双向剪贴板同步；`timeline`、`ui-memory`、`ui-trajectory`、`session-inspector`、`ui-settings-general`、`ui-agent-preset`、`ui-plugin-manager`、`client-ui-read-aloud`、`client-ui-voice-input` 与 `client-ui-forge` 分别补齐报告/检查点导出、记忆 Markdown/JSON 导出、轨迹/检查器/设置/YAML/安装日志/补丁导出、带挂起 `AudioContext` 恢复的 WAV 编码以及非安全 HTTP 麦克风诊断提示。

`ui-sidebar-browser` 的远程 `localhost` 预览反代仍延后处理，等待独立的隔离预览域名与 TLS 边界方案。

## Alternatives considered

**不弹窗直接静默保存到个人文档根目录。** 一键盲存虽省去确认弹窗，但用户无法改名、选择共享项目空间或归类文件夹，在多项目部署下会迅速造成根目录杂乱；每次点击打开 `SaveToDocumentsDialog` 能保证显式选择空间与目录，并通过 Toast 快捷跳转到文档管理器。

**通过 Base64 RPC JSON 载荷传输工作区文件。** 复用 `workspaceFiles.readBytes` 执行下载或新增 Base64 上传 RPC 会在 JavaScript 中多份拷贝内存，并在大文件上触发 16 MiB 响应上限；独立的流式 `GET`/`HEAD /api/workspaceFiles.download` 与 `POST /api/workspaceFiles.upload` 路由复用 Session 与包含校验，同时直接流式传输字节。

**在 `session-log-export` 中由解析后的 SQLite 事件重建 Host ZIP 归档。** 在 Host 下载端点重构 JSONL 会破坏 [packages/host/apiproxy/README.zh.md](../../../../packages/host/apiproxy/README.zh.md) 中声明的逐字节 `readRaw` 原始产物契约；对 SQLite 后端保留 HTTP 501，并在客户端提供 Markdown 导出与保存到我的文档，既守住原始产物语义，又为 SQLite 与 Gateway 项目用户提供直接导出通道。

**由各业务插件直接导入 `ui-documents`。** 直接耦合 `ui-documents` 会破坏独立组合并违反客户端跨插件隔离边界；在 `packages/client/runtime` 声明 `ctx.userDocSave` 并通过 `observeUserDocSave(ctx)` 观察，使各插件保持解耦，并在未挂载 `ui-documents` 时自然隐藏保存入口。

## Consequences

远程浏览器会话无法再触发服务端宿主机本地打开动作，同时各主要产物界面均具备直接浏览器下载及支持空间、电脑与目录选择的「保存到我的文档」能力。未挂载 `ui-documents` 的部署仍可正常加载全部已适配插件，下载与复制功能完整可用，仅隐藏保存入口。启用了 `ui-sidebar-files` 或 `ui-workbench` 上传能力的 Host 部署在同一工作区路径包含与写权限策略下接收流式上传。
