# CoHarness 对齐 dsh-v0.3.0-rc.3 的 P0–P3 实施与回归记录

2026-12-16，分支 `codex/dsh-030-rc3`。本记录对照[阶段计划](UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)与[条目清单](../alignment/UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md)。本批只在隔离工作树中适配。生产数据、部署和产品版本均未动。[生效基线](../../scripts/upstream-sync.json)仍为 dsh-v0.2.2-rc.3。P7 前不使用本记录证明完整对齐。

## P0 起点

| 对象 | 固定值 |
| --- | --- |
| CoHarness | `cff0642573be2ac1086908b11a374a826ff26659`，核对时与审计起点和 origin/master 相同 |
| 上游起点 | dsh-v0.2.2-rc.3，`38a6a5c965aa99ab525161efb7cc5cf1fe62fced` |
| 目标 | dsh-v0.3.0-rc.3，`181d6850adc0aee018af2e4d66def7f42f23e3be` |
| 范围 | 10 个发布标签、5,179 个提交、3,890 个非合并提交。参见[增量审计](../alignment/UPSTREAM-AUDIT-dsh-v0.3.0-rc.3.md) |

用 `git rev-parse` 和 `pnpm run change-scope --base dsh-v0.2.2-rc.3 --head dsh-v0.3.0-rc.3` 复核区间。Node 24.22.3 的改动前定向基线为 89 个文件、2,165 项通过、5 项条件跳过。历史欠项中的真实模型、跨平台、部署、覆盖率和回滚不能凭旧记录签收。保留自研包归属，将新增本地差异的 `core/tool-executor-native` 和 `ptc-runtime/ptc-runtime` 从 tracked 改为 adapted，当前矩阵只同步对应归属。

## P1 基础和保护措施

| 主题 | 本地实施和保留决策 | 回归证据 |
| --- | --- | --- |
| ENV | 维持产品 Node `^22.19.0 \|\| >=24.0.0`、pnpm 11.28.11 与本地补丁。新增工作区引用写入锁文件。 | 冻结安装覆盖 395 个工作区项目。用可执行文件绝对路径核实 22.19.0、24.22.3、26.13.1。每版加载 macOS arm64 的 `system.node`，用 `node --import tsx/esm apps/cli/src/bin.ts --profile <名称> --dump-config` 导出 headless、web、sdk-minimal，构建后的 `apps/cli/lib/bin.js` 也按相同方式导出三套配置。各套配置的源码版和构建版输出在三版 Node 上均逐字节一致。旧版和 26 各有 108 项运行时定向测试通过。 |
| CDS | 按 [vendor 记录](../../vendor/README.md)移植事件分发语义及 HMR，保留本地 Loader、Include、noSave 和 Cordis 锁定来源。同步监听失败聚合，异步拒绝记录，已注销回调停止参与分发。 | `scripts/cordis-core-emit.spec.ts`、`scripts/cordis-core-events-removal.spec.ts`、`scripts/loader-volatile-update.spec.ts`、app-boot、plugin-manager、HMR 的定向测试覆盖真实启动、插件卸载、更新和失败。 |
| PRIV | 默认关闭会话日志。按[端点规则](../../packages/session/session-log-deepseek/README.zh.md)传入真实基址，清单为空只接受官方 HTTPS 或进程显式授权的主机。发送前复核撤权、停用与会话归属，禁用重定向，只确认实际发送字段。插件清单和会话正文分别启用。 | deepseek-llm-api-extensions、llm-deepseek、session-log-deepseek 等 21 个文件 608 项通过，覆盖本地模拟端点和实际 Loader。未向真实外部模型发送会话。 |
| NET | 保留 Gateway 的组织、项目、设备、进程代次与 HTTP 流。重试等待前中断旧流及挂起的翻页和确认，显式取消可停止等待。 | api/gateway 的 `control-retry.client.spec.ts` 和独立 Gateway 的 `tests/proxy.spec.ts`。代理测试的模拟回显进程只扫描独立空目录，保留实际策略插件。 |
| SAND | 不扩大 cwd 和额外目录授权。关联工作树核对共享 Git 目录、双向登记和实时写权限。现有 CUA native 驱动区分 SDK 失败、无效响应与取消。 | worktree metadata、removal、sandbox 及 sandbox-policy、sandbox-local 定向测试。既有 CUA 提供方通过模拟 SDK 和租约测试。上游按键释放、窗口选择、签名预览所属的新提供方未在本地安装，归 P6。 |

提前处理条目 5.27 时只在已建立会话收到可辨识的拒绝时恢复连接。新连接须配置及工具定义一致，调用重新经过执行策略，最多补发一次。连接不明、重连关闭或调用已取消时不重放。真实 MCP SDK 与本地 HTTP 夹具覆盖会话过期、定义变更与关闭重连。其余 MCP 集成仍归 P4。

提前处理条目 7.23。提问被撤回或队列条目消失时，只把未提交的编辑恢复到原会话已挂载的输入框，不自动发送。已确认、仍可继续回答的内容不重复恢复。账号、节点、会话绑定或写权限变化后禁止回写。先复现问题，再在 Node 24.22.3 运行 ui-conversation 和 ui-user-questions 的 14 个测试文件，224 项通过。用真实 Web 组合、HTTP/SSE 和 Chromium 回放[队列与提问](../../apps/web/tests/queue-actions.e2e.ts)，Node 24.22.3 通过 5 项，22.19.0 复跑新增场景通过。核对[可访问性快照](../../apps/web/tests/snapshots/queue-actions/recovered-draft.expected.md)、待投递队列和用户日志，确认没有重复发送。其余聊天界面工作仍归 P5。

## P2 会话、数据与投影

- SESS 由同一 SessionStore 下的 `ctx.sessionData` 构造、恢复、读取和折叠状态。准备与发布分开，旧所有者失效，派生在创建写入器前核对持久前缀和父源。测试覆盖写前取消、尾部追加、跨句柄可见、重开和派生。
- DB 使用标签原始 [JSONL v4 样本](../../packages/session/session-persistence-jsonl/tests/resources/upstream-preview-v4.jsonl)，Git blob 为 `b5b4da91cceaaa3626826958a3e8a4b01085b5c9`。明文与 Zstd 读取后向本地 v7 后继追加并重开，断言 v4 字节不变。上游 [SQLite v3 表](../../packages/session/session-persistence-sqlite/tests/resources/sql/upstream-schema-v3.sql)的 blob 为 `b5f4e510505faa542eb688a59a59b86337bafae8`，配合实际 application_id 与事件验证本地 v21 拒开，原库不变。没有隐式转换或降级。
- PROJ 将宿主状态与客户端视图分开。检查点恢复同时覆盖直接注册状态和公开投影，按单元跟踪首帧、修订、错误及变更通知。[消息类型记录](../../docs/persistence-changes/2026-12-16-coharness-message-sources.zh.md)涵盖时区与系统提示来源，9 个受影响的记录根只增加可选属性。事件信封与版本保持原值。
- 回归分组之间有交集。存储定向组 75 文件 2,407 项通过、2 项跳过。外来格式 9 项、跨后端句柄 185 项、检查点与状态 139 项、旧 Node 的数据和登记抽验 60 项通过。SDK 的 migration-v4、session-resume、subagent-fork-in-process、subagent-list-agents 四个场景均回放通过。投影与子代理联测 277 项通过。独立 PostgreSQL 结果另列。

## P3 Agent 与工具

- AG、CTX、SUB 在同一所有者下创建和恢复 Agent，保留非空旧配置。模型历史按来源记录系统指令，旧记录省略分段时按完整提示读取。已有历史可继续委派的前提是显式声明此能力，保留本地任务寻址和权限。步骤开始或输入提交失败时，除非用户显式清空，否则将尚未进入步骤的消息放回后续输入之前。两套 SDK 可在发起请求时指定时区。
- TOOL 将运行时注册表交给 `setRoot`，兼容既有调用方式。父调用令牌与执行宿主共同传递。Native 白名单仅限制显式配置的组合，空清单不公开工具。受限调用不能绕开执行策略。同名冲突只拒绝受影响的调用。审批期间同名工具被替换时，原审批不再有效。
- PTC 宿主、启动程序、工作进程及 SSH helper 使用协议 6。与目标运行时双向验证三种模式，混用旧协议 2 时首个程序前拒绝。保留 Python PTC，明确拒绝不支持的 `discardCompletion`。保留进程沙箱，会话、工作区根或沙箱变化需核对状态生命周期。
- FS 在本地、沙箱和 SSH 传递 `writeBytes`。搜索保留部分有效结果，提示不完整，对无效路径和行号取消卡片链接。保留本地 edit、str_replace_editor 与 sdk-minimal 限制，apply_patch 仍需显式开启。多文件补丁由 Git 轮次快照归集，不假装是单路径编辑。
- AG、CTX、SUB、TOOL 等 123 个文件 2,735 项通过。补齐动态注册冲突后，相关测试 612 项通过，源代码示例 10 个场景回放通过。Node 22.19.0 两组分别通过 150 和 268 项。Python SDK 的 test_run.py 通过 61 项，TypeScript SDK 构建版通过 3 个时区及历史场景。Python 客户端使用构建后的 CLI 在 Node 22.19.0、24.22.3 回放 sdk-minimal-in-history，核对时区、来源索引、增量内容和持久记录。
- PTC Node、Python、执行器和 workflow 组 52 文件 1,992 项通过、4 项条件跳过。FS、SSH 与审计相关组 62 文件 1,052 项通过、4 项条件跳过。搜索与 MCP 组 25 文件 438 项通过。PTC、CUA 和受限文件工具示例快照定向回放通过 24 项，另测受限场景 1 项通过。三版 Node 的编译版 SSH helper 通过本地传输替身完成二进制和持久调用往返。

## 提前核验的可靠性条目

| 发布条目 | 可复现路径 |
| --- | --- |
| 5.20 | [步骤前异常和后续输入](../../packages/core/agent-loop/tests/loop.spec.ts)与[恢复未进入步骤的批次](../../packages/core/agent-loop/tests/resume.spec.ts) |
| 5.27 | [只在明确过期且定义一致时重试](../../packages/mcp/mcp-client/tests/session-expiry.spec.ts) |
| 6.18 | [中断旧流及等待、丢弃迟到结果](../../packages/api/gateway/tests/control-retry.client.spec.ts) |
| 6.22 | [未处理的异步拒绝与回调异常](../../packages/ptc-runtime/ptc-runtime-node/tests/script-process.spec.ts)及[持久执行时的迟到拒绝](../../packages/ptc-runtime/ptc-runtime-node/tests/scoped-repl-evaluator.spec.ts) |
| 7.23 | [撤回提问和移除队列条目时保留草稿](../../apps/web/tests/queue-actions.e2e.ts) |
| 7.27 | [取消正在执行的工具、停止排队调用及排空日志](../../packages/core/tool-executor-ptc/tests/ptc.spec.ts) |
| 10.03 | [聊天和常规 Agent 的工具隔离、同名冲突及审批期间替换](../../packages/core/tools/tests/activation.spec.ts) |

## 跨 Node 版本验证

Node 24.22.3 和 22.19.0 各自运行下列 17 个文件，均通过 689 项、无跳过。命令从仓库根执行。在两次运行中，`node` 与子进程的 PATH 均指向同一选定版本。需要先装好工作区依赖并构建本机原生模块。

```sh
node node_modules/vitest/vitest.mjs run --maxWorkers=2 \
  packages/core/agent-loop/tests/loop.spec.ts \
  packages/core/agent-loop/tests/resume.spec.ts \
  packages/mcp/mcp-client/tests/session-expiry.spec.ts \
  packages/api/gateway/tests/control-retry.client.spec.ts \
  packages/ptc-runtime/ptc-runtime-node/tests/script-process.spec.ts \
  packages/ptc-runtime/ptc-runtime-node/tests/scoped-repl-evaluator.spec.ts \
  packages/core/tool-executor-ptc/tests/ptc.spec.ts \
  packages/core/tools/tests/activation.spec.ts \
  packages/session/session-log-deepseek/tests/upload.spec.ts \
  packages/session/session-persistence-jsonl/tests/draft-header.spec.ts \
  packages/session/session-persistence-sqlite/tests/sqlite.spec.ts \
  packages/core/session/tests/session-data.spec.ts \
  packages/experimental/worktree/tests/metadata.spec.ts \
  packages/fs/tool-fs-search/tests/integration.spec.ts \
  packages/boot/hmr/tests/package-reload.spec.ts \
  scripts/cordis-core-emit.spec.ts scripts/cordis-core-events-removal.spec.ts
```

另外对构建产物做了两项跨进程实验。各节点都运行本次候选代码，结果只说明 Node 版本间可以读写相同资料，不提供旧版产品降级保证。

- JSONL 使用上述 v4 样本的临时副本。22.19.0 读取前 7 个事件，确认尚未生成 v7。24.22.3 以写方式打开，追加第 8 个事件并落盘，随后 22.19.0 和 26.13.1 重新打开。逐个比对全部事件及原始字节，明文和 Zstd 均通过。
- 独立 Gateway 的 SQLite 版本为 12，与 Session SQLite 的版本 21 分开。使用锁定的 `better-sqlite3` 12.11.1，按各版 Node 的原生模块接口独立编译。在 22.19.0 和 26.13.1 各建一个合成用户库，24.22.3 更新同一条记录，创建方重读并验证多字节路径、外键和完整性。另用副本把版本标为 13，两个节点均拒开，副本字节不变。切换 Node 主版本时须安装匹配的原生依赖。

## 集成验证与放行条件

| 范围 | 当次结果及复测 |
| --- | --- |
| 根工作区 | Node 24.22.3 的 `pnpm run test --maxWorkers=3` 首轮通过 49,897 项、失败 47 项、符合预期的失败 1 项、跳过 153 项。修复后将全部 28 个失败文件放在一起，用 `vitest run --maxWorkers=2` 复跑，1,020 项全部通过。该结果不代表在最终代码上完整重跑全仓。 |
| 构建和静态检查 | `pnpm run build` 的 8 项全部通过。最后调整的 4 个测试文件改用真实 Session 或按解析入口构造消息，392 项通过，Host 类型检查及定向 lint 通过。`pnpm run lint:contracts-ready` 全仓通过。移除不用的断言登记，不增加豁免。最终 `pnpm run hygiene` 21 项与 `pnpm run doc-sync` 41 项全部通过。 |
| 升级记录 | `verify-upgrade-records` 核对 26 个记录文件。`verify-upstream-sovereignty` 在正式基线上通过，归属为 29 tracked、273 adapted、66 owned、2 replaced、69 upstream-only。 |
| 独立 Gateway | `pnpm run typecheck`、`pnpm run build` 通过。常规 `pnpm run test --maxWorkers=2` 通过 2,742 项、超时 2 项、条件跳过 969 项。复跑涉及的两个文件通过 95 项、跳过 4 项。回显和个人运行时夹具只计算各自子程序所在目录的指纹。保留真实策略，未放宽超时。 |
| PostgreSQL | `gateway` 下的 `pnpm run test:postgres` 首轮通过 1,748 项、失败 3 项、跳过 21 项。保留超时和快照约束。按文件复测，deployment-restore 4 项、administrator-runtime-control-transcript 与 runtime-personal-policy-transcript 共 4 项、model-administration-transcript 2 项通过。前两组交叉复跑时恢复演练还曾超时，低负载复跑通过。 |
| 管理界面 | `pnpm run build:admin` 通过，`gateway/admin-ui` 的 62 个文件共 829 项通过。 |
| Gateway 与宿主 | `pnpm run test:gateway:execution` 在另一临时数据库运行，41 项通过。 |

本地检查的测试数按命令分别列示，不累加重复覆盖。验证基于 macOS arm64。独立 Gateway 使用本地 PostgreSQL 17 与一次性数据库，已移除容器，未连接生产实例。会话格式 v0 至 v7 共 8 份参考记录通过，79 个持久化类型根与 33 条历史记录匹配。未跑全量覆盖率和全量快照。跨平台打包、实际远程 SSH、真实桌面、外部模型、Python 单文件发行版、部署和生产备份回退仍需专门环境。出现数据不可读、授权扩大或重复副作用时停止发布，保留现场。宿主与助手必须成套回退，保留所有已提交代。参见[回退步骤](UPGRADE-PLAN-dsh-v0.3.0-rc.3.md#验证与回退)。
