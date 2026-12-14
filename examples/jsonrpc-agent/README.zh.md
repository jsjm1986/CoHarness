# jsonrpc-agent

[English](README.md) | 中文

面向 Python SDK 内置 JSON-RPC 运行时的无人值守编码 agent（智能体）组合。它有意不加载终端 UI、控制台日志记录器、批准界面或用户交互工具，因为 stdout 属于 SDK 协议，轮次由 SDK 驱动。

面向模型的工具为：

- `bash`，仅前台
- `read`、`write` 和 `edit`
- `subagent`，使用一个在进程内以前台方式运行的 spawn 提供方
- `todo_write`

运行时加载 JSONL 会话持久化和自动上下文压缩。无论 `maxTokensAsSuccess` 如何设置，根会话的 `turn/end` 都保留 `max-tokens` 原因。对本地子会话，该选项决定 `subagent.finished.status`，`stopReason` 仍为 `max-tokens`。

## 运行时环境

| 变量 | 用途 |
|---|---|
| `DEEPSEEK_API_KEY` | 传给 Anthropic Messages 兼容宿主端点的凭据 |
| `DEEPSEEK_BASE_URL` | `dsh-llm-deepseek` 使用的宿主端点 |
| `DSH_CWD` | bash 和文件系统工具使用的 agent workspace |
| `DSH_CONTEXT_WINDOW` | 极简变体中为 `DSH_MODEL` 目录项记录的上下文容量 |
| `DSH_MAX_TOKENS_AS_SUCCESS` | `cordis.yml` 中，子会话达到 token 上限时，`true`（默认）将状态映射为 `ok`，`false` 映射为 `error`。`minimal.cordis.yml` 固定为 `false`。 |
| `DSH_MODEL` | `minimal.py` 使用的默认模型；`--model` 优先 |
| `DSH_SESSION_ROOT` | JSONL 会话目录 |
| `DSH_SYSTEM_PROMPT` | 由部署提供的编码人格 |

此处的 YAML 文件描述独立组合。使用 SDK 内置运行时时，用 `profile` 选择配置，用 `patches` 传入可选覆盖层，并指定 `dsh_home` 或非空的 `DSH_HOME`。

## 极简变体

[`minimal.cordis.yml`](minimal.cordis.yml) 是 Web `minimal` preset 的完整独立版本。`DSH_SYSTEM_PROMPT` 选择它的系统提示词，未设置时使用 `You are a helpful software engineer assistant.`。它为新建会话抑制每个 system-prompt runtime-context 贡献，且不挂载上下文压缩插件。面向模型的工具严格只有：

- 所有者作用域内持久化的 `bash`（Linux/macOS），Windows 上为 `pwsh`
- 提供 `view`、`create`、`str_replace` 与 `insert` 的 `str_replace_editor`

它组合了内置运行时所需的本地 PTY、裸 `fs-local` 后端、供持久 shell 使用的 danger-full-access 策略，以及未压缩的 JSONL 持久化。`disabled: !!js` 条件选择平台的 shell 方言，因此 Windows 组合挂载 PowerShell 工具而非 Bash。持久 shell 和编辑器绝对路径可以修改运行时进程有权访问的任何路径，因此只能针对可丢弃的 checkout 或容器运行该变体。

[`minimal.py`](minimal.py) 默认使用内置的 `sdk-minimal` 配置，与 `minimal.cordis.yml` 的组合不同。[Python SDK 教程](../../docs/user/guide/python-sdk.zh.md)介绍调用方式，[SDK 参考](../../python/sdk/README.zh.md)介绍运行时选项。
