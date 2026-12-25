# Agent Note: CoHarness 对齐 DSH 0.3.0-rc.3

Status: proposed

[English](2026-12-16-coharness-upstream-030-rc3.md) | 中文

## Problem

上游将 Session 存储与状态拆开，并用注册表替代工具执行器。CoHarness 另有同名的 SQLite 实现。直接覆盖产品目录会改变哪些组件能写入历史数据或向模型提供工具。

## Proposal

按[升级计划](../../../../upgrades/plans/UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)依次审查相互依赖的模块。新实现与调用方达成一致前保留当前[包归属](../../implemented/process/2026-09-12-upstream-sovereignty-manifest.zh.md)。按[审计覆盖规则](../../implemented/process/2026-10-15-upstream-alignment-coverage-gaps.zh.md)，用[发布条目清单](../../../../upgrades/alignment/UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md)和[候选清单](../../../../upgrades/alignment/UPSTREAM-AUDIT-dsh-v0.3.0-rc.3.json)逐项对账。单独校验候选版本，使已有检出只需获取活动版本的历史。

## Alternatives considered

**规划时前移同步标记。** 包源码检查会直接使用尚未完成移植的目标树，计算增量所依赖的旧基线也会被替换。

**只看最后一次发布说明。** 最后一版集中在电脑操作，而会话归属、工具以及运行时要求的变化分布在更早的标签中。

## Acceptance criteria

每次发布的每个条目、变更路径与提交均有归属。前移基线前验证本地持久化与权限，测试旧配置和混合版本的工作进程，按实际包归属复核生成矩阵。发布另需部署和恢复证据。

## Risks

产品开发可能使实施基线移动，集成时须复核变化的调用方。保留现有写入格式，在写入前拒绝未知存储。源码中存在的提供方可能未在安装后的配置中挂载。
