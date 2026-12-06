# Agent Note: 以 OSC 133;C 门控 PowerShell 编辑器就绪并排水至真实状态标记

Status: implemented

[English](2026-12-06-pwsh-editor-readiness-and-drain.md) | 中文

## Problem

在 Linux CI 负载下，`packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts` 在写入 491 字节包装命令仅 76 毫秒后即以 `stdin_read` 结算，此时 PSReadLine 仍在跨越 12 KB 回显分片重绘 ANSI 语法高亮（`promptSeen=false`）。由于[本地 PTY 后端](../../../../packages/terminal/terminal-bash/src/index.ts)此前仅在 `terminal.windowsConsole === true` 时安装 `PSConsoleHostReadLine` 的 `133;B`/`133;C` 标记，POSIX `pwsh` 只能依赖 `inputWaiting` 轮询，在 PSReadLine 粘贴回显抖动跨越两次忙碌轮询时提前触发结算。即便进入排水循环，[tool-pwsh-persistent](../../../../packages/shell/tool-pwsh-persistent/src/index.ts) 与 [tool-bash-persistent](../../../../packages/shell/tool-bash-persistent/src/index.ts) 也仅检查 `!snapshot.text.includes(marker.end)`，会命中不含状态数字的回显包装源码并在第 0 轮直接退出。

## Decision

在全平台为所有 `pwsh` 会话启用带 nonce 认证的 `PSConsoleHostReadLine` `OSC 133;B` / `133;C` 包装器。在 POSIX PTY（`!terminal.windowsConsole`）上先调用 `session.initialize` 等待 `pwsh` 将 tty 切入原始模式再写入引导行，使用显式 `submitted` 标志确保引导只提交一次，并对 `$global:__dshLineEditor` 赋值加幂等守卫避免重入递归。在 [LocalPtySession](../../../../packages/terminal/terminal-bash/src/session.ts) 中，一经收到 prompt 或 `133;B` 证据即记录 `shellPgid`，在 `133;B;<nonce>;<n>` 确认 `PSConsoleHostReadLine` 进入下一次读取前门控 `133;D` 提示符文本结算与 shell 自身前台进程组的 `acceptsStdinWait` 轮询（除非引导回退至基础提示符 `133;B;<nonce>;0`），并在 `consoleBeforeInput > 0 && consoleAccepted < consoleBeforeInput`（当前读取尚未发出 `133;C`）时同时门控 prompt 与 `acceptsStdinWait` 结算，同时仍允许 `133;C` 之后位于独立前台进程组的交互式子进程立即经 `stdin_read` 结算。在两个持久 shell 工具中，排水循环改为等待 `commandOutput(...) !== undefined` 而非裸 `marker.end` 子串，并在每次排水轮询中重新观察会话退出状态，避免经 `stdin_read` 结算的快速 `exit` 丢失退出通知与重置，同时在 `partialOutput` 切片 `marker.start` 前先剥离回显包装源码。

## Alternatives considered

**再次调高 `foregroundBusyPolls` 或 `IN_FLIGHT_DRAIN_POLLS`。** 更大的轮询阈值依然是依赖时钟与负载的启发式规则，在争用严重的 runner 上仍会被 PSReadLine 语法高亮突发击穿。

**在未改动提交上直接重跑失败的覆盖率任务。** 靠重试掩盖竞态会放过真实传输缺陷，只要 PSReadLine 重绘包装行超过两个轮询间隔就会腐化命令输出。

## Consequences

Linux、macOS 与 Windows 上的每个 `pwsh` 会话现在均具备精确的编辑器进入（`133;B`）与行接受（`133;C`）边界，PSReadLine 回显抖动不再能提前结算 `stdin_read` 或污染 `acceptsStdinWait`。包含 `marker.end` 的回显包装源码也不再短路持久 shell 排水循环。

## Verification

[terminal-bash 会话测试](../../../../packages/terminal/terminal-bash/tests/session.spec.ts)、[后端启动测试](../../../../packages/terminal/terminal-bash/tests/index.spec.ts)、[tool-pwsh-persistent 测试](../../../../packages/shell/tool-pwsh-persistent/tests/tools.spec.ts) 与 [tool-bash-persistent 测试](../../../../packages/shell/tool-bash-persistent/tests/tools.spec.ts) 钉住了编辑器未接受门控、`133;C` 后交互式结算与回显结束标记排水，并通过 100% 逐文件 V8 覆盖率及 [loader-composition.spec.ts](../../../../packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts) 真实 `pwsh` 执行验证。
