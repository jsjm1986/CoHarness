# Agent Note：重建 web e2e 的受管组合夹具基建

Status: proposed

[English](2026-12-04-web-e2e-managed-fixture-infrastructure.md) | 中文

## 问题

`apps/web/tests/plugin-administration.e2e.ts` 与 `apps/web/tests/personal-directory-refresh.e2e.ts` 在任务完成等待处确定性失败，本地 macOS 复现出与托管 lane 字节级一致的失败签名。它们既不是本分支回归也不是资源饥饿：失败链条上的每一环——`gateway-runtime` 的 `resourceBudgetRequired` 强制、`dsh-resource-budget` 中抛错的 `resourceBudgetOf`、`userdoc-gateway` 对 `executionAuthority` 的硬注入、PostgreSQL 硬依赖的 `NodeResourceBudget`——在 master 上字节级相同。2026-11-03 起落地 master 的安全波次（`5ebdb18cc9` 及后续）强化了受管执行：每个受管 runtime 必须激活资源准入 provider，而其协调器握手是夹具 gateway 无法服务的；同时 web-verification lane 在几乎所有 PR 上被 scope 排除——包括编辑过这些测试本身的 `c4b128dc63`（#375），其 lane 为 skipped。这笔债现在浮出，是因为本集成分支是数月来第一个真正执行该 lane 的全 scope 变更。

## 证据链

1. 本地复现托管失败的精确形态：安装对话框止于 `插件安装失败 / Managed execution requires its resource admission provider`；安装流拒绝导致 `立即启用` 按钮永不出现。
2. runtime 启动日志：`userdoc-gateway: pending (waiting for service: executionAuthority)`、`userdoc-http: pending (waiting for service: userDocs)`；用生产 `plugins/dsh-model-governance/cordis.patch.yml` 的插入集扩展启动 overlay 后，激活推进后以另一形态失败：`gateway-resource-budget: Resource coordinator rejected the operation`（SQLite 夹具 gateway 无协调器后端），`userdoc-gateway` 的文档传输对同一夹具失败。
3. 生产受管组合经启动时 governance patch 插入 `gateway-resource-budget`、`gateway-execution`、`archive-gateway`、`model-governance`，并把 `llm`/`subprocess` 的 inject 重接线到 `resourceBudget`；测试直接启动 `apps/cli/lib/bin.js`、overlay 只含 `gateway-runtime`，因此即使 `gateway-runtime` 强制提供 `resourceBudgetRequired` 也不存在 provider。
4. `NodeResourceBudget`（`gateway/src/node-resource-budget.ts`）硬依赖 `pg.Pool`；夹具 gateway 用 `openDb` SQLite，生产协调器无法直接接线。

## 方案

分层重建缺失的夹具基建，每层用快速本地循环验证（`DSH_SNAPSHOT=replay npx vitest run --config vitest.web.config.ts`，每轮约 60 秒）：

1. **内存版资源协调器**：在测试夹具内实现 `dsh-resource-budget/wire.ts` 的精确线协议——`POST /internal/runtime/resources/register` 按 `resourceRegistrationSchema` 返回 `{ nextSequence, policy }`，以及 `request`、`statuses`、`finish`，语义为立即准入。作为夹具 HTTP handler 与真实 `createGatewayServer` 并挂，并用全部生产 governance 插入集扩展启动 overlay，使 runtime 组合与生产真相一致。
2. **userdoc-gateway 的文档服务传输**：或实现传输消费的帧协议面，或在无真实文档服务时将测试组合限定到本地 userdoc 行——取决于验收工作流实际行使哪条行为。
3. 对 `personal-computers-fixture.ts`/`scaffold.ts` 启动路径重复组合真相审计；其任务完成等待的失败根因需在第 1 层落地后独立隔离，不得无证据假定同源。

## 已考虑的替代方案

- **把该 lane 或这些测试移出合并门。** 聚合门诚实地从 PR scope plan 推导必需集；因失败预存而开口子等于教 lane 红色可接受，并放弃 admin 安装工作流唯一的验收覆盖。
- **只扩 overlay 不建协调器。** 本地已证不足：激活越过缺 provider 错误后在协调器握手失败，因为 `resourceBudgetRequired` 使 provider 成为必需而非可选。
- **把生产 `NodeResourceBudget` 接入夹具。** 它需要 PostgreSQL 事务与竞争处理；web-verification lane 没有数据库服务，`pg-mem` 类赝品不实现协调器依赖的事务语义。

## 验收标准

- 两个测试在本地与托管 web-verification lane 以未改动的断言通过；夹具组合包含生产启动插入的每一个必需受管 provider，夹具协调器应答 `dsh-resource-budget/wire.ts` 的精确线 schema。
