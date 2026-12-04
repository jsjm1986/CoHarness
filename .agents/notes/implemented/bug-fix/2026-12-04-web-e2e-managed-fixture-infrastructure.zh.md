# Agent Note：重建 web e2e 的受管组合夹具基建

Status: implemented

[English](2026-12-04-web-e2e-managed-fixture-infrastructure.md) | 中文

## 问题

`apps/web/tests/plugin-administration.e2e.ts` 与 `apps/web/tests/personal-directory-refresh.e2e.ts` 在任务完成等待处确定性失败，本地 macOS 复现出与托管 lane 字节级一致的失败签名。它们既不是本分支回归也不是资源饥饿：失败链条上的每一环——`gateway-runtime` 的 `resourceBudgetRequired` 强制、`dsh-resource-budget` 中抛错的 `resourceBudgetOf`、`userdoc-gateway` 对 `executionAuthority` 的硬注入、PostgreSQL 硬依赖的 `NodeResourceBudget`——在 master 上字节级相同。2026-11-03 起落地 master 的安全波次（`5ebdb18cc9` 及后续）强化了受管执行：每个受管 runtime 必须激活资源准入 provider，而其协调器握手是夹具 gateway 无法服务的；同时 web-verification lane 在几乎所有 PR 上被 scope 排除——包括编辑过这些测试本身的 `c4b128dc63`（#375），其 lane 为 skipped。这笔债现在浮出，是因为本集成分支是数月来第一个真正执行该 lane 的全 scope 变更。

## 证据链

1. 本地复现托管失败的精确形态：安装对话框止于 `插件安装失败 / Managed execution requires its resource admission provider`；安装流拒绝导致 `立即启用` 按钮永不出现。
2. runtime 启动日志：`userdoc-gateway: pending (waiting for service: executionAuthority)`、`userdoc-http: pending (waiting for service: userDocs)`；用生产 `plugins/dsh-model-governance/cordis.patch.yml` 的插入集扩展启动 overlay 后，激活推进后以另一形态失败：`gateway-resource-budget: Resource coordinator rejected the operation`（SQLite 夹具 gateway 无协调器后端），`userdoc-gateway` 的文档传输对同一夹具失败。
3. 生产受管组合经启动时 governance patch 插入 `gateway-resource-budget`、`gateway-execution`、`archive-gateway`、`model-governance`，并把 `llm`/`subprocess` 的 inject 重接线到 `resourceBudget`；测试直接启动 `apps/cli/lib/bin.js`、overlay 只含 `gateway-runtime`，因此即使 `gateway-runtime` 强制提供 `resourceBudgetRequired` 也不存在 provider。
4. `NodeResourceBudget`（`gateway/src/node-resource-budget.ts`）硬依赖 `pg.Pool`；夹具 gateway 用 `openDb` SQLite，生产协调器无法直接接线。

## 决策
夹具基建分层落地，每层先在快速本地循环中验证（`npx vitest run --config vitest.web.config.ts`，每轮约 90 秒），浏览器断言才随之推进：

1. **组合真相**：启动 overlay 在 `gateway-runtime` 之外插入 `gateway-resource-budget`、`gateway-execution`、`archive-gateway`，镜像生产 governance-patch 插入集（`model-governance` 在夹具 profile 根下不可解析，且不承载本验收路径行使的行为）。
2. **内存资源协调器**：作为 `createGatewayServer` handler 面上的夹具 `runtime` handler，服务 `dsh-resource-budget/wire.ts` 的精确线协议 schema：`register` 按 `resourceRegistrationSchema` 返回 `{ nextSequence, policy }`；`request` 与逐操作 `statuses` 应答 `{ state: 'active' }`（即时准入）；`finish` 接受一切完成报告。`runtimeAuthorize` 认证夹具签发的唯一凭证并返回其 `RuntimeCredentialSubject`。
3. **管理面**：`POST /internal/runtime/plugin-management/authorize` 对夹具管理员应答 204；内存 desired-state、inventory、access 三 store 实现管理流程与 runtime 线协议共享的十进制 revision 乐观并发语义，浏览器经真实轮询端点观察安装进度。
4. **运营策略**：夹具凭证携带 `pluginInstallSources: 'registry,path'`——这一生产凭证字段缺失时会把受管安装静默限制为 registry spec，使本地 bundle 路径以 `install-source` 被拒。
5. **快照刷新**：`install.expected.md` 增补两行启动时启用行——清单渲染在 lane 停跑期间于 2026-10-24 获得的正当产品进化，已核证非分歧。

隔离这些层的诊断循环与层本身同样重要：向 runtime 直接 POST `installBundleStream` 的探针证明安装机械在源策略放行 path spec 后端到端健康（`changed: true, application: "applied"`），注意力由此从 runtime 转向浏览器侧观测面。一个诊断探针曾安装与浏览器流程相同的 bundle，产生误导性的 `already-installed` 拒绝——在共享夹具测试中只用只读观测做仪表化，或让变异探针跑在独立夹具实例上。

## 后果
- **文档传输实现**（`/internal/runtime/documents/*`）：无必要。`userdoc-gateway` 降级为警告、条目保持未激活，但组合照常重载、安装照常应用；验收路径从不读文档。早先的重载悬挂理论被直击探针证伪。
- **workspace catalog 与 archive snapshot 端点**（`/internal/runtime/workspace/catalog`、`/internal/runtime/archive/snapshot`）：runtime 把它们的 404 容忍为元数据降级；验收路径不依赖它们。
- **`personal-computers-fixture.ts` 组合审计**：`personal-directory-refresh.e2e.ts` 本地数秒内原样通过；该处无夹具缺口。其托管超时与 lane 内 CPU 饥饿一致——破损的兄弟测试的 runtime 进程永不静默——而非组合缺陷；这一区分只能由托管 lane 判决落定。

## 已考虑的替代方案

- **把该 lane 或这些测试移出合并门。** 聚合门诚实地从 PR scope plan 推导必需集；因失败预存而开口子等于教 lane 红色可接受，并放弃 admin 安装工作流唯一的验收覆盖。
- **只扩 overlay 不建协调器。** 本地已证不足：激活越过缺 provider 错误后在协调器握手失败，因为 `resourceBudgetRequired` 使 provider 成为必需而非可选。
- **把生产 `NodeResourceBudget` 接入夹具。** 它需要 PostgreSQL 事务与竞争处理；web-verification lane 没有数据库服务，`pg-mem` 类赝品不实现协调器依赖的事务语义。
