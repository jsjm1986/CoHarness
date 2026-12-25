# Python SDK 快速上手

[English](python-sdk.md) | 中文

本教程介绍 Web UI 之外的程序化使用方式：安装已发布的 Python SDK、运行仓库内置的 agent（智能体）组合，并在自己的程序中调用同一套 API。

## 前置要求

- Python 3.10 或更高版本
- Git
- Linux x64、Linux arm64、macOS 15 或更高版本的 arm64，或 Windows x64
- DeepSeek 兼容的 API 端点与凭据
- agent 可以修改的隔离 workspace

## 安装 SDK

克隆仓库以使用其中的可运行示例，创建虚拟环境，并安装 SDK 及其同版本内置运行时：

```sh
git clone https://github.com/jsjm1986/CoHarness.git
cd CoHarness
python -m venv .venv
. .venv/bin/activate
python -m pip install deepseek-harness-sdk
```

要通过 SDK 运行源码版 CoHarness，请按 [Python 贡献者工作流](../../../python/development.zh.md)从本仓库构建 wheel 包。

安装后的运行时不需要系统提供 Node.js。需要从源码构建运行时或 wheel 包的仓库贡献者应使用 [Python 贡献者工作流](../../../python/development.zh.md)。

## 运行仓库内置示例

请在环境中设置凭据。如果模型不是由默认 DeepSeek 端点提供，而是通过 OpenAI 兼容代理提供，还需要设置 `DEEPSEEK_BASE_URL`。

```sh
export DEEPSEEK_API_KEY=sk-your-key-here
# export DEEPSEEK_BASE_URL=http://127.0.0.1:8000/v1
# export DSH_MODEL=deepseek-v4-flash
# export DSH_SYSTEM_PROMPT='You are a helpful software engineer assistant.'
```

为本次任务指定独立的工作区和数据目录。

```sh
python examples/jsonrpc-agent/minimal.py \
  --workspace /absolute/path/to/workspace \
  --dsh-home /absolute/path/to/dsh-home \
  --session-id example-001 \
  "Inspect the repository and fix the failing tests."
```

脚本输出助手的最终回复。默认的 `sdk-minimal` 配置将会话日志写到指定数据目录的 `sessions` 子目录。

## 在自己的程序中使用 SDK

仓库内置示例是以下 SDK 调用的轻量包装：

```python
from pathlib import Path

from deepseek_harness import DeepSeekHarness

workspace = Path("/absolute/path/to/workspace").resolve()
home = Path("/absolute/path/to/dsh-home").resolve()

with DeepSeekHarness(
    provider="deepseek-official",
    model="deepseek-v4-flash",
    max_tokens=49_152,
    cwd=str(workspace),
    profile="sdk-minimal",
    dsh_home=str(home),
    patches=(),
) as harness:
    result = harness.run(
        "Inspect the repository and fix the failing tests.",
        session_id="example-001",
    )

print(result.final_response)
```

`DeepSeekHarness` 会延迟启动内置运行时，并持续复用，直至退出上下文管理器。复用同一个 harness 与 session id 会保留该会话拥有的 Bash 进程，包括其工作目录、已导出的变量与 shell 函数。独立任务应使用新的 session id；只有下一次调用需要延续同一段持久化对话时，才复用原有 id。

## 了解示例组合

| 属性 | 值 |
|---|---|
| 系统提示词 | `DSH_SYSTEM_PROMPT`，未设置时使用 `You are a helpful software engineer assistant.` |
| 模型 | 优先使用 `--model`，其次为 `DSH_MODEL`，默认使用 `deepseek-v4-flash` |
| 持久 shell | Windows 使用 `pwsh`，其他平台使用 `bash`，默认超时 300 秒 |
| 会话持久化 | `$DSH_HOME/sessions` 下未压缩的 JSONL |

用 `profile` 选择基础配置。可按顺序重复传入 `--patch`，对应 Python 的 `patches` 路径元组。未指定补丁时使用空元组。

## 选择 workspace 与 session id

`cwd` 指定工作区。显式设置 `dsh_home` 或提供非空的 `DSH_HOME`。独立任务使用新的会话 ID，继续已有对话时复用原 ID。

`sdk-minimal` 使用 `danger-full-access`。持久 shell 可以修改运行时进程有权访问的路径，请只在可丢弃的检出目录或容器中运行。

[Python SDK 参考](../../../python/sdk/README.zh.md)介绍配置与运行时生命周期。[Cordis 入门](../../cordis-primer.zh.md)介绍配置语法。

<a id="opt-in-to-str_replace_editor"></a>
## 选择启用 `str_replace_editor`

`sdk-minimal` 已提供本地文件系统服务。要启用 `str_replace_editor`，请将以下配置保存为 `editor.patch.yml`。补丁仅添加编辑器。

```yaml
- insert:
    - id: tool-str-replace-editor
      name: '@deepseek-ai/dsh-tool-str-replace-editor'
```

通过 `dsh --profile sdk-minimal --patch /absolute/path/to/editor.patch.yml` 应用，或将该 patch 放到 `$DSH_HOME/profiles/sdk-minimal/cordis.patch.yml` 作为持久配置。下次启动运行时后，模型请求会在持久 shell 之外附带 `str_replace_editor`。本地文件系统 provider 以运行时工作目录解析相对路径，与 minimal shell 一样不会把访问限制在该目录内。同一补丁在标准 `sdk` 配置下也会复用已有的文件系统服务与策略。
