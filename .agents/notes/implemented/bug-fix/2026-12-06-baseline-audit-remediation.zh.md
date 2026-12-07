# Agent Note：跨 CI、Gateway、持久化、运行时、vendor 与 UI 的基线审计缺陷修复

Status: implemented

[English](2026-12-06-baseline-audit-remediation.md) | 中文

## 问题

对仓库的代码级审计识别出二十八项可复现缺陷，涵盖 CI 结果聚合、Gateway 生命周期与 PostgreSQL 查询、JSONL 会话持久化、ApiProxy 流式传输与文件监听、子进程准入与 Windows PID 校验、Python SDK 队列关闭、vendor 化的 Cordis 与 Loader 拆卸、客户端交付物生命周期、实验性插件拆卸与 worktree 回收、基准测试别名解析以及编译面文档。这些缺陷在并发负载、非 ASCII 检出路径或异常关闭下会导致静默失败、资源泄漏、授权或拆卸状态失配以及失真的 CI 结果。

## 决策

每项经复核确认的缺陷均在其所属模块内修复，并配套针对性回归测试：

- **CI 结果校验（`scripts/verify-pr-results.ts`）**：当基准测试范围触发时强制要求 `node-24-bench` 通过；对于未修改 Web 快照的纯 admin 拉取请求，允许 focused Web 快照作业为 `skipped`。
- **Gateway 与 PostgreSQL（`gateway/src/`）**：`SELECT pg_try_advisory_lock` 在返回前抛错或拒绝时无条件释放迁移咨询锁；`AccessInvalidator` 在异步 IIFE 的 `finally` 块内复位 `cancelling`，避免同步拒绝将取消状态永久卡死；`ConversationRepository.readHistoryIndex` 通过 `GREATEST(1, $3::bigint - 1)::numeric` 与确定性 `generate_series` 采样避免除零；推送通知分发在单个 `PoolClient` 上顺序查询项目级内容位置并正确路由项目投递；`launch-stamp` 校验 `project_id` 归属，`instances` 在禁用时停止运行中的实例；`deployment-data` 在不依赖用户记录的情况下校验隧道密钥归属；`admin-api` 拒绝格式错误的非空 JSON 请求体，同时保留空请求体归一化为 `{}` 的行为。
- **会话持久化与 ApiProxy（`packages/session/session-persistence-jsonl/src/storage.ts`、`packages/host/apiproxy/src/`）**：`backend.flush()` 等待并发句柄关闭排空完成，并在 `SessionHandleClosedError` 后向上抛出关闭失败；ApiProxy 正确处理冷启动空白响应、施加 SSE 背压、清晰上报乱序传输错误，并在排空同步完成时避免 `activeDrain` 卡住导致工作区文件监听器拆卸异常。
- **子进程与 Python SDK（`packages/subprocess/`、`python/sdk/src/deepseek_harness/client.py`）**：`subprocess` 在准入与规格解析阶段透传 `windowsConsole`；`subprocess-local` 通过校验 Windows 进程启动时间防止复用 PID 误判，并上报输出溢出关闭失败；Python SDK 客户端在有界队列（`maxsize=1`）上接力传递终止异常，确保运行时失败或关闭时所有并发等待线程都能被唤醒。
- **vendor 化的 Cordis、Loader 与 Include（`vendor/cordis/src/fiber.ts`、`vendor/loader/src/config/{entry,tree}.ts`、`vendor/include/src/index.ts`、[vendor/README.md](../../../../vendor/README.md)）**：fiber 更新守护加载中状态转换，条目拆卸处理导入中途移除，嵌套子树移除保留目标标识，include 写入尊重补丁目标。
- **客户端 UI、实验性插件、基准测试与文档（`packages/client/ui-deliverables/`、`packages/experimental/{claude-code-mods,worktree}/`、`benchmarks/tsdown.config.ts`、[docs/development.zh.md](../../../../docs/development.zh.md)、[AGENTS.md](../../../../AGENTS.md)）**：deliverables 在插件卸载时解绑会话级 `hostDescription` 订阅、在销毁后忽略 `resetHost()` 并按 key 序列化重叠的 `loadApplications` 读取；`claude-code-mods` 在 `storeDomain` 打开失败时清理缓存并解绑卸载副作用；`WorktreeReclamation` 按创建的逆序回收归档会话创建的全部自有检出并隔离单个检出失败；`benchmarks/tsdown.config.ts` 使用 `fileURLToPath` 解析客户端运行时垫片，使非 ASCII 与 Windows 路径都能可靠解析；开发文档准确反映双面 Host/Client 拆分包现状。

## 已考虑的替代方案

- **在 `agent-loop` 中将 `inbox.claim` 延迟到 `tools.resolve` 与 `systemPrompt.assemble` 之后**：拒绝——唤醒型 `followup` 与 `steer` 输入的同步领取属于既定设计，已由 `packages/core/agent-loop/tests/cancel.spec.ts`、`packages/core/agent-loop/tests/loop.spec.ts` 与 [docs/architecture.zh.md](../../../../docs/architecture.zh.md) 锁定；延后会破坏 `cancel({ keepInbox: true })` 与空闲引导语义。
- **改动其他经核实属于既定设计的审计项**：保持 `worktree` 洁净检查忽略 `.gitignore` 构建产物、保持 `plan-resource` 单次拉取缓存、保持 `request-scope` 单绑定行为、保持 `admin-api` 空请求体 `{}` 归一化、保持 `agent-loop` 先宣告后初始化顺序、保持 `session` 子代理提示词分层、保持 `ui-model-selection` `selectModel` 语义，以及保持只减不增的 `coverage-policy` 基线清单，避免破坏既有文档与测试行为。
- **按创建正序回收多个 worktree**：拒绝——连续调用 `worktrees.create()` 会把后续检出嵌套在先前 worktree 内部；先删除父检出会导致子检出孤立或让父检出表现为脏工作区。按最新优先的逆序回收可先洁净移除嵌套子检出再移除父检出。
- **向有界 Python 队列一次性压入 `N` 份终止异常副本**：拒绝——`maxsize=1` 的队列无法同时缓存多个哨兵；由每个被唤醒的等待线程继续接力放回终止异常，可在不阻塞关闭路径的前提下唤醒任意数量并发阻塞线程。

## 后果

- 每项确认缺陷均配备确定性单元或集成回归测试，并通过静态类型检查、lint、文档门禁与增量覆盖率验证。
- `scripts/no-unknown-casts.baseline.json` 中已清理三项退役的 `as unknown` 记录，且未引入任何新的 `as unknown` 断言。
- `vendor/README.md` 将 vendor 化的 Cordis、Loader 与 Include 修改登记为本地修改第 30 项，确保后续上游同步时显式保留或退役。
- 后续审计再遇到上述九项有意保留的行为时可直接引用本记录，避免重复质疑或误改受测试保护的行为。

## 验证

- 仓库静态检查：`pnpm exec tsc -b tsconfig.host.json`、`pnpm exec tsc -b tsconfig.client.json`、`pnpm run lint:contracts-ready`、`pnpm run test:docs`、`pnpm run verify-export-jsdoc`、`pnpm run verify-vendored-links`、`pnpm run verify-no-unknown-casts`、`pnpm run verify-third-party-notices`、`pnpm run constraints`、`pnpm run verify-coverage-exclusions`、`pnpm run verify-test-honesty` 与 `npm run typecheck --prefix gateway`。
- 针对性回归套件：覆盖 CI 脚本、Gateway 与 PostgreSQL 仓储、JSONL 持久化、ApiProxy、Subprocess、vendor 化 Cordis 与 Loader 组合、客户端交付物、实验性 `claude-code-mods` 与 `worktree`，以及 Python SDK（`uv run ruff check` 与 `uv run pytest`）。
- 增量 100% 逐文件覆盖率检查：通过 `scripts/incremental-coverage.ts` 校验全部已修改受测包源码。
- 真实入口验证：使用合法与非法结果负载直接运行 `scripts/verify-pr-results.ts`，并在非 ASCII 检出路径下验证 `benchmarks/tsdown.config.ts` 垫片别名解析。
