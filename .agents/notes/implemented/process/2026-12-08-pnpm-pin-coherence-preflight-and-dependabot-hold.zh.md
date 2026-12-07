# Agent Note: 在预检阶段强制校验 pnpm 版本一致并暂留 Dependabot 自动 pnpm 升级

Status: implemented

[English](2026-12-08-pnpm-pin-coherence-preflight-and-dependabot-hold.md) | 中文

## Problem

[`scripts/pnpm-runtime-component.spec.ts`](../../../../scripts/pnpm-runtime-component.spec.ts) 与 [`scripts/primary-runtime/prepare.spec.ts`](../../../../scripts/primary-runtime/prepare.spec.ts) 要求四处清单字段（根 `package.json` 的 `packageManager` 与 `devDependencies.pnpm`、`native/system/package.json` 的 `packageManager`、`packages/boot/plugin-manager/package.json` 的 `devDependencies.pnpm`）与 `pnpm-lock.yaml` 同步锁定同一 `pnpm` 版本。Dependabot 的 npm 更新器只会修改 `devDependencies.pnpm` 与 `pnpm-lock.yaml`，不会更新 `packageManager` 字段。正如 PR #405（`11.28.10` 升 `11.28.11`）所暴露，每个自动 `bundled-pnpm` 提案都会先通过 `pr-scope` 并拉起全部 36 个高开销 CI 车道（约 435 分钟 runner 算力），随后在 Linux、Windows、macOS 三端确定性失败，且在人工关闭前一直占用每周两个 npm PR 配额之一。

## Decision

1. 在 [`.github/dependabot.yml`](../../../../.github/dependabot.yml) 中对 `pnpm` 暂留全部三个 semver 层级（`version-update:semver-major`、`version-update:semver-minor`、`version-update:semver-patch`）并移除 `bundled-pnpm` 分组，由 [`scripts/dependency-upgrade-policy.spec.ts`](../../../../scripts/dependency-upgrade-policy.spec.ts) 强制守护。`pnpm` 升级改为在四处清单与 `pnpm-lock.yaml` 同步显式提交（从 `11.28.10` 升至 `11.28.11`，取代 PR #405）。
2. 扩展 [`scripts/verify-dependency-cohorts.ts`](../../../../scripts/verify-dependency-cohorts.ts)，使 `pnpm run verify-dependency-cohorts`（在 `pr-scope` 选路之前及 `pnpm run constraints` 中运行）在校验 Vitest 家族一致性的同时校验全部四处 `pnpm` 清单锁定与两处 lockfile importer，发生局部漂移时在一分钟内快速失败。

## Alternatives considered

- **保留 Dependabot 的 `bundled-pnpm` 并新增自动向 bot PR 推送 `packageManager` 提交的 workflow。** 从 CI 回写 PR 分支需要写权限令牌或 `pull_request_target`，为单一工具链版本削弱工作流安全边界得不偿失。
- **放宽 `pnpm-runtime-component.spec.ts` 允许 `packageManager` 与 `devDependencies.pnpm` 漂移。** 漂移会导致 CI 安装器使用的 pnpm 版本与 Python SDK 载荷及 `plugin-manager` 测试使用的打包版本不一致。
- **让 `verify-dependency-cohorts.ts` 仅检查 Vitest、依赖全量覆盖率阶段的 `pnpm-runtime-component.spec.ts`。** 手动漏改单个清单仍会放行 `pr-scope` 并在 Linux、Windows、macOS 全量车道浪费数百分钟算力后才失败。

## Consequences

Dependabot 不再提交必败的 `bundled-pnpm` PR，把 npm PR 配额留给可落地的依赖更新；`verify-dependency-cohorts` 会在启动高开销 CI 车道前拦截任何局部 `pnpm` 版本漂移。本决策在自动 minor/patch `pnpm` 提案这一点上部分替代[打包 pnpm 的决策](2026-10-07-pnpm-is-a-bundled-runtime-component.zh.md)与[受控的依赖升级](2026-10-08-controlled-dependency-upgrades.zh.md)，同时保留 pnpm 12 迁移清单、Vitest 分组与每周调度节奏不变。
