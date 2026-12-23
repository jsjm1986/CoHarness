# Agent Note: 项目 runtime 插件花名册覆盖

Status: implemented

[English](2026-12-23-project-runtime-plugin-roster-coverage.md) | 中文

## Problem

新部署节点上的项目 runtime 永远无法启动：期望状态 `running`、观察状态 `stopped`，永久如此。launch stamp 与 `plugin-management.ts` 都向每个项目 runtime 注入 `@deepseek-ai/dsh-project-questions-gateway`，但 `node-content-files.ts` 中节点内容的发布花名册——节点接受的内置插件白名单——遗漏了它，内容校验因此在启动前拒绝了该 runtime。该花名册是一份手工维护的镜像，其正本散落于另外两处；注入侧未来的任何新增都会重新制造同样的静默拒启。

## Decision

补齐花名册条目，并以 [node-content-roster-coverage.spec.ts](../../../../gateway/tests/node-content-roster-coverage.spec.ts) 将镜像机械化：该规格推导 launch stamp 注入标准项目 runtime 的插件集合，断言每个条目都被 `NodeProjectFiles.releaseRoster()` 接受，因此下一次遗漏会在 CI 而非生产节点校验中失败。该规格走的是真实组装路径——launch stamp 自身的项目 runtime 装配——而非一份复制的清单，因为复制的清单会重新引入它所要防范的镜像缺陷。

## Alternatives considered

**运行时从 launch stamp 派生花名册。** 单一权威清单能在构造上终结镜像问题，但花名册是安全白名单——节点内容校验必须独立于任何启动器碰巧请求的内容来枚举它接受什么，否则启动器缺陷就变成了白名单扩张。测试在保持两份清单独立的同时让分歧致命。

**静态注释交叉引用。** 注释不会执行；该缺陷的存在恰是因为镜像靠记忆维护。

## Consequences

该规格每次运行支付一次 launch stamp 组装，在 gateway 套件中为秒级。未来注入的插件必须有意更新花名册——这正是花名册存在的安全姿态——但失败现在会在 CI 中指名缺失条目，而非在生产中表现为无从解释的 `observed=stopped`。
