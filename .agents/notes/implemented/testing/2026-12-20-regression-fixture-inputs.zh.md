# Agent Note: 隔离测试中的文件权限、编译器类型库和 Git 工作树

Status: implemented

[English](2026-12-20-regression-fixture-inputs.md) | 中文

## 问题

继承的 umask 可能阻止凭据测试创建权限过宽的文件，导致测试无法触发预期的拒绝路径。并发运行时，无关的浏览器类型声明和多个 Git 仓库也可能耗尽单项测试的时间。

## 决策

[凭据读取](../../../../packages/credentials/credentials-local/tests/local.spec.ts)和[迁移](../../../../packages/credentials/credentials-local/tests/migration.spec.ts)测试在私有目录中对合成文件显式设置 `0644`。迁移测试在原子替换后、提供方持锁读取前设置权限。

[插件记录测试](../../../../scripts/plugin-record-catalog.spec.ts)指定 ES2024 类型库。合成的 Session 类型不依赖 DOM 声明。结构提取器仍检查所有选中的类型库，并在实验记录声明变化前后比较常规持久化结构。

[工作树测试](../../../../packages/experimental/client-ui-forge/tests/local-head.host.spec.ts)为每种路径截断场景独立建库。截断后路径可能不存在、指向普通目录、落在当前工作树内或指向另一仓库的同名分支。四种情况下都必须排除未暂存文件。

## 考虑过的替代方案

修改进程的 umask 会影响其他文件。跳过类型库检查可能掩盖声明错误。放宽时限会让耗时异常更难发现。

## 影响

每个工作树场景都需要建库。若示例类型引入新依赖，测试需显式声明所需的类型库。生产编译配置、文件创建和迁移行为保持不变。
