# DeepSeek Harness Python SDK

[English](README.md) | 中文

用于通过 stdio 上按行分隔的 JSON-RPC 驱动 DeepSeek Harness 的 Python 子进程 SDK。安装 `deepseek-harness-sdk` 时，会同时安装当前平台上版本完全相同的 `deepseek-harness-runtime-bin` wheel 包。

```sh
python -m pip install deepseek-harness-sdk
```

要通过 SDK 运行源码版 CoHarness，请按 [Python 贡献者工作流](../development.zh.md)从本仓库构建 wheel 包。

## 启动运行时

Python SDK 没有独立的应用入口。它以 `--profile sdk` 启动内置的 `dsh` CLI（命令行界面）；所选 profile 负责 JSON-RPC 服务器、agent（智能体）组合、凭据、持久化、工具和关闭流程。

```py
with DeepSeekHarness(dsh_home="./.harness") as harness:
    result = harness.run("Say hi.")
```

`DeepSeekHarness` 会保留其按需启动的运行时子进程，以便在多次调用之间复用。请像上例一样将其用作上下文管理器，或在使用完毕后显式调用 `close()`。

关闭时先请求 JSON-RPC shutdown，再关闭 stdin，允许运行时完成 EOF 清理后才发送终止信号。设置 `shutdown_timeout_seconds` 时，它分别限制 shutdown 确认与各次退出等待，包括强制终止后的退出确认。并发 close 调用串行执行清理。终止或退出确认失败会抛出异常，并保留原进程供后续 `close()` 重试；首次开始关闭后，持续拒绝新启动、请求和通知。

一个写入线程拥有 stdin 并保持帧顺序。`max_output_bytes` 同时限制排队与正在写入的输出；队列已满时拒绝准入。请求在排队前校验超时，等待响应不受原生管道写入阻塞。`notify()` 和 RPC 响应将帧加入队列；后续写入失败会终止传输消费者。关闭时将 EOF 排队，确认进程退出并等待写入线程结束；写入线程未结算时保留原进程供重试。通知过滤器可以关闭客户端，而不会等待自身读取线程。请求超时后，已准入请求的结果仍然未知；重试修改操作前，应先确认其实际效果。

SDK 使用内置的 `dsh` 可执行文件和 `sdk` 运行 profile。启动内置运行时时，`HarnessConfig.env["DSH_RUNTIME_MODE"]` 优先于父进程的同名变量，仅影响当前客户端。必须显式设置 `dsh_home` 或非空 `DSH_HOME`；SDK 不会隐式选择个人目录。通过 `profile` 和有序 `patches` 配置发行应用。所选 profile 必须提供 stdio JSON-RPC 及其必需服务。独立目录会移除继承的 `DSH_MANAGED_DATA_MANIFEST`，同目录启动则保留。需要把子进程数据登记到备份范围时，通过 `HarnessConfig.env` 显式指定其自己的清单；该字段叠加到继承的环境。

```py
from deepseek_harness import DeepSeekHarness

with DeepSeekHarness(
    dsh_home="/absolute/path/to/isolated-dsh-home",
    cwd="/absolute/path/to/workspace",
    provider="deepseek-official",
    model="deepseek-v4-flash",
    reasoning_effort="max",
    max_tokens=49_152,
) as harness:
    result = harness.run("Say hi.", session_id="example-001")

print(result.final_response)
```

`DeepSeekHarness` 延迟启动运行时，并在调用 `close()` 或退出上下文管理器前复用该进程。首次 profile 握手通过 `initialize_timeout_seconds` 使用独立的 30 秒默认上限；普通轮次在未设置 `request_timeout_seconds` 时仍不设上限。设置该参数后，`Session.run()` 对查询回执和完成通知使用同一个本地等待期限。超时会释放订阅和会话锁。超时信息包含保留的运行时诊断。`cwd` 是 agent workspace；`runtime_cwd` 独立选择子进程工作目录。两者都会在启动前转成绝对路径。`provider`、`model`、可选的 `reasoning_effort` 和可选的正整数 `max_tokens` 通过 JSON-RPC 初始化发送。子进程环境继承启动进程的环境；`base_url` 与 `api_key` 会显式覆盖其中的 `DEEPSEEK_BASE_URL` 与 `DEEPSEEK_API_KEY`。输入行、挂起请求、入站请求、通知和输出都受 `HarnessConfig` 限制；初始化、请求和关闭超时必须是 SDK 计时器范围内的正有限秒数。

要将运行时诊断与客户端对应起来，可将 `deepseek_harness.runtime` 日志级别设为 `INFO`。每行标准错误日志都带有运行时进程 ID。客户端也会保留最近的标准错误输出供故障排查。

`harness.resume_session(saved_session_id)` 恢复持久化历史，并返回可调用 `run()` 的 `Session`。请保存原会话 id，并沿用其 `dsh_home` 和工作区。恢复会保留存储的目录、修复最后一个被中断的轮次，且不发送新输入。会话缺失、不可读、不兼容或被占用时会抛出异常，不创建替代会话。`start_session(id)` 只打开惰性句柄，不会请求持久化恢复。此 API 不恢复 shell、浏览器或其他外部进程。

使用 `harness.resume_session(saved_session_id, {"permission_mode": "read-only"})` 可在恢复的工作运行前切换权限预设。省略该选项时保留原权限。指定 `profile="sdk-preset"` 可沿用[会话级智能体预设](../../packages/bundle/sdk-preset/README.zh.md)。

```py
with DeepSeekHarness(dsh_home="/absolute/path/to/saved-home") as harness:
    session = harness.resume_session(saved_session_id)
    result = session.run("Continue the task.")
```

## 自定义插件

持久自定义属于 `dsh` profile。使用运行时 wheel 包提供的 `dsh` 命令初始化随附的 SDK profile，并安装外部 bundle：

```sh
export DSH_HOME=/absolute/path/to/isolated-dsh-home
dsh --profile sdk --dump-default-config >/dev/null
dsh plugin --profile sdk add file:/absolute/path/to/my-plugin-bundle
```

`file:` 形式会把本地 bundle 安装到 profile 包树中，使其 peer import 可以到达内置安装后备。profile manifest（元数据清单）会记录已安装依赖与有序 bundle 层；`$DSH_HOME/profiles/sdk/cordis.patch.yml` 是持久用户 patch。只有管理外部包时，`dsh plugin` 才需要 `pnpm`。运行 SDK 不需要系统 Node.js。

对于单次调用的变更，可传入一个或多个 patch 文件。它们会转成绝对路径，并在 profile 层与 home patch 层之后按顺序传给 CLI：

```py
with DeepSeekHarness(
    dsh_home="/absolute/path/to/isolated-dsh-home",
    profile="sdk",
    patches=("/absolute/path/to/first.patch.yml", "/absolute/path/to/last.patch.yml"),
) as harness:
    result = harness.run("Make the requested code change.")
```

`profile` 可以选择另一个已存在的 profile，但该组合必须保留 `@deepseek-ai/dsh-sdk-app` 或另一个 `@deepseek-ai/dsh-sdk-jsonrpc-server` 配置项。配置错误会在 CLI 启动或 SDK 初始化时失败；不存在完整配置回退。`dsh_bin` 可以选择另一个 `dsh` 可执行程序，同时保持相同的 profile 语法。任意 argv 替换仅是内部 fake-runtime 测试适配器，不属于公开 API。

`provider` 选择指定 Cordis 组合所注册的提供方路由；`model` 是该适配器解析出的模型 ID。`reasoning_effort` 是该确切路由可选的非空适配器自有标识符；省略时保留模型自身的默认值。`max_tokens` 是一个可选的正整数，用于限制根 agent 及其进程内后代在每次请求中输出的 token 数量；省略该参数时，由提供方的默认行为决定输出上限。缺少适配器、模型不可用或推理强度不受支持时，初始化会在提示词运行前拒绝。压缩（compaction）摘要继续使用压缩插件单独配置的上限。内置默认组合注册 `deepseek-official`。自定义组合可以挂载 `llm-pi-ai`，在其中配置各提供方专属的凭据和端点，并选择 pi-ai 已安装 catalog 中存在的任意提供方／模型组合。

使用 `profile="sdk-minimal"` 选择独立的精简配置。由 `model` 参数指定运行时模型，也可以使用适配器建议目录之外的模型 ID。该配置包含按平台选择的持久 shell、本地执行、JSONL 会话、本地文件系统服务与工作目录控制。文件工具启用图片读取，关闭文本读取、写入和编辑。完整的 `sdk` 和 `web` 配置另提供更多工具、设置、托管凭据及遥测。

## 结果与通知

向 `harness.run`、`session.run` 或 `client.session_prompt` 传入 `time_zone="Asia/Singapore"`，可为本次提示指定 UTC 或 IANA 区域时区。省略时不发送时区，原生命令也不记录提示时区。

即使响应已经到达，通知回调抛出的异常也会传给调用方，包括回调抛出的 `queue.Empty`。

队列关闭或失败后，即使其他读取者或订阅的 `drain` 先取到了终止错误，已经在等待的读取者也会收到该错误。从标准错误保留的每行诊断信息都受 UTF-8 字节上限约束，末尾没有换行的最后一行也一样。

同一会话的运行请求跨线程串行执行。同步通知回调若对本线程正在运行的会话再次调用 `run()`，会引发 `RuntimeError`。回调可以运行其他会话，但目标会话忙碌时会等待。请求超时从获得会话锁后才开始计时，无法限制等待锁的时长。为避免回调相互等待，先将跨会话工作排队，等回调返回后再等待结果。SDK 会替换子进程标准错误中的无效 UTF-8 并继续读取诊断信息。标准输出仍要求有效的 UTF-8。

`Session.run()` 的活动区间从收到提示词已入队的 `agent/inbox/spliced` 通知时开始，到整个 agent 下一次进入空闲状态时结束，并返回 `RunResult(session_id, final_response, finish_reason, events, notifications)`。会话检查点策略决定已入队提示词何时落盘。`final_response` 是该区间内根会话最后提交的助手文本。`finish_reason` 是最后一个根会话 `turn/end` 的 `kind`，例如 `completed`、`max-tokens` 或 `error`；没有轮次结束时为 `None`。缺少字符串 `data.reason.kind` 的 `turn/end` 违反协议，并会抛出 `SdkProtocolError`。

所属后台任务会在根运行事件中发布 `job/registered` 与 `job/settled`，保留原始所有者、确切工具调用 id 与根调用 id。这些历史事实不会恢复实时控制；见[本地注册表生命周期](../../packages/jobs/jobs-local/README.zh.md#lifecycle)。

`HarnessClient` 会在每个子会话活动期间保留已发现的 subagent 谱系，在收到 `subagent.finished` 后释放对应边，并通过 `max_session_relationships`（默认 10000）独立限制活跃谱系。超限时通过 `TransportClosedError` 明确终止通知交付，不淘汰仍活跃的祖先。在 `Session.run()` 期间，`RunResult.notifications` 与 `on_notification` 按协议顺序接收根会话和已知后代的通知。`RunResult.events` 只包含根会话事件，因此后代输出不会替换根响应。底层 `session_prompt()` 会立即返回已排队消息的 id；绕过 `Session.run()` 的调用方自行负责后续活动边界。

底层通知订阅各自拥有有界队列。过滤器抛出异常时会移除该订阅，并将原异常交给下一次读取，即使队列已满；交付终止错误可能丢弃一条已排队通知。过滤器关闭自身订阅时，当前帧不会进入该队列；调用其他过滤器前会跳过已分离的订阅。其他订阅和 RPC 响应仍能继续处理。

所选 home 保存 profile、插件与每个 profile 自有的持久资源。完整 `sdk` profile 使用其中的凭据、设置与会话存储；`sdk-minimal` 只使用自己的 JSONL 会话存储。需要隔离这些资源时应使用新的 home；独立工作应使用新的会话 ID。同时复用 harness 与会话 ID 会延续持久对话和会话资源。

另见 [Python 教程](../../docs/user/guide/python-sdk.zh.md)、[可运行示例](examples/README.zh.md) 和 [运行时 wheel 包参考](../sdk-runtime/README.zh.md)。

`Session.get_working_directory()` 读取有效工作目录；`set_working_directory(path)` 修改目录并返回校验后的绝对路径。两者都可创建未知 Session，而不运行模型轮次。相对路径以该 Session 当前目录解析。起始目录元数据、权限与已有进程保持不变。底层客户端提供同名方法，并以 `session_id` 作为首个参数。
