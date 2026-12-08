# Agent Note: 延后 LocalRuntimeControl 的带外强杀以留出 supervisor 退场余量并在 Dependabot 中忽略已打补丁的 npm 包与本地 uv 路径依赖

Status: implemented

[English](2026-12-08-local-runtime-stop-margin-and-uv-dependabot-hold.md) | 中文

## Problem

基线稳定后仍暴露出三处残余 CI 失败。第一，在启用 `linux-slice` 作用域的 Linux 主机上，[`gateway/src/local-runtime-control.ts`](../../../../gateway/src/local-runtime-control.ts) 在向存活 supervisor 发送鉴权 HTTP `stop(graceMs)` 请求之前就启动了 `forceAfter = performance.now() + graceMs` 计时；当 `graceMs` 较短（如 `gateway/tests/local-runtime-launcher.spec.ts` 中的 100 ms）时，控制器会在 supervisor 完成发布 `stopping`、走完自身 `graceMs` 定时器并持久化 `timeout` 回执之前抢先执行 `systemctl --user stop`，触发 `child.once('close')` 在无回执状态下结束进程组，导致返回 `unconfirmed` 而非 `timeout`。第二，GitHub 对 `/python/sdk` 的 `uv` `Dependabot Updates` 工作流在每次推送到 `master` 时均失败，因为 [`python/sdk/pyproject.toml`](../../../../python/sdk/pyproject.toml) 通过 `[tool.uv.sources]` 将 `deepseek-harness-runtime-bin==0.0.0.dev0` 绑定到了本地可编辑路径 `../sdk-runtime`，而 Dependabot 查询 PyPI 并执行 `uv lock --upgrade-package deepseek-harness-runtime-bin==0.2.1rc2`（报 `dependency_file_not_resolvable`）。第三，GitHub 对 `npm` 的 `Dependabot Updates` 工作流每次推送到 `master` 时都会因 `ERR_PNPM_UNUSED_PATCH`（`dependency_file_not_resolvable`）失败，因为只要 [`pnpm-workspace.yaml`](../../../../pnpm-workspace.yaml) `patchedDependencies` 中精确绑定版本的补丁包（`node-pty@1.2.0-beta.15`、`@earendil-works/pi-ai`、`@yao-pkg/pkg`、`@botiverse/oar`、`@deepseek-ai/libreoffice-kit`、`@fortune-sheet/core`、`@fortune-sheet/react`、`exceljs`）在 npm 上存在更新的正式版或预发布版，Dependabot 均无法迁移补丁。

## Decision

1. 在 [`gateway/src/local-runtime-control.ts`](../../../../gateway/src/local-runtime-control.ts) 中，仅在 supervisor 尚未确认 `stop(graceMs)` 时保持 `forceAfter = performance.now() + graceMs`；一旦存活 supervisor 接受 HTTP `stop`，将带外 `stopLocalLinuxRuntime` 与 `observeWindowsJob(terminate)` 兜底强杀推迟至 `min(deadline - floor(timeoutMs / 4), now + graceMs + min(2000, floor(timeoutMs / 2)))`，并在 [`gateway/tests/local-runtime-native-control.spec.ts`](../../../../gateway/tests/local-runtime-native-control.spec.ts) 中同时验证回执保留与卡死 supervisor 兜底强杀。
2. 在 [`.github/dependabot.yml`](../../../../.github/dependabot.yml) 的 `uv`（`/python/sdk`）块中忽略 `deepseek-harness-runtime-bin`，并在 `npm` 块中忽略全部 `pnpm-workspace.yaml` `patchedDependencies` 包，且省略 `update-types`/`versions` 以同时覆盖预发布更新（如 `0.0.0.dev0` 到 `0.2.1rc2` 及 `1.2.0-beta.15` 到 `1.2.0-beta.18`）；同时在 [`scripts/dependency-upgrade-policy.spec.ts`](../../../../scripts/dependency-upgrade-policy.spec.ts) 中动态校验每个 `[tool.uv.sources]` 本地 `path` 依赖与每个 `patchedDependencies` 包均被显式暂留，而其余非补丁 npm 忽略规则仍必须带限定的 `update-types` 或 `versions` 且严禁通配符。

## Alternatives considered

- **仅把 `local-runtime-launcher.spec.ts` 里的 `graceMs` 从 100 ms 调大到 3000 ms。** 放大测试宽限期只会掩盖生产竞态而无法根治：任何真实关停中只要 `graceMs` 较紧凑或出现短暂 HTTP/fsync 抖动，在 `linux-slice` 或 `windows-job` 下依然会丢失 `timeout` 或 `forced` 关停回执。
- **使用 `update-types: [semver-major, semver-minor, semver-patch]` 忽略 `deepseek-harness-runtime-bin` 与补丁包。** 由于源码锁定了预发布版本（`0.0.0.dev0` 与 `node-pty@1.2.0-beta.15`）而仓库源发布了更新的预发布版本（`0.2.1rc2` 与 `1.2.0-beta.18`），对这些动态校验的本地/补丁项省略 `update-types`/`versions` 才能确保 Dependabot 忽略所有预发布与正式版更新，同时防止任意宽泛忽略。

## Consequences

运行在 `linux-slice` 与 `windows-job` 下的存活 supervisor 拥有完整的 `graceMs` 窗口与有界退场余量来持久化 `timeout` 与 `forced` 关停回执，同时宕机或卡死的 supervisor 仍会在总截止时间前被兜底清理；GitHub 的全部三个 `Dependabot Updates` 生态（`npm`、`uv`、`github-actions`）也将干净通过，不再尝试对本地 uv 路径依赖或精确版本 pnpm 补丁执行不可解析的更新。本决策扩展了[工作区精确 override 一致性与 Dependabot 暂留](2026-12-08-workspace-override-coherence-and-dependabot-hold.zh.md)。
