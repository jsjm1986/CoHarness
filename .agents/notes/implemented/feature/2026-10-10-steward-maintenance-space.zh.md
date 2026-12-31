# Agent Note: 维护中枢空间是携带常驻运行时的保留项目

Status: implemented

[English](2026-10-10-steward-maintenance-space.md) | 中文

## 问题

维护一个部署——检查数据库、调整管理端设置、准备代码改动——没有产品内通道；在普通项目运行时里做这些事会把维护耦合到工作区自身的生命周期：装一个插件就会重启正在干活的那台运行时。需要的是一个对话驱动的维护面，在普通运行时空闲、重启或出故障时仍然在线。

## 决定

保留的 steward 空间复用现有项目空间机制，而不是新增第三种运行时目标类别。`projects.kind`（`standard`/`steward`，迁移 051）标记保留项目，[每个节点拥有一个项目](../architecture/2026-11-07-per-node-steward-projects.zh.md)；准入、生命周期、工具面和审计叠加其上。[独立救援服务](../architecture/2026-12-09-node-owned-rescue-deployment.zh.md)补充此受管空间，不共享其 Gateway 或数据库依赖。

项目导入和 Git 工作区准备分别管理。[Gateway 配置](../../../../gateway/src/config.ts)合并显式保留目录和可选的 Git 来源。[目录策略](../../../../gateway/src/project-directories.ts)先复核每个显式别名是否仍指向启动时的目标，再使用去重后的排除列表。只配置 Git 来源的部署保留按需解析路径的行为。撤掉来源后，显式保留的目录仍受保护，管家也不会因此获得访问权。复用读取授权会给 Runtime 增加不必要的权限。

工作区在项目播种或 Runtime 启动前通过[有期限的 Git 辅助程序](../../../../gateway/src/steward-worktree.ts)准备。配置期限与 Gateway 退出信号会取消并等待本地子进程提供者管理的 Git 进程组结束，包括普通仓库钩子和终止升级。每次准备持有独立提供者，在已接收工作结束后销毁；经工具环境过滤后，钩子不会收到 Gateway 秘密。检出等待期间 Gateway 仍可响应。已有供给分支会选择分离检出，不重置其提交。其他 Git 失败保留原始原因及部分文件，不授予第二次检出的资格。

- **准入是叠加在管理员身份上的授权。** `steward_access_policies`（按用户、启用标记、版本栅栏的管理写入）持有第二道闸：持启用行的活跃组织管理员以 `rw` 进入，无授权的管理员和持有授权行的普通成员同样被拒。对非管理员的启用写入在授权事务内失败；每条准入路径都在读时复核角色，因此降级立即终止准入（授权行可以留在原地），迁移 052 删除历史死授权行。成员/邀请行按契约保持为空——对 steward 行的项目变更直接拒绝。叠加依据见[管理员叠加准入 note](2026-10-10-steward-admin-layered-admission.zh.md)。
- **运行时常驻且不能重启自己。** 启动播种项目并调用一次 `ensureRunning`；steward 目标的 systemd 单元渲染 `Restart=always`，空闲回收排除 steward 项目，进程控制遵循[维护中枢保留决策](../bug-fix/2026-12-09-steward-terminal-residency.zh.md)。插件状态与插件管理写入拒绝 steward owner，因此固定组装（`dsh-steward-tools` 经 profile 补丁）永远不可能从空间内部改变。
- **身份来自数据库而非请求。** steward 特权——特权单元渲染、回收豁免、查询端点准入——一律读取经实例仓储解析的 `projects.kind`，调用方传入的标记无法把普通项目提升为 steward。
- **运行时读得到它所维护的东西。** `projectRuntimeGrants` 给 steward 工作区投 `rw`，另加部署树的 `ro`（受管布局下是 releases 集合目录，否则是仓库根），以及 `HGW_STEWARD_READ_ROOTS` 里声明的根——通道因此能查看发布产物、日志与配置而不持有写权。Gateway 状态与凭据目录永远不会被投影。
- **模型知道自己是维护通道。** `dsh-steward-tools` 插件注册 `steward:policy` 系统提示词节区（位次 `STEWARD_POLICY` = 450），说明受审计 SQL 通道、只读事务、同会话写批准与留痕——不需要独立预设，因为该插件本来就只在 steward 运行时挂载。
- **客户端表面携带警告族身份。** 空间切换器用警告色（琥珀）渲染「维护」徽标、行内状态点与当前触发器描边；composer 工具行（`conversation.input.left`）内的警告色 chip（`StewardChip`）在空间中标记通道——只渲染两种形态（截半的 CJK 文字读起来像缺陷）：先裁贡献项的扩展座在内容溢出时发布 `data-clipped`，chip 依此恰好在适配点收为图标座而非猜测断点，其 tooltip（悬停/聚焦/点按钉住）陈述审计与写批准契约；steward 会话的录入框占位文案同样换成 steward 提示——hero（空会话）与停靠栏同样生效。两类标记跟随会话自身的 runtime 而非页面 scope：编码后的客户端会话键携带所属项目，`StewardChip` 经 `conversationProject` 对照 roster 的 `kind` 判定，roster 的 steward 项目集合另经 `projectUiPolicy.stewardProjectIds` 下发，`ui-conversation` 按 pane 解析占位文案而不必引入协作插件——持有其他 scope 会话的工作台分栏不再被标记；未编码的会话 id 与尚无会话的 hero 退回当前 scope 标记。所有标记一律读取账户上下文里的 `kind`/`steward` 字段——绝不看显示名——普通项目不受影响。
- **管理面把该通道做成一等列表。** `GET /admin/api/steward` 返回功能开关、已播种空间的名称/路径/运行时状态和每个成员的可授予/已授权/当前生效三元组与版本号；`/admin/steward` 页渲染准入规则、空间状态和逐成员的授予或清除失效授权控件，用户详情里的资格卡则拒绝向非管理员提供授权入口。
- **SQL 访问是受审计通道，不是进数据库的 shell。** `POST /internal/runtime/steward/query` 要求 steward 绑定 generation 的运行时令牌，在服务端重新分类语句，执行语句/行数/结果/超时限额，并把包括拒绝在内的每次尝试写入 `steward_query_log`。关键字分类只选择通道：判为只读的语句在 `READ ONLY` 事务内执行，因此 `EXPLAIN ANALYZE` 与可写 CTE 失败关闭而不是夹带写入。写语句另外需要同一 steward 项目会话内、仍具资格的管理员应答者授予的近期 `allowed-once` 交互批准；审批 id 上的 advisory 锁串行化写入方，使一次批准恰好放行一次已提交的写入，写入在同时写入审计行的事务内执行。

SQL 执行显式选择 PostgreSQL extended protocol，由服务端在执行前拒绝多条语句，防止语句退出只读事务。驱动的行监听器仅保留有序前缀，同时满足请求行数上限与完整 JSON 响应的 256 KiB UTF-8 字节上限，dry-run 计划也受限制。超出前缀的行和写语句的 `RETURNING` 行会继续读取，但不会保留驱动的完整结果数组；驱动仍会解码每个单独的行。审计保留完整命令计数。读取、预览、拒绝和失败日志仅在语句释放借用连接后再从连接池取连接，避免单连接池阻塞自身审计。写入成功日志仍保留在获批事务内。

steward 工具为读取结果和 dry-run 计划标明截断；`row_limit` 同时覆盖两种行来源。无密钥的 [steward-query-truncation 组合](../../../../snapshots/session/steward-query-truncation/snapshot.yml) 使用外部 Gateway 响应夹具运行插件源码，并在模型可见记录中固定截断计划。

## 考虑过但未采用

**把每次 Git 失败都重试为分离检出。** 分离检出解决的是分支名称已存在，不是取消、权限或检出钩子失败。检出前解析引用可保留分支历史，同时保留其他失败。

**`kind='maintenance'` 运行时目标。** 放弃：它要把目标判别联合扩展贯穿实例、插件状态、会话、审计、代理和会话键编码——用 schema 与 wire 扩张去重新推导项目空间已经提供的东西（独立 cwd、组装、会话、治理）。

**在 `admin-ui` 里做对话。** 放弃：管理端 SPA 没有会话与流式栈；steward 空间以零客户端运行时成本复用现有会话面。

**成员资格叠加在资格之下。** 以项目成员表的形式放弃——成员表为空时 `member OR admin` 会拒绝每个有资格的普通用户。空间改而把授权叠加在组织管理员身份本身之上；见[管理员叠加准入 note](2026-10-10-steward-admin-layered-admission.zh.md)。

**拆分 SQL 或依赖空参数数组。** 语句校验由 PostgreSQL 解析器负责；客户端拆分无法完整处理引号字符串、注释和过程体。当前驱动的空参数数组选择 simple protocol，不能阻止多条命令。

**所有查询都使用 SQL 游标。** 游标无法统一覆盖 `SHOW`、`EXPLAIN` 和写语句的 `RETURNING`。驱动的行事件覆盖这些命令，并保留事务与审计顺序。

## 影响

该空间无法在对话之外操作自身：组装被锁死，worktree 改动仍走普通 PR 与发版流水线；v1 刻意不带通用运行时调用代理与发版激活自动化——两者都在 Gateway README 中记录为延后项。本地监督在 Gateway 失效后保留活跃 Runtime，但不重启崩溃的 Runtime；正常本地退出按[保留决策](../bug-fix/2026-12-09-steward-terminal-residency.zh.md)保留维护中枢 Runtime。只有 systemd 提供监督下的自动重启。仅 PostgreSQL：SQLite 目录不建模 `kind`，`HGW_STEWARD=on` 只在实现了 `ensureSteward` 的后端上有意义。
