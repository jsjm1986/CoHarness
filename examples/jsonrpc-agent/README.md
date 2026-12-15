# jsonrpc-agent

English | [中文](README.zh.md)

The unattended coding-agent composition for the Python SDK's bundled JSON-RPC runtime. It intentionally loads no terminal UI, console logger, approval UI, or user-questions tool because stdout belongs to the SDK protocol and turns are driven by the SDK.

The model-facing tools are:

- `bash`, foreground only
- `read`, `write`, and `edit`
- `subagent`, using one foreground in-process spawn provider
- `todo_write`

The runtime loads JSONL session persistence and automatic context compaction. The root session reports `max-tokens` in `turn/end` regardless of `maxTokensAsSuccess`. For local child sessions, the setting controls `subagent.finished.status` while `stopReason` remains `max-tokens`.

## Runtime environment

| Variable | Purpose |
|---|---|
| `DEEPSEEK_API_KEY` | Credential passed to the Anthropic-Messages-compatible host endpoint |
| `DEEPSEEK_BASE_URL` | Host endpoint used by `dsh-llm-deepseek` |
| `DSH_CWD` | Agent workspace for bash and filesystem tools |
| `DSH_CONTEXT_WINDOW` | Context capacity recorded for the `DSH_MODEL` catalog entry in the minimal variant |
| `DSH_MAX_TOKENS_AS_SUCCESS` | In `cordis.yml`, `true` (default) maps a token-limited child's status to `ok` and `false` maps it to `error`. `minimal.cordis.yml` fixes the setting at `false`. |
| `DSH_MODEL` | Default model used by `minimal.py`; `--model` takes precedence |
| `DSH_SESSION_ROOT` | JSONL session directory |
| `DSH_SYSTEM_PROMPT` | Deployment-provided coding persona |

The YAML files here describe standalone compositions. For the bundled SDK, select a `profile`, pass optional overlays as `patches`, and specify `dsh_home` or a nonempty `DSH_HOME`.

## Minimal variant

[`minimal.cordis.yml`](minimal.cordis.yml) is the complete standalone counterpart of the Web `minimal` preset. `DSH_SYSTEM_PROMPT` selects its system prompt, with `You are a helpful software engineer assistant.` as the fallback. It suppresses every system-prompt runtime-context contribution for fresh sessions and mounts no context-compaction plugin. Its model-facing tools are exactly:

- owner-scoped persistent `bash` on Linux/macOS, `pwsh` on Windows
- `str_replace_editor` with `view`, `create`, `str_replace`, and `insert`

It composes the local PTY, bare `fs-local` backend, danger-full-access policy for the persistent shell, and uncompressed JSONL persistence needed by the bundled runtime. `disabled: !!js` conditionals select the platform's shell dialect, so the Windows composition mounts the PowerShell tool instead of Bash. The persistent shell and absolute editor paths can modify any path available to the runtime process, so run this variant only against a disposable checkout or container.

[`minimal.py`](minimal.py) defaults to the bundled `sdk-minimal` profile. Its configuration differs from `minimal.cordis.yml`. See the [Python SDK tutorial](../../docs/user/guide/python-sdk.md) for the invocation and the [SDK reference](../../python/sdk/README.md) for runtime options.
