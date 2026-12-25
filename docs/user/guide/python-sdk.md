# Get started with the Python SDK

English | [中文](python-sdk.zh.md)

This tutorial is the programmatic alternative to the Web UI. It installs the published Python SDK, runs a checked-in agent composition, and shows how to call the same API from your own program.

## Prerequisites

- Python 3.10 or newer
- Git
- Linux x64, Linux arm64, macOS 15 or newer on arm64, or Windows x64
- A DeepSeek-compatible API endpoint and credential
- An isolated workspace that the agent may modify

## Install the SDK

Clone the repository for its runnable example, create a virtual environment, and install the SDK with its same-version bundled runtime:

```sh
git clone https://github.com/jsjm1986/CoHarness.git
cd CoHarness
python -m venv .venv
. .venv/bin/activate
python -m pip install deepseek-harness-sdk
```

To run CoHarness from source through the SDK, build the wheels from this repository with the [Python contributor workflows](../../../python/development.md).

The installed runtime needs no system Node.js. Repository contributors who need to build the runtime or wheels from source should use the [Python contributor workflows](../../../python/development.md).

## Run the checked-in example

Set the credential in the environment. Set `DEEPSEEK_BASE_URL` as well when the model is served by an OpenAI-compatible proxy rather than the default DeepSeek endpoint.

```sh
export DEEPSEEK_API_KEY=sk-your-key-here
# export DEEPSEEK_BASE_URL=http://127.0.0.1:8000/v1
# export DSH_MODEL=deepseek-v4-flash
# export DSH_SYSTEM_PROMPT='You are a helpful software engineer assistant.'
```

Choose a separate workspace and data directory for this task.

```sh
python examples/jsonrpc-agent/minimal.py \
  --workspace /absolute/path/to/workspace \
  --dsh-home /absolute/path/to/dsh-home \
  --session-id example-001 \
  "Inspect the repository and fix the failing tests."
```

The script prints the final assistant response. The default `sdk-minimal` profile writes session logs to the `sessions` subdirectory of the specified home.

## Use the SDK in your own program

The checked-in example is a thin wrapper around this SDK call:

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

`DeepSeekHarness` starts the bundled runtime lazily and reuses it until the context manager exits. Reusing the same harness and session id preserves the session-owned Bash process, including its working directory, exported variables, and shell functions. Use a fresh session id for an independent task; reuse an id only when the next call should continue the same durable conversation.

## Understand the example composition

| Property | Value |
|---|---|
| System prompt | `DSH_SYSTEM_PROMPT`, falling back to `You are a helpful software engineer assistant.` |
| Model | `--model`, then `DSH_MODEL`, then `deepseek-v4-flash` |
| Persistent shell | `pwsh` on Windows and `bash` elsewhere, with a default timeout of 300 seconds |
| Session persistence | Uncompressed JSONL under `$DSH_HOME/sessions` |

Select the base configuration with `profile`. Pass one `--patch` per overlay in order, or supply the same paths as the Python `patches` tuple. Use an empty tuple for no invocation patches.

## Choose workspace and session IDs

`cwd` selects the workspace. Set `dsh_home` explicitly or provide a nonempty `DSH_HOME`. Use a fresh session ID for each independent task and reuse it to continue a conversation.

The `sdk-minimal` profile uses `danger-full-access`. Its persistent shell can modify any path accessible to the runtime process. Use a disposable checkout or container.

The [Python SDK reference](../../../python/sdk/README.md) covers configuration and runtime lifecycle. The [Cordis primer](../../cordis-primer.md) covers composition syntax.

<a id="opt-in-to-str_replace_editor"></a>
## Opt in to `str_replace_editor`

The `sdk-minimal` profile already provides a local filesystem service. To enable `str_replace_editor`, save the following configuration as `editor.patch.yml`. It adds only the editor.

```yaml
- insert:
    - id: tool-str-replace-editor
      name: '@deepseek-ai/dsh-tool-str-replace-editor'
```

Apply it with `dsh --profile sdk-minimal --patch /absolute/path/to/editor.patch.yml`, or put the patch at `$DSH_HOME/profiles/sdk-minimal/cordis.patch.yml` for persistent configuration. On the next runtime launch, model requests include `str_replace_editor` beside the persistent shell. The local filesystem provider resolves relative paths against the runtime working directory and, like the minimal shell, does not confine access to that directory. The same patch uses the existing filesystem service and policies in the standard `sdk` profile.
