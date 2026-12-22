# Agent Note: Remote Web UI plugin adaptation, workspace file transfer, and Save to My Documents

Status: implemented

English | [中文](2026-12-22-remote-web-plugin-adaptation.zh.md)

## Problem

When CoHarness runs on a remote Host behind the Gateway and users connect through a browser, desktop-oriented Host-open controls (`nativeOpen`, `open-in-app`, `settings.openDocument`, `agentPresets.openLocation`) fail or expose actions that target the server machine rather than the user's browser. At the same time, documents, diffs, plans, terminal scrollback, remote desktop frames, timeline reports, memory entries, trajectory traces, session logs, and synthesized read-aloud audio could be viewed in the browser but lacked direct browser download, workspace upload, or a unified destination-picking flow to store artifacts into My Documents.

## Decision

Four remote native-open gates restrict server-side desktop launchers to trusted loopback requests: `ApiProxyService` rejects untrusted remote callers on `nativeOpen` and `host.describe.canOpenPath` reports `false` off-loopback, `open-in-app` rejects remote `isTrustedRequest === false` invocations with HTTP 403 while `ui-open-in-app` treats 403 as unavailable rather than a transient failure, `ui-settings-general` hides raw settings file opening off-loopback, and `ui-agent-preset` gates `openLocation` on `canOpenPath` and `isTrustedRequest`.

A shared workspace file transfer seam carries browser downloads and uploads through the Host API proxy without buffering entire files in RPC JSON: `packages/host/apiproxy` exposes streaming `GET`/`HEAD /api/workspaceFiles.download` and `POST /api/workspaceFiles.upload` under the existing Session authorization, canonical containment, symlink, and `workspace-files/authorize` checks, and `packages/client/runtime` exports `downloadWorkspaceFile`, `uploadWorkspaceFile`, `downloadBlob`, `downloadTextFile`, `safeDownloadFilename`, and `observeUserDocSave`.

`@deepseek-ai/dsh-client-ui-documents` provides the optional Cordis service `ctx.userDocSave` (`SaveToDocumentsService`) and renders `SaveToDocumentsDialog` plus a transient `shell.overlay` toast shortcut on every save. Each invocation lets the user edit the target filename, choose Personal or an authorized writable Project scope across managed computers (read-only projects default to Personal with notice), select or inline-create a target folder, and upload bytes via the existing `resumable-v1` document protocol. Consuming plugins keep their required `inject` lists unchanged and observe `ctx.userDocSave` via `observeUserDocSave(ctx)`.

Across P0, P1, and P2 plugins, remote Web actions pair browser downloads with `ctx.userDocSave`: `ui-plan` adds Copy Markdown, Download `.md`, and Save; `ui-workbench` adds Preview chrome download/save, HTML Open in new tab, Markdown Copy, and file-browser row Download/Save plus Upload; `ui-deliverables` adds remote `NativeOpenMenu` actions, `ReviewTab` file download/save/unified `.diff`, and `ProducedFiles` file-tree navigation; `ui-sidebar-files` adds per-file Download/Save/Copy relative path and header Upload; `ui-primitives` (`ImageLightbox`) and `ui-attachment` add zoom controls, image download, and Save; `ui-conversation` and `ui-tool` add reply Markdown and settled tool output export/save; `session-log-export` routes multi-computer `dshRuntime` URLs via `addressRuntimeUrl`, adds client Markdown transcript export/save and ZIP Save to My Documents (retaining Host HTTP 501 for non-raw SQLite backends), and registers a `sidebar.workspaces.session.menu.item` shortcut; `ui-sidebar-terminal` adds native xterm clickable `http(s)://` links and tab-menu Copy/Paste/Export/Save without cluttering the terminal canvas; `ui-remote-desktop` adds PNG screenshot capture/save and bidirectional noVNC clipboard sync; `timeline`, `ui-memory`, `ui-trajectory`, `session-inspector`, `ui-settings-general`, `ui-agent-preset`, `ui-plugin-manager`, `client-ui-read-aloud`, `client-ui-voice-input`, and `client-ui-forge` add report/checkpoint export, memory Markdown/JSON export, trajectory/inspector/settings/YAML/install-log/patch export, WAV encoding with suspended `AudioContext` resume, and explicit insecure-HTTP microphone diagnostics.

Remote `localhost` preview proxying for `ui-sidebar-browser` remains deferred pending an isolated preview origin and TLS boundary design.

## Alternatives considered

**Silently saving to the Personal documents root without a modal.** One-click blind saving avoids a dialog but leaves users unable to rename artifacts, choose a shared Project scope, or organize folders, causing immediate clutter in multi-project deployments; opening `SaveToDocumentsDialog` on every click guarantees explicit scope and folder choice with a toast shortcut back to the document manager.

**Transferring workspace files through base64 RPC JSON payloads.** Reusing `workspaceFiles.readBytes` for browser downloads or adding base64 upload RPCs duplicates memory in JavaScript and hits the 16 MiB response cap on large artifacts; dedicated streaming `GET`/`HEAD /api/workspaceFiles.download` and `POST /api/workspaceFiles.upload` routes reuse Session and containment authorization while streaming bytes directly.

**Synthesizing Host ZIP archives from parsed SQLite events in `session-log-export`.** Reconstructing JSONL inside the Host download endpoint violates the verbatim `readRaw` artifact invariant documented in [packages/host/apiproxy/README.md](../../../../packages/host/apiproxy/README.md); keeping HTTP 501 on SQLite backends while offering client-side Markdown export and Save to My Documents preserves raw-artifact integrity and gives SQLite and Gateway project users an immediate export path.

**Importing `ui-documents` directly from feature plugins.** Coupling feature plugins to `ui-documents` breaks standalone compositions and violates the client cross-plugin isolation boundary; exposing `ctx.userDocSave` through `packages/client/runtime` and observing it via `observeUserDocSave(ctx)` keeps every plugin independent and degrades cleanly when `ui-documents` is absent.

## Consequences

Remote browser sessions can no longer trigger Host-local desktop openers on the server machine, while every major artifact surface offers direct browser download and explicit Save to My Documents with scope, computer, and folder selection. Deployments without `ui-documents` continue to mount all adapted plugins with download and copy actions intact and Save to My Documents controls hidden. Host deployments serving `ui-sidebar-files` or `ui-workbench` uploads accept streaming multipart/raw uploads within the same workspace containment and write-authorization policy as Agent file operations.
