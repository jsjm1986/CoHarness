# Agent Note: Minimal profiles expose only a persistent shell

Status: implemented

English | [中文](2026-09-03-minimal-profiles-persistent-shell-only.zh.md)

## Problem

The shipped Web `minimal` preset and standalone `sdk-minimal` profile exposed `str_replace_editor` beside their persistent shell. The editor added a second file-mutation interface and its complete schema to every minimal model request, although the shell already provides file inspection and mutation. It also required a dedicated `fs-local` service that no other row in either minimal composition consumed.

Using one persistent shell gives the model a consistent file-operation interface and keeps the harness composition aligned with that interface. Leaving the editor mounted but hidden through a presentation filter would preserve an inactive capability that could reappear when presentation configuration changes.

## Decision

The shipped Web `minimal` preset exposes exactly one platform-selected persistent shell: `bash` on Linux and macOS, or `pwsh` on Windows. It mounts neither `@deepseek-ai/dsh-tool-str-replace-editor` nor a filesystem tool, nor the `fs-local` service that supported the editor. `sdk-minimal` kept the same editor removal but retains a read-only surface beyond the shell: its patch mounts `fs-local`, `attachment-local`, `tool-fs` limited to `readImage`, working-directory tools, a local jobs service, and basic compaction with image offload; [the tool-fs registration switches](../architecture/2026-10-21-tool-fs-registration-switches.md) made that declared `readImage`-only subset effective. The fixed complete persona, absence of runtime context, shell timeout, and launch-specific host services remain unchanged.

The standalone editor package remains available for explicit custom compositions. A trusted user-authored preset or higher profile patch must insert the editor into the Cordis tree with a filesystem provider in the same service scope; the shipped `minimal` and `sdk-minimal` defaults never insert it. The [Python SDK guide](../../../../docs/user/guide/python-sdk.md#opt-in-to-str_replace_editor) provides an executable patch example.

The SDK-minimal plugin package inventory is opt-in through a profile patch. The assembled default model request omits the inventory field.

The shared [persistent Bash consumer](../../../../packages/shell/tool-bash-persistent/README.md#model-experience) uses the one-shot shell's command-status wording while retaining its persistent state. Settled commands append `[Command finished with exit code N]`, including success; timeout output includes `[Command timed out or OOM]` and the shell-reset notice. Trailing newlines are removed before the status trailer. Both minimal Bash descriptions state that network access depends on the task environment. Explicit compositions using this consumer share its output behavior; the persistent PowerShell description and output remain unchanged.

Exact composition tests assert the single tool and the absence of a preset-local filesystem service for Web `minimal`. The `sdk-minimal` bundle test asserts its read-only row set, and Web and packaged-Python model-visible snapshots pin each profile's tool roster. SDK profile smoke tests execute the guide's editor patch and verify file creation and viewing.

This decision partially supersedes the tool selection in [the bare minimal runtime](../feature/2026-08-11-minimal-profiles-bare-two-tool-runtime.md). That note retains authority for prompt ownership and no-compaction behavior; the shared base patch continues to ship `str_replace_editor`, so base-backed profiles keep a second file-editing interface. [The application architecture](../../../../docs/architecture.md) owns profile launch and bundle layering.

## Alternatives considered

**Keep the editor row and hide its schema.** Rejected because a presentation or restriction layer would leave the capability in the minimal composition and make its absence depend on another setting.

**Remove the editor package from the distribution.** Rejected because explicit custom compositions remain valid consumers. The requirement concerns the two shipped minimal defaults.

**Keep the editor only in `sdk-minimal`.** Rejected because the two minimal paths would present different tool contracts to the same model class, and the packaged SDK path would retain the schema cost and unused filesystem service.

## Consequences

Minimal agents inspect and modify files through their persistent shell, and Web `minimal` model requests carry one tool schema. `sdk-minimal` requests carry the shell plus the read-only `read_image` and `working_directory` schemas. The editor package and explicit editor compositions remain available. Web and SDK replay fixtures pin the persistent Bash status trailers alongside shell state and file effects.
