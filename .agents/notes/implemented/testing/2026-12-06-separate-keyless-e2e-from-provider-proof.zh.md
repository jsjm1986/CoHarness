# Agent Note: 将无密钥 e2e 集成套件从带密钥的 provider-proof 运行中分离

Status: implemented

[English](2026-12-06-separate-keyless-e2e-from-provider-proof.md) | 中文

## 问题

`vitest.e2e.config.ts` 通过单一通配符匹配 `packages/`、`apps/cli/` 与 `examples/` 下的全部非 Web `*.e2e.ts` 文件，带来了两重反向代价：25 个纯无密钥的 Loader、进程与协议集成套件（例如 `teardown-loader.e2e.ts`、`lease.two-process.e2e.ts`、`cache-loader.e2e.ts` 和 `web-agent-shutdown.e2e.ts`）只在带密钥的 `provider-proof` 作业中执行，导致确定性回归无法在本地无密钥检查或 `node-24-consumers` 中暴露；与此同时，`provider-proof` 重复执行了 `node-24-consumers` 已经验证过的全部 56 个 `*.expected.e2e.ts` 与 15 个 `built-bin-smoke` 文件。

## 决策

[无密钥 e2e 清单](../../../../scripts/keyless-e2e-suites.ts)与 [vitest.keyless-e2e.config.ts](../../../../vitest.keyless-e2e.config.ts) 负责两个无密钥 Vitest 项目：`integration`（25 个无密钥集成套件，通过 `pnpm run test:e2e:keyless` 执行）与 `built-smoke`（15 个 `built-bin-smoke` 套件，同时移除已删除的过时条目 `source-tool.built.e2e.ts`）。[run-gates.ts](../../../../scripts/run-gates.ts) 在 `ci-consumers`、`ci-consumers-scoped`、`ci-primary`、`ci-linux-primary` 与 `check-all` 的 `build` 之后以 `DSH_EXAMPLE_MODE=lib` 执行 `keyless-e2e`，并通过 `--config vitest.keyless-e2e.config.ts --project built-smoke` 执行 `built-bin-smoke`。`vitest.e2e.config.ts` 排除 `**/*.expected.e2e.ts`、`KEYLESS_INTEGRATION_E2E_SUITES` 与 `BUILT_BIN_SMOKE_SUITES`。[e2e-tier-separation.spec.ts](../../../../scripts/e2e-tier-separation.spec.ts) 强制要求每个 `*.expected.e2e.ts` 归属 `vitest.expected.config.ts`，并拒绝任何新增的纯无密钥 `*.e2e.ts` 仅停留在 `vitest.e2e.config.ts` 中。

## 考虑过的替代方案

**把 25 个无密钥 `*.e2e.ts` 文件全部改名为 `*.spec.ts`。** 这些套件会启动真实 Loader 与进程树，不属于插桩单元测试覆盖率分片，而且批量改名会无必要地扰动既有文档链接与 tsconfig 引用，故否决。

**继续把全部无密钥套件留在 `vitest.e2e.config.ts` 并在无密钥 CI 中运行 `test:e2e`。** `test:e2e` 混杂了依赖凭据自动跳过的在线测试、Chromium inspector 测试和按需启用的 SSH／PostgreSQL 测试，需要不同的 runner 环境，故否决。

## 后果

无密钥贡献者与 `node-24-consumers` 现在每次 PR 都会在 30 秒内执行全部 25 个无密钥集成套件，无需任何 API 凭据；`provider-proof` 不再重复执行 95 个已验证的无密钥套件，更聚焦于真实提供方与按需环境测试。新增纯无密钥 `*.e2e.ts` 套件必须在 `scripts/keyless-e2e-suites.ts` 登记，并由单元测试 CI 机械强制。
