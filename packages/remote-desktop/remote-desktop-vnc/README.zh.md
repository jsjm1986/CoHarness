---
description: "ctx.remoteDesktop 的 VNC/RFB Provider——JSONL 授权存储、同意覆盖的 resolve → confirm → attach → serveStream 流、仅追加审计日志，以及在 view-only 附件上丢弃输入帧的 RFB 泵"
kind: "package-reference"
---

# @deepseek-ai/dsh-remote-desktop-vnc

[English](README.md) | 中文

**`VncRemoteDesktop`** 在 RFB 协议上实现 `ctx.remoteDesktop`：将管理员授权存入 JSONL 文件，强制执行 `resolve → attach → serveStream`，并把每个升级后的 socket 泵到配置的 VNC 端点。`view` 附件把客户端→服务端字节经 `RfbClientFilter` 过滤，按键、指针与剪贴板帧在 Provider 内部被丢弃。

## 概述

当 harness 需要向运行 VNC 服务端的机器（macOS 屏幕共享、UltraVNC、KasmVNC、x11vnc）提供人类远程桌面访问时安装本 Provider。管理员通过服务的 `grant`/`revoke`/`setLevel` 管理授权；用户每授权集 `confirm` 一次，随后 `attach` 并用一次性 token 打开返回的流路径。

## 目录

- [配置](#configuration)
- [附件流程](#attachment-flow)
- [托管凭据](#managed-credentials)
- [view-only 强制](#view-only-enforcement)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

<a id="configuration"></a>
## 配置

初始化由 Cordis 服务生命周期管理。只有授权存储、审计日志及已配置的端点文件全部加载成功后，提供方才可用；权限和解析失败保留为启动错误。不需要 VNC 服务时应明确禁用插件条目。本地图形会话检测不会禁用已配置的外部端点。

| 字段 | 语义 |
|---|---|
| `endpoints` | `{ nodeId, desktop?, host, port, username?, passwordRef? }` 行；重复目标键在装载时报错。`passwordRef` 绑定凭据存储引用（见[托管凭据](#managed-credentials)）；`username` 是密码认证服务端所需的登录名。 |
| `endpointsFile` | 由部署管理面维护的 `{endpoints: [...]}` JSON 文件；设置后取代内联列表并随变更重载。损坏写入在每次调用时持续报错，直至有效文件落地。 |
| `grantsFile` | JSONL 授权存储路径，每次变更原子重写，外部写入者替换文件时重载；`':memory:'` 选择易失存储。损坏行响亮失败，最后一份完好行继续生效。 |
| `recordingDir` | 接收带 `recording` 标志授权的 `<sessionId>.rfb` 原始流捕获的目录；为空则禁用，带标志的 `serveStream` 失败。 |
| `streamPath` | 流挂载提供的路径名；客户端追加 `?token=`；默认 `/api/remote-desktop/stream`。 |
| `attachTokenTtlMs` | attach token 有效期窗口；默认 `60000`。 |
| `auditFile` | 仅追加 JSONL 审计路径；`':memory:'` 选择易失窗口。 |
| `auditCapacity` | `audit()` 查询保留并从文件尾部重载的审计事件数；默认 `1024`。 |
| `probeTimeoutMs` | `status` 端点探测超时；默认 `3000`。 |
| `gatewayStore` | 通过本机 Gateway 读取端点和授权并保存审计。Systemd 启动配置启用此选项并注入 `gatewayRuntime`，默认 `false`。 |
| `gatewayAuthentication` | 由本机 Gateway 解析 `passwordRef` 并完成认证。Gateway 启动配置启用此选项并注入 `gatewayRuntime`。独立配置默认 `false`。 |
| `gatewayStoreTimeoutMs` | 单次 Gateway 存储请求的期限，单位为毫秒，默认 `10000`。 |

提供方卸载时拒绝新操作，取消待连接令牌、拨号和握手，并等待所属流、录制及已排队的审计追加结束。取消后才返回的连接会先关闭，不会启动 RFB 转发。卸载前已准入的授权写入继续遵守原有提交与审计规则。RFB 传输在录制准备和握手期间持续处理连接错误。必需录制在转发前打开，向浏览器交付数据受录制写入进度约束。

启用 `gatewayStore` 的 Systemd Runtime 经本机 Gateway 鉴权后读取端点和授权。Gateway 独占私有审计文件，并绑定到部署配置的组织。新记录归属当前账号 ID，该组织的管理员还可查看没有账号 ID 的旧记录。连接关闭时按同一 Runtime 代次记录原连接的断开，包含 Runtime 卸载期间。需录制时使用该 Runtime 的 `$DSH_HOME/remote-desktop/recordings`。

<a id="attachment-flow"></a>
## 附件流程

授权到期或低于连接所需级别时，提供方断开现有流。存在活动附件时，`grantRefreshIntervalMs` 限定检查外部授权文件变更的间隔，默认 1,000 毫秒。在 POSIX 上，新建审计和录制文件仅服务账户可访问。

`confirm` 解析调用者授权，记录覆盖已解析授权集、达到请求级别的同意（一条 `consent` 审计事件），并返回 spec 让调用者获知录制标志。随后 `attach` 再次解析，要求存在覆盖同意（否则 `REMOTE_DESKTOP_CONSENT_REQUIRED`——授权集中新增授权、级别提升或重启都需重新 `confirm`），铸造一次性品牌化 token，返回 `{ path, token }`。传输挂载在 `path` 升级客户端 socket 并调用 `serveStream(token, socket)`；Provider 恰好消费一次 token，拨号到配置端点，泵至任一侧关闭。`detach` 与泵拆除共用一条提交路径，记录 `detach` 审计事件并发出 `remote-desktop/attached`。已消费的 token 在任何泵前失败（端点缺失、拨号不可达、录制器无法打开）时拆除其会话；未消费的 token 在 `attachTokenTtlMs` 后过期并进入同一条 detach 路径。`revoke` 与 `setLevel` 按剩余授权重估每个存活会话：已解析级别不再被授权的会话被拆除并记录审计。

授权变更仅在完整候选文件原子替换成功后才发布到内存授权集。写入失败时，最后一次已提交的授权继续生效，失败变更也不会进入后续写入。变更与重载在同一存储实例内串行化。持久变更还会取得共享本地写锁、重读当前行，保留独立写入者的撤销与授权。文件缓存修订包含设备、inode、大小和纳秒级修改／变更时间，所以保留 mtime 的替换仍然可见。协作 Gateway 写入者使用同一把 `grants.jsonl` 锁；不支持不同主机或 PID 命名空间共享该路径。

<a id="managed-credentials"></a>
## 托管凭据

Gateway 管理的运行时在用户连接带 `passwordRef` 的端点时申请一次性回环票据。Gateway 签发和消费票据时均核验当前运行时、账号和授权，并逐流从自己的凭据库解析密码。运行时接收已认证的 RFB 对端，核验用户同意，执行授权撤销，并管理授权要求的录制。

独立 Provider 逐流经自身的 `ctx.credentials` 解析 `passwordRef`。两种 Provider 均向浏览器提供托管连接的 `None` 安全类型。Apple Remote Desktop 认证（安全类型 30）的登录名由 `username` 提供，且要求 `passwordRef`。安全类型不支持或凭据引用缺失时返回 `REMOTE_DESKTOP_TRANSPORT`。独立 Provider 遇到认证拒绝时返回 `REMOTE_DESKTOP_FORBIDDEN`。

<a id="view-only-enforcement"></a>
## view-only 强制

提供方根据两端协商的版本和认证方式决定握手字段。只读附件支持 RFB 3.3、3.7 和 3.8 中已实现的认证方式。收到 ServerInit 后，过滤器转发显示请求，并按协议上限分段丢弃输入。只读路径从 SetEncodings 中移除 Fence、Continuous Updates 和 Extended Clipboard，服务端因此不会协商需要超出显示策略的客户端回复的扩展。

遇到不支持的认证方式、无效帧格式或字段超限时，提供方关闭该流。

消息编号遵循 [RFC 6143 §7.5](https://www.rfc-editor.org/rfc/rfc6143.html#section-7.5)：放行 `SetPixelFormat`（0）、`SetEncodings`（2）与 `FramebufferUpdateRequest`（3）；丢弃 `KeyEvent`（4）、`PointerEvent`（5）与 `ClientCutText`（6）。任意 socket 分块边界都保持相同的帧分类。

**运行时不变量：** 未发布配套入口。授权、会话与审计的真相存于能力层的存储与日志；provider 只持有逐连接传输状态，已在 `tests/` 中直接验证。

<a id="model-experience"></a>
## 模型体验

无：provider 传输人类的屏幕与输入帧；其中任何内容都不进入提示、工具 schema 或模型结果。

#### KV Cache 影响

无；provider 不贡献任何模型请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延后工作

- view-only 过滤器可成帧 `None` 与 `VNC authentication` 安全类型；其余类型（Tight、VeNCrypt、Apple DH）在 `control` 附件下可通，但拒绝 `view` 附件。
- 托管认证支持 `None` 与 Apple Remote Desktop（30）；仅提供密码式 VNC 认证（2）的服务端无法使用 `passwordRef`——运行时加密不含 DES——只能保持非托管的交互输入。
- 同意是内存态：重启后每个授权集需一次新的 `confirm`；`auditFile` 使审计轨迹本身持久。
- 录制捕获原始 RFB 流；回放/转码不在范围内。
- 端点可达性经由受保护的 `dial` 缝；将其接入 remote-session 反向隧道是后续集成工作。
- 受管 Systemd Runtime 使用 `gatewayStore`，其他生产配置使用 `grantsFile` 保存授权。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

泵在 Node 流 pause/resume 之外无额外背压语义；服务端→客户端流量占主导且按设计不过滤。

</details>
