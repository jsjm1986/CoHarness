# DeepSeek Harness Python SDK

English | [中文](README.zh.md)

Python subprocess SDK for driving DeepSeek Harness over newline-delimited JSON-RPC on stdio. Install `deepseek-harness-sdk`; it installs the exact same-version `deepseek-harness-runtime-bin` wheel for the current platform.

```sh
python -m pip install deepseek-harness-sdk
```

To run CoHarness from source through the SDK, build the wheels from this repository with the [Python contributor workflows](../development.md).

## Start a runtime

The Python SDK has no separate application entrypoint. It launches the bundled `dsh` CLI with `--profile sdk`; the selected profile owns the JSON-RPC server, agent composition, credentials, persistence, tools, and shutdown behavior.

```py
with DeepSeekHarness(dsh_home="./.harness") as harness:
    result = harness.run("Say hi.")
```

`DeepSeekHarness` keeps its lazily started runtime subprocess for reuse across calls. Use it as a context manager, as above, or call `close()` explicitly when finished.

Closing requests JSON-RPC shutdown, closes stdin, and allows the runtime to finish EOF cleanup before sending a termination signal. When set, `shutdown_timeout_seconds` bounds each shutdown acknowledgement and exit wait, including confirmation after forced termination. Concurrent close calls serialize cleanup. Failed termination or exit confirmation raises and retains the original process for another `close()` attempt; new launches, requests and notifications remain refused after the first close begins.

One writer thread owns stdin and preserves frame order. `max_output_bytes` limits queued and active output together; a full queue rejects admission. Requests validate their timeout before queuing, and waiting for a response never blocks on native pipe writes. `notify()` and RPC responses enqueue frames; a later write failure terminates transport consumers. Closing queues EOF, confirms process exit and joins the writer; failed writer settlement retains the original process for retry. A notification filter can close its client without joining its own reader thread. A timeout leaves an admitted request's outcome unknown; verify its effect before retrying a mutation.

The SDK launches the bundled `dsh` executable with the `sdk` runtime profile. For bundled launches, `HarnessConfig.env["DSH_RUNTIME_MODE"]` takes precedence over the parent process’s mode for that client only. Set `dsh_home` or a nonempty `DSH_HOME` explicitly; the SDK does not choose a personal home implicitly. Use `profile` and ordered `patches` to configure the shipped application. The selected profile must provide stdio JSON-RPC and its required services. An independent home removes an inherited `DSH_MANAGED_DATA_MANIFEST`; a same-home launch retains it. To register the child's data for backup, pass its own inventory explicitly through `HarnessConfig.env`, which overlays the inherited environment.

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

`DeepSeekHarness` starts lazily and reuses its runtime until `close()` or context-manager exit. The initial profile handshake has an independent 30-second default bound through `initialize_timeout_seconds`; when set, `request_timeout_seconds` bounds a `Session.run()` wait for the query receipt and its completion notifications. A local timeout releases the subscription and Session lock. A timeout includes retained runtime diagnostics. `cwd` is the agent workspace; `runtime_cwd` independently selects the subprocess working directory. Both become absolute before launch. `provider`, `model`, optional `reasoning_effort`, and optional positive `max_tokens` are sent during JSON-RPC initialization. The child environment inherits the launching process environment; `base_url` and `api_key` explicitly override `DEEPSEEK_BASE_URL` and `DEEPSEEK_API_KEY` there. Input lines, pending requests, incoming requests, notifications, and output are bounded by `HarnessConfig`; initialization, request, and shutdown timeouts must be positive finite seconds within the SDK timer bound.

To correlate runtime diagnostics with a client, enable the `deepseek_harness.runtime` logger at `INFO`. Each stderr line includes the runtime process ID. The client also retains recent stderr for failures.

`harness.resume_session(saved_session_id)` restores persisted history and returns a `Session` ready for `run()`. Save the original session id and reuse its `dsh_home` and workspace. Restoration preserves the stored directory, repairs an interrupted final turn, and sends no new input. Missing, unreadable, incompatible, or occupied sessions raise without creating a replacement. `start_session(id)` only opens a lazy handle; it does not request persisted restoration. This API does not restore shell, browser, or other external processes.

Pass `harness.resume_session(saved_session_id, {"permission_mode": "read-only"})` to change the permission preset before resumed work runs. Omitting the option preserves saved permissions. Select `profile="sdk-preset"` to reuse [per-session agent presets](../../packages/bundle/sdk-preset/README.md).

```py
with DeepSeekHarness(dsh_home="/absolute/path/to/saved-home") as harness:
    session = harness.resume_session(saved_session_id)
    result = session.run("Continue the task.")
```

## Customize plugins

Persistent customization belongs to a `dsh` profile. Initialize the shipped SDK profile and install an external bundle with the runtime wheel's `dsh` command:

```sh
export DSH_HOME=/absolute/path/to/isolated-dsh-home
dsh --profile sdk --dump-default-config >/dev/null
dsh plugin --profile sdk add file:/absolute/path/to/my-plugin-bundle
```

The `file:` form installs the local bundle into the profile package tree, where its peer imports reach the bundled installation fallback. The profile manifest records installed dependencies and ordered bundle layers; its `$DSH_HOME/profiles/sdk/cordis.patch.yml` is the persistent user patch. `dsh plugin` needs `pnpm` only when managing external packages. Running the SDK does not require system Node.js.

For an invocation-specific change, pass one or more patch files. They become absolute and are forwarded in order after the profile and home patch layers:

```py
with DeepSeekHarness(
    dsh_home="/absolute/path/to/isolated-dsh-home",
    profile="sdk",
    patches=("/absolute/path/to/first.patch.yml", "/absolute/path/to/last.patch.yml"),
) as harness:
    result = harness.run("Make the requested code change.")
```

`profile` may select another existing profile, but that composition must retain `@deepseek-ai/dsh-sdk-app` or another `@deepseek-ai/dsh-sdk-jsonrpc-server` row. Misconfiguration fails during CLI boot or SDK initialization; there is no complete-config fallback. `dsh_bin` may select another `dsh` executable while preserving the same profile grammar. Arbitrary argv replacement remains an internal fake-runtime test adapter, not public API.

`provider` selects a provider route registered by the chosen Cordis composition; `model` is the model id resolved by that adapter. `reasoning_effort` is an optional non-empty adapter-owned identifier for that exact route; omission preserves the model's own default. `max_tokens` is an optional positive per-request output-token cap for the root agent and its in-process descendants; omission leaves the provider default in control. Initialization rejects a missing adapter, unavailable model, or unsupported effort before a prompt runs. Compaction summaries keep the separate limit configured by their compaction plugin. The bundled default composition registers `deepseek-official`. A custom composition can mount `llm-pi-ai`, configure provider-specific credentials/endpoints there, and select any provider/model present in pi-ai's installed catalog.

Select the standalone `sdk-minimal` profile with `profile="sdk-minimal"`. The `model` argument selects the runtime model, including model IDs outside the adapter’s advisory catalog. The profile includes a platform-specific persistent shell, local execution, JSONL sessions, a local filesystem service and working directory controls. Its filesystem tool enables image reading and disables text reading, writing and editing. The full `sdk` and `web` profiles offer additional tools, settings, managed credentials and telemetry.

## Results and notifications

Pass `time_zone="Asia/Singapore"` to `harness.run`, `session.run` or `client.session_prompt` to report UTC or an IANA Area/Location zone for one prompt. Omitting it sends no zone. Native commands never record a prompt zone.

An exception from the notification callback propagates to the caller even if the response has already arrived. This includes `queue.Empty` raised by the callback.

When a queue closes or fails, readers already waiting on it receive the terminal error even if another reader or a subscription drain gets that error first. Each diagnostic line retained from standard error stays within its UTF-8 byte limit, including the final line without a newline.

Runs for one Session serialize across threads. A synchronous notification callback that calls `run()` again on a Session active on the same thread raises `RuntimeError`. A callback can call a different Session, but the call waits if that Session is busy. The request timeout starts after the Session lock is acquired and does not bound the wait for the lock. To avoid a cycle of callbacks waiting for one another, queue that work and return from the callback before waiting for its result. Invalid UTF-8 in subprocess stderr is replaced while the SDK continues reading diagnostics. Standard output still requires valid UTF-8.

`Session.run()` owns an activity interval from its prompt's `agent/inbox/spliced` admission notification through the next whole-agent idle and returns `RunResult(session_id, final_response, finish_reason, events, notifications)`. The Session checkpoint policy controls when the admitted prompt reaches storage. `final_response` is the last committed root-session assistant text in the interval. `finish_reason` is the `kind` of the last root-session `turn/end`, such as `completed`, `max-tokens`, or `error`, and is `None` when no turn ended. A `turn/end` without a string `data.reason.kind` violates the protocol and raises `SdkProtocolError`.

Owned background jobs publish `job/registered` and `job/settled` in the root run events with their original owner and exact/root tool-call ids. These historical facts do not restore live controls; see the [local registry lifecycle](../../packages/jobs/jobs-local/README.md#lifecycle).

`HarnessClient` retains discovered subagent ancestry while each child is active, releases an edge after `subagent.finished`, and bounds active ancestry independently through `max_session_relationships` (default 10000). Exceeding that limit fails notification delivery with `TransportClosedError`; active ancestors are never evicted. During `Session.run()`, `RunResult.notifications` and `on_notification` receive the root session and known descendants in wire order. `RunResult.events` contains root-session events only, so descendant output cannot replace the root response. The low-level `session_prompt()` returns the queued message id immediately; callers that bypass `Session.run()` own the later activity boundary.

A low-level notification subscription has its own bounded queue. A filter exception removes that subscription and reaches its next reader as the original exception, even when the queue is full; delivering the terminal error may discard one queued notification. A filter that closes its subscription prevents the current frame from entering its queue; a detached subscription is skipped before another filter runs. Other subscriptions and RPC responses keep progressing.

The selected home stores profiles, plugins, and every profile-owned durable resource. The full `sdk` profile uses its credentials, settings, and session stores; `sdk-minimal` uses only its JSONL session store. Use a fresh home when those resources must be isolated, and a fresh session id for independent work. Reusing both a harness and session id continues the durable conversation and session-owned resources.

See the [Python tutorial](../../docs/user/guide/python-sdk.md), [runnable example](examples/README.md), and [runtime wheel reference](../sdk-runtime/README.md).

`Session.get_working_directory()` reads the effective working directory; `set_working_directory(path)` changes it and returns the validated absolute path. Both create an unknown Session without running a model turn. Relative paths use that Session's current directory. Origin metadata, permissions, and existing processes remain unchanged. The low-level client provides the same methods with a leading `session_id` argument.
