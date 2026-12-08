# Agent Note: 在预检阶段强制校验工作区精确 override 一致并在 Dependabot 中暂留对应包

Status: implemented

[English](2026-12-08-workspace-override-coherence-and-dependabot-hold.md) | 中文

## Problem

[`pnpm-workspace.yaml`](../../../../pnpm-workspace.yaml) 通过无条件精确 `overrides` 锁定了 `zod: '4.4.3'`（因 4.5+ 变更了 `mcp-client` 消费的 `~standard` schema 类型）、`js-yaml: '5.5.0'` 与 `micromark-util-types: '2.0.3'`。Dependabot 的 npm 更新器既不读取也不修改 `pnpm-workspace.yaml` 中的 `overrides`。正如 PR #412（`zod` `4.4.3` 升 `4.6.7`）所示，Dependabot 把 74 个工作区 `package.json` 改写为 `^4.6.7`，而 `overrides.zod: '4.4.3'` 仍将 `pnpm-lock.yaml` 锁在 `4.4.3`；`pnpm install --frozen-lockfile` 依旧安装 `4.4.3`，`pr-scope` 放行全部 36 个 CI 车道（约 435 分钟算力），随后 `release-pack`（`verify-npm-install-layout.ts`）确定性报 `ETARGET: No matching version found for zod@^4.6.7`，并与 `subagent-claude-code.spec.ts` 一同失败。另外，PR #411 暴露了两处 Windows 覆盖率问题：JSONL 迁移测试在 V8 覆盖率磁盘 I/O 下受困于默认 1 秒 `vi.waitFor` 超时，以及 `windows-native` 按 `windows-coverage-shard-*-${{ github.run_attempt }}` 下载分片产物，导致 `gh run rerun --failed` 漏掉第 1 次尝试已通过的分片并以缺失分片清单的 `ENOENT` 失败。

## Decision

1. 在 [`.github/dependabot.yml`](../../../../.github/dependabot.yml) 中对所有被 `pnpm-workspace.yaml` 无条件精确 semver override 锁定且直接声明的包（当前为 `zod`、`js-yaml` 与 `micromark-util-types`）暂留全部三个 semver 层级（`version-update:semver-major`、`version-update:semver-minor`、`version-update:semver-patch`），并在 [`scripts/dependency-upgrade-policy.spec.ts`](../../../../scripts/dependency-upgrade-policy.spec.ts) 中直接读取 `pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 动态校验该规则，确保日后新增任何精确 override 时必须显式配置 Dependabot 暂留。
2. 扩展 [`scripts/verify-dependency-cohorts.ts`](../../../../scripts/verify-dependency-cohorts.ts)（在 `pr-scope` 选路之前及 `pnpm run constraints` 中运行的 `pnpm run verify-dependency-cohorts`），校验每个工作区清单中针对无条件精确 override 包声明的范围均被该 override 版本满足且与 lockfile 解析一致，在一分钟内拦截清单与 override 分裂。
3. 将 [`packages/session/session-persistence-jsonl/tests/migration-lifecycle.spec.ts`](../../../../packages/session/session-persistence-jsonl/tests/migration-lifecycle.spec.ts) 与 [`migration-verifier.spec.ts`](../../../../packages/session/session-persistence-jsonl/tests/migration-verifier.spec.ts) 中默认 1 秒的 `vi.waitFor` 超时放宽至 10 秒，消除 Windows V8 覆盖率磁盘 I/O 导致的偶发超时。
4. 在 [`.github/workflows/ci.yml`](../../../../.github/workflows/ci.yml) 中将 `windows-native` 的下载步骤改为 `pattern: windows-coverage-shard-*` 且 `merge-multiple: false`，在 [`scripts/coverage-partitions.ts`](../../../../scripts/coverage-partitions.ts)（`resolveCoverageArtifactRoots`）中按分片序号选择数值最大的运行尝试并校验每个分区的清单与 blob 归属唯一一致，并在 [`scripts/ci-workflow.spec.ts`](../../../../scripts/ci-workflow.spec.ts) 中固化该下载配置。

## Alternatives considered

- **仅修改 `subagent-claude-code.spec.ts` 试图接纳 Dependabot 的 `zod` PR。** 不迁移 `mcp-client` 并移除 `overrides.zod` 时，`pnpm-lock.yaml` 仍锁定 `4.4.3`，`verify-npm-install-layout` 必然因 `ETARGET` 失败。
- **在 `dependency-upgrade-policy.spec.ts` 里手写静态暂留包清单。** 新增无条件精确 override 时静态清单会静默过时；直接从 `pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 推导必留集合才能永久闭合漏洞。
- **从 Windows 分片产物名中去掉 `${{ github.run_attempt }}` 并使用 `overwrite: true`。** 覆写产物会销毁按尝试次序留存的诊断历史；保留按尝试命名的上传并在 `coverage-partitions.ts` 中按分片挑选最高尝试编号，即可同时正确处理首跑、`--failed` 分片或合并重跑及全量重跑。

## Consequences

Dependabot 不再为精确 override 锁定的工作区依赖提交必败 PR，`pr-scope` 会在拉起高开销 CI 车道前拦截任何与精确 override 冲突的清单版本范围，后续升级 `zod` 等受控包时将显式同步移除或更新 `pnpm-workspace.yaml` override，且对 Windows 覆盖率分片或 `windows-native` 执行 `gh run rerun --failed` 时能够复用先前通过的分片而不会混入旧尝试产物。本决策扩展了[受控的依赖升级](2026-10-08-controlled-dependency-upgrades.zh.md)，并与[预检校验 pnpm 版本一致并暂留自动升级](2026-12-08-pnpm-pin-coherence-preflight-and-dependabot-hold.zh.md)并行生效。
