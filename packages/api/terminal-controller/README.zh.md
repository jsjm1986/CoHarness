---
description: "用户交互式终端：执行环境默认 shell、有界屏幕恢复和类型化 Remote 控制。"
kind: "package-reference"
---

# @deepseek-ai/dsh-api-terminal-controller

[English](README.md) | 中文

待处理授权、分配及保留中的终端会阻止空闲会话清理。终端创建在授权后复核删除预留，因此已提交表单不能向正在删除的会话分配 shell。

## 概述

从 Web 侧栏在会话工作区打开执行环境的默认 shell。重新连接已有进程，并关闭 provider 管理的完整进程范围。终端输出不进入 Agent 对话记录。保留终端会占用进程和有界屏幕缓存。

可选智能体 PTY 操作会对每次列表、输出、输入和交还请求复核当前会话授权。操作人身份由授权服务提供。这些操作不会将浏览器创建的用户终端交给智能体。账号变化时客户端清除控制界面，输入结果不明确时不会重发。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

绑定 SSH 的 Session 通过其 standing 执行 realm 发现 shell 并分配 PTY。缺少远端 subprocess 提供方时操作失败，不会回退到 Host 的本机进程环境。

Client 插件在组装尚未提供 `remote.terminal` 命名空间时挂载其生成的副本，并在卸载时释放自己挂载的命名空间。共享 Remote 组装不挂载第二份副本。

Web bundle 挂载此包以及 subprocess 提供者、sandbox policy 和 Typert Gateway。`workingDirectory` 服务在不执行文件系统 I/O 的情况下提供 Session 记录的当前目录。`remote.terminal` 暴露 `environment`、`shells`、`list`、`create`、`retain`、`follow`、`write`、`resize`、`rename` 和 `close`；普通操作均按 Session 和创建者身份隔离。Gateway 个人工作区需要用户资格；项目还需要项目授权及可写成员身份。资格变化会立即撤销保留的授权。同一个所有者收到并发清理请求时，所有请求等待同一次进程清理。控制器卸载会取消等待中的授权，并等待已接纳的创建任务结束后再释放终端所有者。清单直接读取 Host 保留的终端，因此查看离线 Session 不会激活 Agent，也不会产生恢复错误。

Shell 探测结果首先列出执行环境声明的默认 shell。仅当 provider 未声明默认值时，才在 POSIX 使用 `/bin/sh`，在 Windows 使用 `cmd.exe`。可选的 `shell` profile 通过可执行路径 `path`、显示名称 `name` 和参数 `args`（默认 `[]`）覆盖这一选择。选择器还会通过执行 provider 探测 `shellCandidates`，并省略确定未找到的候选。同一可执行文件名（不区分大小写，忽略 `.exe`）只列出最早的一项，因为 PATH 查找可能经由其他目录找到默认 shell，例如 merged-`/usr` 系统上 `/bin/bash` 对应的 `/usr/bin/bash`。创建请求接受探测返回的 `shellPath` 并再次验证；解析或传输失败会直接报告，不启动其他 shell。环境查询只返回工作目录和限制，不解析 shell，因此默认 shell 不可用时仍可重新连接已有进程。POSIX 自动 profile 以交互模式启动，PowerShell 使用 `-NoLogo`，补全和启动配置仍由 shell 提供。初始目录来自 Session 记录的当前工作目录。用户终端使用执行环境中系统用户的权限，独立于 Agent 的沙箱模式和审批策略。操作系统和容器的限制仍然生效；DSH 不提升用户权限。Subprocess provider 继续清除环境中的凭据变量。

| 配置 | 默认值 | 含义 |
|---|---|---|
| `shell` | 省略 | 使用执行环境默认 shell，或指定一个 profile |
| `shellCandidates` | `zsh`、`bash`、`fish`、`pwsh`、`powershell`、`cmd` | 已安装时供用户选择的额外可执行名称或路径 |
| `maxTerminals` | `8` | 每个 Session 保留的终端和创建请求上限 |
| `maxCols`、`maxRows` | `500`、`200` | PTY 最大尺寸 |
| `scrollback` | `1000` | 屏幕历史行数 |
| `maxBufferedBytes` | `2097152` | 单个订阅者的输出排队上限 |
| `maxInputBytes` | `65536` | 单次输入请求的字节上限 |
| `disposeGraceMs` | `1000` | provider 终止宽限期，单位毫秒 |
| `unattendedTimeoutMs` | `7200000` | 无窗口持有且持续确认空闲后开始清理的时长；`0` 禁用自动回收 |
| `activityPollIntervalMs` | `30000` | 无窗口持有时的活动观察间隔 |
| `cleanupRetryMs` | `60000` | 清理失败后的重试间隔 |

任何已连接窗口中的打开标签页都会持有其终端，包括隐藏标签和非当前 Session。最后一个持有关系消失后，只有明确确认空闲的时间才计入回收期限。运行中、停止、等待输入和后台执行的任务都会受到保护；活动状态未知时清除空闲截止时间。任务完成后重新给予完整宽限期。Host 使用单调时钟，在清理前重新检查持有关系和当前活动；观察间隔超过轮询周期的两倍时丢弃旧证据。时间字段使用毫秒和安全整数，轮询及重试间隔必须为正数。

管理员通过 `/admin` 管理用户/项目资格，列出或关闭当前节点上的进程。这些操作仅暴露 Session、创建者、终端身份和进程状态，不暴露屏幕内容，也不允许输入。关闭要求已审阅的节点和 runtime 代次，等待清理并报告可重试的失败。参见[私有终端归属](../../../.agents/notes/implemented/architecture/2026-09-23-private-user-terminals.zh.md)。

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节</summary>

Host 使用 `ctx.subprocess.spawnTerminal` 并设置 `TERM=xterm-256color`，不会启动桌面终端应用。流式 UTF-8 解码保留跨块字符和开头的 BOM，并在 EOF 替换未完整结束的字节。一元控制经过 Gateway，`follow` 使用独立、有界的 NDJSON Remote 响应，交互输入（`write` 与 `resize`）优先通过 `ctx.connection.ws.handle(...)` 注册的持久化 `/api/terminal/input` 文本 WebSocket 通道传输。浏览器通过带 Runtime 归属的 Session 键选择目标，并向该 Runtime 发送原始 Session ID。升级准入将精确的 `(sessionId, terminalId, attachmentId)` 坐标与存活的 `follow()` 连接核对，并通过 `userTerminalAuthorization.verifyUpgradeCreator` 确认创建者身份；权限撤销以 `1008` 关闭 socket，连接结束使用 `1000`。销毁控制器时，先停止接收输入，等待已受理的帧结束，再清理终端。每帧返回带序号的 `ack` 或序列化 `RemoteError`；浏览器实施有界确认超时（默认 `15000` ms），在通道不可用时透明回退至 HTTP `write`/`resize`，在途断开时不重复发送非幂等输入，并在连接仍可写时按有界延迟重连 WebSocket。`follow` 每项输出重新核验保留的创建者授权；业务拒绝结束流，不会以另一身份重连。无界面的 xterm 及其序列化器在先前输出完成后生成初始屏幕，后续帧使用单调递增的输出序号。慢消费者明确失败；新连接恢复当前屏幕。

最新连接持有输入和尺寸控制权。同一连接连续产生且尚未发送的尺寸变更只发送最后一个尺寸。按键与前后尺寸变更的顺序保持一致。断开连接只释放输入权，不结束进程。显式关闭等待进程清理和最后输出；清理失败时保留资源以便重试。Session 记住已关闭的标识并拒绝迟到或重复的创建请求，包括关闭到达时仍在进行的创建。新终端使用新标识。取消创建且清理失败时，已分配的进程仍有所有者。Session owner 和 controller 卸载也会终止所拥有的进程。改变 Session 的沙箱模式时，用户终端继续以原有权限运行。控制权转移或进程退出后被拒绝的输入和尺寸请求保留输出连接并禁用输入，不重发被拒绝的输入。输入通道在一批输入发出后、确认前关闭时，当前视图记录送达未确认。该批输入不会重发，持有控制权的连接仍可继续输入。

Client 在分配前，将每个 Session/content 到终端的关联写入自己的 `dsh.terminal.binding.v2.*` localStorage 键。记录包含经过核验的账号、runtime 和 Session；忽略没有归属信息的旧记录。账号变化和明确撤权清空活动屏幕模型。Content 身份全局唯一，布局内的 tab id 仅标识当前视图。独立记录的写入和删除保留其他窗口的关联。恢复视图复用原身份；侧栏终端提供者先恢复视图，再查询尚无视图的 Host 终端。新视图记录待创建状态，直到 Host 确认分配。恢复待创建视图时，用户可要求沿用原身份继续创建。已确认的目标或没有待创建标记的旧关联缺失时，用户需明确选择替换。明确关闭先保存清理请求，再删除关联。Host 提供当前进程元数据和屏幕内容，浏览器不持久保存它们。Client 模型在浏览器模拟器处理输出后确认屏幕写入，串行发送输入并忽略陈旧连接响应。同一连接相邻的未发送输入共用一次请求；尺寸调整和连接变化会结束该批次。已配置的 UTF-8 输入上限覆盖排队及在途数据，被拒绝的批次不会重发。Client 错误使用本地化键。插件卸载等待活动和已经分离的输出流结束，但不关闭 Host 进程。

独立的 `retain(sessionId, id, signal)` Remote 流确认窗口持有关系，不激活 Agent、发送屏幕输出、转移输入权或创建进程。终端 provider 提供侧栏的完整打开标签清单，Client 将其与自己保存的身份取交集。同一窗口中的重复 occurrence 共用一个持有流；孤立的旧关联不会保活任何终端。恢复输出连接前必须等待当前持有关系确认。传输取消只释放对应的物理流代次；插件卸载等待全部持有流结束。清理失败时保留所有权并重试，不重新接受连接，也不重新计算空闲宽限期。

新视图自动启动终端，使用明确选择的 shell 或记住的可用 shell，并将默认 shell 发现与环境、终端清单查询并行执行以在冷启动时省去一次往返。最近选择的 shell 路径保存在按账号/runtime/Session 隔离的 `dsh.terminal.shell.v2.*` localStorage 键中。默认启动通过 Host 发现核验保存路径；不存在时回到当前默认值。引导页在打开标签前保存选择，每个新标签保留自己的路径和分配身份。存储失败不阻止启动。恢复已有终端不读取此偏好，也不重新发现 shell。改名失败会设置 `renameFailed` 并保留连接状态。Host 明确报告失去控制权、无权访问或终端不可用时，仍按原状态处理。只有最新的改名请求能更新显示标题或报告一般改名错误。访问与控制错误仍遵循终端原有规则。

关闭操作先保存未完成的清理请求，再释放标签，并在后台等待 Host 清理。失败显示可重试通知。每个请求保留原始私有地址及终端 ID 的 localStorage 键，清理成功或收到确定的 `session/not-found` 后删除；启动时重试保存的请求。传输失败保留请求。清理请求独立于标签关联和侧栏布局持久化。浏览器存储不可用时，清理仍可在内存中进行，但刷新后无法恢复。

</details>

<a id="further-exploration"></a>
## 延伸阅读

- [Subprocess](../../subprocess/subprocess/README.zh.md)
- [Right Sidebar](../../client/ui-sidebar-right/README.zh.md)
- [用户终端权限](../../../.agents/notes/implemented/architecture/2026-09-16-user-terminal-permissions.zh.md)
- [Web terminal decision](../../../.agents/notes/implemented/feature/2026-09-09-web-sidebar-terminal.zh.md)

<a id="model-experience"></a>
## 模型体验

无；此包只处理用户交互式终端，不向模型请求添加内容。

#### KV 缓存影响

无；终端输出只在浏览器与 Host 之间传输。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 浏览器刷新保留进程和屏幕；Host 或 Session owner 卸载不保留。不提供持久终端恢复或自动重启 shell。 已退出的终端仍计入 `maxTerminals`；关闭不用的标签页可释放其屏幕和名额。

终端控制器在会话所有者的生命周期内保留已关闭的 ID。`maxTerminalIds` 限制每个所有者可使用的不同 ID 数，默认 8,192。达到上限后仍可关闭已有终端。
- 原生 PTY 可用性和进程树清理保证由 subprocess provider 决定。找到可执行文件并不保证 PTY 分配成功。
- 自动回收依赖 provider [支持的 shell 活动观察](../../subprocess/subprocess-local/README.zh.md#running-terminal-sessions)。不支持的 shell、自定义启动参数和不确定的进程观察可能让资源一直保留到明确关闭或 owner 卸载。运行中的命令没有强制最长执行时间。
- 屏幕恢复只保留有界历史，不保留完整记录。同一时刻只有一个连接可输入或调整尺寸。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护说明</summary>

无。

</details>
