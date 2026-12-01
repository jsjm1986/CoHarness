---
kind: upgrade-guide
description: Claude Hook 路径通过 Shell 环境变量传入，Stop Hook 续跑有上限。
---

# Hook 命令变量与续跑上限

[English](guide.md) | 中文

## 变更

Claude Hook 桥接以环境变量提供 `CLAUDE_PLUGIN_ROOT` 和 `CLAUDE_PROJECT_DIR`。两种 Hook 桥接都对每个 Hook 点应用匹配时间预算，并限制 Stop Hook 为每个回合追加的模型步数。默认值为 `maxMatcherTimeMs: 50` 和 `maxStopContinuations: 3`。

## 迁移

1. 在 Bash Hook 中为变量引用加引号，例如 `"${CLAUDE_PLUGIN_ROOT}/check.sh"` 或 `"$CLAUDE_PROJECT_DIR"`。PowerShell Hook 使用 `$env:CLAUDE_PLUGIN_ROOT` 和 `$env:CLAUDE_PROJECT_DIR`，并按 PowerShell 规则加引号。
2. 用 `stop_hook_active` 区分回合首次 Stop 与续跑。已有流程确实需要其他上限时，可在桥接中设置 `maxStopContinuations`。值为零时禁止追加模型步。
3. 灾备恢复的 Runtime 如果已有审核记录与当前配置的命令不同，在停机状态下重新检查并批准。
