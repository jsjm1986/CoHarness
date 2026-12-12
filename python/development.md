# Python contributor workflows

English | [中文](development.zh.md)

Follow the workflow for the contributor outcome you need: build runtime artifacts, validate the SDK, run against source, or build distributions. Package behavior belongs in the [SDK reference](sdk/README.md) and [runtime carrier reference](sdk-runtime/README.md).

## Build runtime artifacts

The executable builder installs the runtime’s production dependencies from the repository lockfile in its staging directory. When reusing a checkout for a release, run `pnpm run clean` before compiling the selected commit. Incremental builds can leave obsolete JavaScript under `lib/` that the executable would include. Build the platform executable from the repository root.

```sh
pnpm install
pnpm exec tsx scripts/build-exe-for-python-sdk.ts
```

Use `--skip-build` when the required `lib/` artifacts already exist, or `--targets=node24-linux-x64,node24-linux-arm64,node24-macos-arm64,node24-macos-x64,node24-win-x64` to select platforms. Build each target on its native architecture. Products land in `dist-exe/` and the script syncs the selected carriers into `python/sdk-runtime/`. Windows emits `.exe` and `-rg.exe`; macOS also syncs the matching spawn helper required by `node-pty`. Intel macOS builds require Apple command line tools to prepare the Mach-O header on the executable copy and verify the final signature. The downloaded Node binary stays intact.

## Validate the SDK

Keep the virtual environment outside `python/`, install the test group, and run the Python suite:

```sh
export UV_PROJECT_ENVIRONMENT="$PWD/tmp/py-sdk-venv"
uv sync --project python/sdk --group test
uv run --project python/sdk pytest
```

`python/sdk/tests/test_bundled_runtime.py` exercises available bundled carriers and skips a carrier when its artifact has not been built. For repository-wide test policy, see [Testing](../docs/testing.md).

LibreOffice Kit CI owns visible Office content checks through its installed Node API and CLI on macOS, Windows, and Linux when matching engine packages are published. Harness verifies the relocated Office sidecar through the installed-wheel smoke. Each smoke run uses an empty shared user skills directory (`DSH_AGENTS_HOME`). On macOS the relocation uses independent copy-on-write files when the volume supports them. The Python tests reject white, transparent, reversed, and text-free output.

Set `DSH_OFFICE_TEST_ARTIFACTS` to a new directory to retain the installed-wheel smoke's Office inputs, PNGs, manifests, and failure diagnostics. CI uploads these files on success and failure; temporary runtime files are excluded.

On Windows, the packaged runtime tests retry working directory cleanup for up to 30 seconds after shutdown while a shell or Office process releases its handles. A persistent lock fails the test. Cleanup never reruns the scenario or updates its snapshots.

That suite drives fake runtime peers. `scripts/smoke-python-runtime.py` drives the packaged runtime instead. The `python-runtime` CI job builds Linux x64 and Windows x64 on pull requests through the reusable `build-exe-for-python-sdk` workflow; release validation retains all five native targets. Each selected target installs the matching SDK and runtime wheels into a new Python 3.10 virtual environment, runs outside the checkout with `PYTHONPATH` and `DSH_RUNTIME_MODE` unset, proves that both modules and the executable came from those distributions, and then runs the selected smoke scenarios. For all keyless checks, run the virtual environment’s Python from outside the checkout with the absolute path to `scripts/smoke-python-runtime.py` and `--installed-wheel --scenario all`. A named scenario such as `sdk-mcp` checks only that selection. A local source-SDK run can select one built executable and scenario.

```sh
uv run --project python/sdk python scripts/smoke-python-runtime.py \
  --scenario sdk-minimal --exe dist-exe/deepseek-harness-sdk-runtime-macos-arm64
```

The default, external profile plugin and live SDK scenarios close the writer and decode the compressed Session before recovery. The smoke checks the Session identity, working directory, turn results and recorded tool use. A fresh SDK instance then resumes the same Session without sending another prompt.

SDK scenarios compare committed expected output under `scripts/snapshots/python-sdk-single-exe/`. `minimal/model-visible.json` pins the Linux/macOS `sdk-minimal` profile's assembled system prompts, advertised tool schemas, and model-visible messages; `minimal/win-x64/model-visible.json` pins its PowerShell counterpart. `authoring/model-visible.json` pins the Linux/macOS Office authoring catalog and dependency result; `authoring/win-x64/model-visible.json` pins the Windows catalog, including the ACL diagnostic skill. A plugin that contributes an unintended system section or user message therefore fails the job, and every message the profile emits is compared. `advanced/` pins direct tool calls, child agents, and workflows; `advanced-ptc/` pins program calls and nested denials. Both compare SDK results and session logs across every target. `restart/` launches two complete SDK runtime processes against one persistence root and snapshots their isolated model histories, high-level results, and separate durable logs across every target. `sdk-minimal-in-history` reuses the persistent-shell and editor scenario with a section that changes after the first successful shell call. `minimal-in-history/prompt-history.json` pins both prompt versions, the unchanged leading prompt in later requests, appended SDK system-message events, and `request/context.systemPromptUpdate`; tool schemas stay fixed and the editor file is checked independently. `sdk-dynamic-tools` pins native tool additions and removals in `dynamic-tools/tool-history.json`, including historical header references and agreement between Python SDK results, notifications, and persisted events. Rerun the owning scenario with `--update-snapshots` and review that diff before committing it.

`scheduler-recovery/` records a failed tool turn and a subsequent completed turn. It preserves the original `UNKNOWN` turn error, the first tool's completed result, and `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED` results for the remaining calls. `sdk-snapshot` and `all` include this case; `--scenario sdk-recovery` runs it alone.

The `advanced`, `advanced-ptc`, and `restart` comparisons match native delivery qualifiers against each input's own Session generation, including SDK events and notifications. Captured and other delivery generations retain their numeric values. Each side must use one generation across its Session roles, and fresh logs must identify the current writer. Without `--update-snapshots`, comparison writes no files. Refresh writes current-writer outputs and preserves earlier Session generations.

A trusted run can also exercise `--scenario sdk-live --installed-wheel` on a native target. That scenario performs two tool-using turns against `https://api.deepseek.com`: it checks the created file immediately, replaces its content with a host-only random challenge, and requires the second turn to copy the changed content into a fresh receipt without modifying the source. Both turns must complete with the exact sentinel answer and a model-requested tool call; external byte comparisons check the files. Missing `DEEPSEEK_API_KEY` or `DEEPSEEK_BASE_URL` fails instead of self-skipping.

An interactive smoke test needs `DEEPSEEK_API_KEY` in the environment or repository-root `.env`:

```python
from deepseek_harness import DeepSeekHarness

with DeepSeekHarness(dsh_home="/absolute/path/to/test-dsh-home") as harness:
    print(harness.run("say hi").final_response)
```

Alternatively export a non-empty `DSH_HOME`. The SDK rejects a launch that would silently use `~/.dsh`.

## Run against Node source

Repository contributors can select either development route; both execute the normal `dsh --profile sdk` launcher:

- Set `DSH_RUNTIME_MODE=node` to use the built Node carrier on system Node `>=22.19`. The build script refreshes this carrier, but distributions never include or auto-select it.
- Set `dsh_bin` to the absolute built `apps/cli/lib/bin.js` path to exercise the checkout's CLI directly. Supply an explicit `dsh_home`, plus `profile` and ordered `patches` as needed.

`python/sdk/tests/manual_sdk_agent_smoke.py` uses the internal `_launch_args` test adapter to exercise the unbuilt TypeScript CLI under tsx. Arbitrary argv replacement is intentionally absent from the public SDK.

## Build distributions

The root `package.json` supplies the version for the SDK and all four Runtime distributions. The SDK pins `deepseek-harness-runtime-bin`, which pins each companion distribution to the same version.

Build the SDK wheel once and the complete Runtime set on each native platform:

```sh
version="$(python - <<'PY'
import runpy

release = runpy.run_path("scripts/build-python-release.py")
print(release["pep440_version"](release["repository_version"]()))
PY
)"
python scripts/build-python-release.py --package sdk --output-dir dist-python
python scripts/build-python-release.py --package runtime --platform macos-arm64 --runtime-exe dist-exe/deepseek-harness-sdk-runtime-macos-arm64 --output-dir dist-python
pip install \
  "dist-python/deepseek_harness_sdk-$version-py3-none-any.whl" \
  dist-python/deepseek_harness_runtime_*-"$version"-py3-none-macosx_14_0_arm64.whl
```

The Runtime distributions publish wheels only. The public release carries the SDK wheel and four wheels per native target across five targets: Linux x64, Linux arm64, macOS 14 or newer on arm64 and x64, and Windows x64 (`win_amd64`). A `python-v<repository-version>` tag is accepted only when it matches the repository version; prerelease repository versions such as `0.0.1-rc.1` use their normalized PEP 440 spelling, such as `0.0.1rc1`, inside wheel filenames and metadata. The CoHarness version `0.1.2-alpha.3.coharness.1` uses the public spelling `0.1.2a3.post1` in Python wheel filenames and metadata, because a PEP 440 local version is not suitable for a public index.

## Validate a release candidate

Label a pull request `python-release-dry-run`, or manually run the GitHub `Release (Python)` workflow with `publish=false`, to build the four Runtime wheels for all five platforms plus the SDK wheel, install the Linux release set on Python 3.10 and 3.14, check exact filenames and metadata, enforce PyPI's default per-file size limit, and retain one aggregate artifact with SHA-256 hashes. Both paths have no registry credentials; a pull request run cannot enter the publication jobs.

Public publication runs from the private automation repository. Package metadata points to the separate read-only public source mirror, which does not run release Actions. The private repository defines the repository variable `PYPI_PUBLISHER_REPOSITORY` as its own `owner/name` and keeps `PUBLIC_PYPI_RELEASE_ENABLED=false` except during an intentional release.

The companion jobs publish each distribution before the executable wheel, which precedes the SDK upload. Retry a failed downstream job without resending successful upstream releases. Publication requires the configured repository, matching `python-v*` tag and protected `pypi-runtime` and `pypi` environments. Before the first release, register `deepseek-harness-runtime-office`, `deepseek-harness-runtime-tools` and `deepseek-harness-runtime-python` with the same workflow and `pypi-runtime` environment as `deepseek-harness-runtime-bin`. PyPI Trusted Publishing still supplies short-lived OIDC credentials, but public attestations are disabled because they would disclose the private publisher identity.

## Static validation and typing

Run `pnpm run check:python:static` from the repository root. The locked quality group pins Ruff and checks syntax, undefined names and selected definite errors without formatting the SDK. Python CI executes this check alongside pytest. Strict mypy remains outside the required lane; the SDK owner reassesses its recorded typing debt when public API types change or the next upstream SDK update arrives.

Python publication also requires the exact-commit run IDs described in [release evidence](../scripts/release/README.md); the protected publication jobs revalidate the tested wheels before upload.
