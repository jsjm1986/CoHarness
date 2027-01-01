# @deepseek-ai/dsh-steward-tools

[English](README.md) | 中文

Gateway 通过 `HGW_STEWARD_TOOLS_PACKAGE` 仅在常驻的维护空间（Steward）挂载此插件。它提供 Runtime 只读诊断和独立的 PostgreSQL 审计工具。

<a id="diagnostics"></a>

请在仓库内开发该私有插件。npm 锁将必需的 Host 同伴依赖指向本地工作区包。部署后由 Host 在运行时提供相应服务。

## 只读诊断

可以问「哪个空间起不来了，和插件有关系吗？」智能体不带参数调用 `steward_diagnostics`，找出受影响的空间，在对话内说明影响、依据、尚未确认的原因和下一步。管理员无需指定 Runtime 或打开管理页。

可以问「哪些空间用了导出插件，哪些需要重启？」`plugin` 可填包名或本地化标题，填 `*` 可查看已选择或已安装的插件包。每页都包含本机汇总。只有当前进程的报告会附带重启提示。提示标明该空间最近一次要求重启的变更，涉及的插件可能与查找目标不同。查询按需执行，不会重启进程。

Gateway 优先返回故障空间，每页最多 12 个。结果包含本次运行中出错的插件示例，并自动核对首个故障普通空间的已保存设置与配置文件。智能体可以将 `nextOffset` 作为 `offset` 翻页，或将返回的 `runtimeId` 作为 `runtime_id` 核对其他空间。每次调用最多读取一个空间的配置。维护空间自身使用固定组合。

最后完成的启动步骤来自本次 Gateway 进程保留的最近一次失败记录。不能用旧代次的清单或当前资源压力推断之前的故障原因。证据不足时说明哪些情况还无法确认。

插件向 `POST /internal/runtime/steward/diagnostics` 提交当前会话和执行范围。Gateway 在读取前和返回前核验维护空间的当前启动代次，以及唯一、身份已验证的管理员、电脑使用权和维护空间授权。结果不包含配置正文、插件元数据、安装路径或异常原文。查询不会启动 Runtime，也不会调用 SQL 工具。

`protection` 说明下一次启动是否受限。变更待核对时，已运行的 Host 仍可提供服务。如果启动已暂停，需说明暂停原因、文件是否一致和仍待核实的事实。只有管理员核对已停止的 Runtime 配置后，才能授权下次启动重试一次。诊断结果不包含重试编号或文件指纹。维护工具不得通过 SQL 修改启动保护。

## 带审计的 SQL

- 注册 `steward_query`：经运行时自身的回环凭证调用 `POST /internal/runtime/steward/query` 执行一条 SQL（凭证材料不进入工具面）。
- 读语句(`SELECT`/`WITH`/`VALUES`/`TABLE`/`SHOW`/`EXPLAIN`）直接执行；其余语句先经会话内审批通道询问操作员，获批后把审批 id 一并交给 Gateway，由 Gateway 对照 `conversation_interaction_responses` 复核后再执行。
- `dry_run` 返回语句的 `EXPLAIN` 计划而不执行——写语句同样适用，因为不落任何改动，无需审批。
- `row_limit` 限制返回的读取行与 dry-run 计划行。Gateway 的结果大小限制可能更早截断任一种响应；工具会明确标记被截断的计划和读取结果。
- 取消工具会结束它到 Gateway 的请求。对 Gateway 已受理的语句，以 Gateway 记录的结果为准。
- 部分预检在记录日志前就会返回。Gateway 尽力将读取、试运行、拒绝和错误结果记入 `harness.steward_query_log`。已获批准的写操作与对应的查询日志、审计记录在同一事务中提交，任一记录失败都会回滚写操作。
- 注册 `steward:policy` 系统提示词节区，让模型知道自己运行在维护通道：受审计 SQL、只读事务、会话内写批准、留痕。

## 边界（如实限制）

- 工具和 Gateway 使用同一个语句分类器。修改数据的 CTE 或外层写语句进入审批通道。只读 CTE 使用读取通道。Gateway 对提交的 SQL 重新分类，并执行事务模式、精确审批绑定和语句上限检查。
- 工具无法制造审批：没有已批准的会话内审批，写操作失败关闭；审批 id 通过 `callId` 绑定到发起会话。
- 审批请求包含提交的完整 SQL，包括注释和末尾子句。工具详情尚未就绪时，审批界面也能显示待执行的语句。
- steward 运行时不能变更自身插件组装；`steward_query` 由部署 patch 挂载，不经过插件管理。
- 诊断工具不能授权、审批插件、激活版本或重启 Runtime。这些操作需要各自的授权流程。

## 测试

`tests/query.spec.ts` 覆盖语句分类与审批提示预览；`tests/composition.spec.ts` 覆盖注册、注销，以及有截断和无截断情况下的真实 dry-run 工具执行。执行器契约由 `steward-query.ts` 旁的 Gateway 测试覆盖。

无密钥的 [steward-query-truncation 快照](../../snapshots/session/steward-query-truncation/snapshot.yml)通过随产品提供的 headless profile 加载插件源码，并将诊断摘要和截断计划记录为模型可见的工具结果。从仓库根目录运行 `DSH_EXAMPLE_MODE=src DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t steward-query-truncation` 回放。

使用 `DSH_EXAMPLE_MODE=lib` 时，插件源码通过根工作区的开发依赖解析已构建的 Gateway 语句分类器。
