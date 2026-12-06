# Agent Note: Gate PowerShell editor readiness on OSC 133;C and drain to a real status marker

Status: implemented

English | [中文](2026-12-06-pwsh-editor-readiness-and-drain.zh.md)

## Problem

Under Linux CI load, `packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts` settled `startSend` with `stdin_read` 76 ms after writing a 491-byte wrapped command while PSReadLine was still repainting ANSI syntax highlighting across 12 KB of echo chunks (`promptSeen=false`). Because [the local PTY backend](../../../../packages/terminal/terminal-bash/src/index.ts) installed `PSConsoleHostReadLine` `133;B`/`133;C` markers only when `terminal.windowsConsole === true`, POSIX `pwsh` relied solely on `inputWaiting` polling, which flickered across two busy polls during PSReadLine paste-echo churn. Even after that premature settle, the drain loop in [tool-pwsh-persistent](../../../../packages/shell/tool-pwsh-persistent/src/index.ts) and [tool-bash-persistent](../../../../packages/shell/tool-bash-persistent/src/index.ts) tested `!snapshot.text.includes(marker.end)`, which matched the echoed wrapper source without status digits and exited on iteration zero.

## Decision

Enable the nonce-authenticated `PSConsoleHostReadLine` `OSC 133;B` / `133;C` wrapper for every `pwsh` session across platforms. On POSIX PTYs (`!terminal.windowsConsole`), call `session.initialize` first so `pwsh` switches the tty into raw mode before writing the bootstrap line, send the setup once via an explicit `submitted` flag, and guard `$global:__dshLineEditor` assignment so re-invocation cannot recurse. In [LocalPtySession](../../../../packages/terminal/terminal-bash/src/session.ts), record `shellPgid` as soon as prompt or `133;B` evidence arrives, hold `133;D` prompt-text settlement and shell-owned `acceptsStdinWait` polling until `133;B;<nonce>;<n>` confirms `PSConsoleHostReadLine` has entered its next read (unless bootstrap fell back to `133;B;<nonce>;0`), and block both prompt and `acceptsStdinWait` settlement while `consoleBeforeInput > 0 && consoleAccepted < consoleBeforeInput` (`133;C` not yet emitted for the active read) while still allowing post-acceptance interactive children on a distinct foreground process group to settle immediately on `stdin_read`. In both persistent-shell tools, loop until `commandOutput(...) !== undefined` rather than matching bare `marker.end`, re-observe session exit during each drain poll so a fast `exit` settling via `stdin_read` still reports the exit status and resets the shell, and strip echoed wrapper text before slicing `marker.start` in `partialOutput`.

## Alternatives considered

**Raise `foregroundBusyPolls` or `IN_FLIGHT_DRAIN_POLLS` again.** Larger poll thresholds remain clock- and load-dependent heuristics that PSReadLine syntax-highlighting bursts on contended runners can still exceed.

**Rerun failed coverage jobs on unchanged commits.** Masking the race hides a live transport bug that corrupts command output whenever PSReadLine takes more than two poll intervals to repaint a wrapped line.

## Consequences

Every `pwsh` session on Linux, macOS, and Windows now establishes exact editor-entry (`133;B`) and line-acceptance (`133;C`) boundaries, preventing PSReadLine echo churn from settling `stdin_read` prematurely or poisoning `acceptsStdinWait`. Echoed wrapper source containing `marker.end` no longer short-circuits the persistent-shell drain loop.

## Verification

Unit regressions in [terminal-bash session tests](../../../../packages/terminal/terminal-bash/tests/session.spec.ts), [backend startup tests](../../../../packages/terminal/terminal-bash/tests/index.spec.ts), [tool-pwsh-persistent tests](../../../../packages/shell/tool-pwsh-persistent/tests/tools.spec.ts), and [tool-bash-persistent tests](../../../../packages/shell/tool-bash-persistent/tests/tools.spec.ts) verify editor-pending gating, post-`133;C` interactive settlement, and echoed-end-marker draining with 100% per-file V8 coverage alongside real `pwsh` execution in [loader-composition.spec.ts](../../../../packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts).
