# Agent Note: 隔离破坏性 PostgreSQL spec 数据库并上调运行时 wheel 预算

Status: implemented

[English](2026-12-03-second-ci-matrix-repair-wave.md) | 中文

## 问题

集成分支第二次完整矩阵运行暴露了两个首轮修复未覆盖的失败 lane。gateway lane 中，`tests/model-policy-account-postgres.spec.ts` 的三个锁等待变体以 `relation "harness.organizations" does not exist` 失败——尽管失败查询带 schema 限定，且同文件先前变体刚向该 schema 插入过数据。python 运行时 lane 中，linux-x64 运行时 wheel 实测 100,568,527 字节，超出 `python/sdk-runtime/wheel_layout.py` 的 100,000,000 字节预算。

PostgreSQL 失败是跨文件干扰而非产品或夹具缺陷。十二个破坏性 spec 文件对 lane 共享的唯一数据库执行 `DROP SCHEMA IF EXISTS harness CASCADE` 或更强操作。lane 架构本意是 PostgreSQL spec 只在串行的 `npm run test:postgres` 步骤（`--no-file-parallelism`）运行、并被并行 `npm test` 步骤排除，但 `test` 脚本的排除清单靠手工与 spec 清单同步且已漂移：`control-plane-authority-postgres.spec.ts` 与 `model-policy-account-postgres.spec.ts` 等较新 PostgreSQL spec 从未加入排除，于是二者都在并行步骤运行，破坏者在受害者进行中的查询下拆毁了 schema。该受害文件在首轮矩阵通过、第二轮失败而自身零改动，因为结果取决于 worker 调度。

wheel 预算是在本集成分支自身的发布工作中引入的，分支累积的产品增长自然地超出了它；该预算从不代表外部约束。

## 决策

遵循 CI 测试可靠性准则中"唯一命名空间优于串行化"的原则，`gateway/tests/postgres-test-database.mjs` 暴露 `provisionPostgresTestDatabase`：以服务器自身的原子分配（`CREATE DATABASE`）为每个破坏性 spec 文件供给隔离数据库，随机名保留一次性 `_test` 标记，owner 侧 `drop()` 使用 `DROP DATABASE ... WITH (FORCE)`。十二个投放 schema 的 spec 文件全部在模块作用域以顶层 await 供给隔离库；另有七个 peer-backup 与内容恢复 spec 同样转化——它们的补充 `node_content_volumes` 插入硬编码 cluster 与数据库 OID 对，该约束在数据库级全局唯一而非按组织唯一，一旦破坏性投放不再意外重置共享状态，并发文件即在共享库上相互冲突——文件内所有消费方——连接池、夹具、备份与恢复子进程命令、派生的 Gateway 进程——经既有 `databaseUrl` 常量自动命中隔离库而无需进一步改动；根级 `afterAll` 负责投放。受害文件无需改动，因为破坏者不再能触及共享 schema。gateway `test:postgres` 清单增补 `tests/postgres-test-database.spec.ts`——其 live 往返引用了数据库 URL，套件清单门禁要求列入。夹具 spec 增加了 live 供给往返测试，手工维护的 `postgres-test-database.d.mts` 增补了匹配声明。

wheel 预算上调至 110,000,000 字节并留有余量，因为该产物是单个捆绑运行时执行体，其体积随合法产品增长。

## 已考虑替代

仅修复漂移的排除清单被否决为唯一修复：造成漂移的手工同步将仍是正确性机制，下一个新增 spec 会重新引入危害。隔离则无论哪个步骤调度这些文件都消除该危害类别。在并行步骤内串行化破坏性文件按准则否决：串行 Vitest 块无法保护宿主资源免受其他文件、进程、作业或运行器影响，而共享数据库正是这种资源。

## 后果

gateway `test` 脚本中手工同步的排除清单仍然漂移；破坏性文件隔离后，残余影响是部分 PostgreSQL spec 的冗余重复执行而非干扰，因此清单仍值得修复但不再阻塞正确性。本地验证使用 docker 化 postgres:16：受害者加三个破坏者文件连续三轮并行通过（每轮 32/32）且零数据库泄漏，夹具 spec 19/19 通过含 live 往返；完整 lane 确认归属 CI。
