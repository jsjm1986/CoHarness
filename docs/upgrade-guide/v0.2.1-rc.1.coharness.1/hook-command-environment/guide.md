---
kind: upgrade-guide
description: Claude hook paths use shell environment variables, and Stop hook continuations are bounded.
---

# Hook command variables and continuation limits

English | [中文](guide.zh.md)

## Change

The Claude hook bridge supplies `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PROJECT_DIR` as environment variables. Both hook bridges apply one matcher budget per hook point and limit additional model steps from Stop hooks per turn. Defaults are `maxMatcherTimeMs: 50` and `maxStopContinuations: 3`.

## Migration

1. Quote variable expansions in Bash hooks, for example `"${CLAUDE_PLUGIN_ROOT}/check.sh"` or `"$CLAUDE_PROJECT_DIR"`. Use `$env:CLAUDE_PLUGIN_ROOT` and `$env:CLAUDE_PROJECT_DIR` in PowerShell hooks with PowerShell quoting.
2. Use `stop_hook_active` to distinguish the turn's continuation from its first Stop hook. Set `maxStopContinuations` on the bridge only when an established workflow needs a different limit. Zero disables additional model steps.
3. Reinspect and approve commands on stopped disaster-recovered Runtimes when the recorded command differs from the current configuration.
