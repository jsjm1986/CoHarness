# 从 DSH 0.2.2-rc.3 到 0.3.0-rc.3 的增量审计

**截至 2026 年 12 月 16 日，建议将上游候选版 [dsh-v0.3.0-rc.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3) 固定为本轮对齐目标。** GitHub Releases 记录的发布时间为新加坡时间 16:22:41，发布标记为预发布。审计时 GitHub API 返回的 49 个发布记录全部为预发布。已核实远端标签与本地目标提交一致，未把标签之后的 master 提交计入本轮。

[实施计划](../plans/UPGRADE-PLAN-dsh-v0.3.0-rc.3.md)按依赖列出各批验收条件。[逐条对账](UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md)可按功能名、版本或迁移主题检索。[候选矩阵及提交清单](UPSTREAM-AUDIT-dsh-v0.3.0-rc.3.json)和[决策清单](../manifests/UPGRADE-MANIFEST-dsh-v0.3.0-rc.3.json)供后续实施复用。

## 审计结论

第一优先级是保住本地会话、权限和工具执行行为。建议优先回填可独立验证的错误处理、取消、断线恢复与数据授权修复。Session、工具注册表、PTC 需要成组迁移。代码审阅、状态面板和文档工具适合接入现有工作台。云语音、IM、可切换执行主机、电脑操作默认启用及自动续跑需要单独决定开放范围。

| 对象 | 固定值 |
| --- | --- |
| [当前上游起点](../../scripts/upstream-sync.json) | `dsh-v0.2.2-rc.3` · `38a6a5c965aa99ab525161efb7cc5cf1fe62fced` |
| [目标提交](https://github.com/deepseek-ai/deepseek-harness/commit/181d6850adc0aee018af2e4d66def7f42f23e3be) | `dsh-v0.3.0-rc.3` · `181d6850adc0aee018af2e4d66def7f42f23e3be` |
| 本地审计基准 | `master` · `cff0642573be2ac1086908b11a374a826ff26659`，初始工作树干净 |
| 本地版本 | [产品](../../VERSION) `0.3.0-rc.1`，[工作区根包](../../package.json) `0.2.1-rc.1.coharness.1`，各自独立 |
| 证据范围 | 完整 Git 区间、发布条目和指南归类、两端及本地树比较、关键源码与配置审查。未实施升级，未对目标进行产品级运行验收 |

[上一轮计划](../plans/UPGRADE-PLAN-dsh-v0.2.2-rc.3.md)记录了尚待确认的真实模型、用户旅程、平台、部署、覆盖率和回滚事项。要用当前证据重新核实。旧记录中的服务状态不能用来断言今天的运行情况。

## 十次发布

每行比较上一标签到该标签。十段都满足祖先关系。提交数可以相加，同一路径可能在多次发布中反复变化。表中发布日期为 UTC。各次发布的完整提交号、发布时间及说明摘要值见决策清单。

| 发布 | 日期 | 提交 | 非合并 | 路径 | 说明条目 | 主要变化 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| [0.2.2-rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.4) | 2026-11-17 | 8 | 6 | 395 | 2 | 模型异常响应、桌面分享创建 |
| [0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5) | 2026-11-18 | 5 | 3 | 433 | 1 | 官方模型检索路径调整 |
| [0.2.3-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.1) | 2026-11-22 | 2,343 | 1,629 | 7,496 | 75 | Git 插件源、工作树与评审、连接器、会话状态、PTC 持久化 |
| [0.2.3-alpha.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.2) | 2026-11-22 | 5 | 3 | 488 | 1 | Node 版本要求 |
| [0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3) | 2026-11-28 | 1,150 | 934 | 6,287 | 63 | 原生文档预览、语音、IM、工具注册表、React 19、二进制写入 |
| [0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4) | 2026-12-05 | 737 | 612 | 4,034 | 62 | SessionStore 与 SessionData、事件处理、续跑、连接恢复、日志外发 |
| [0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1) | 2026-12-11 | 744 | 561 | 3,912 | 44 | Agent 创建、状态注册、可切换主机、导入、助手预览和 pi-ai |
| [0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1) | 2026-12-12 | 21 | 15 | 693 | 147 | 自 0.2.2-rc.5 的汇总，核实最终组合及升级说明 |
| [0.3.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2) | 2026-12-14 | 68 | 43 | 5,537 | 5 | 电脑操作设置和签名、旧 agents 配置兼容 |
| [0.3.0-rc.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3) | 2026-12-16 | 98 | 84 | 713 | 6 | 电脑操作默认值、预览与输入清理、受限聊天工具 |

## 核算范围与覆盖

- [整个区间](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.2.2-rc.3...dsh-v0.3.0-rc.3)共 5,179 个提交。3,890 个非合并提交中，按提交标题首词统计有 1,174 个 fix、583 个 feat、393 个 refactor、66 个 perf。标题只用于检索，不能当作唯一缺陷或功能数。其余 1,289 个合并提交单独保留父提交及首父差异归属。
- 按旧归属清单，非合并提交中 1,628 个触及携带包，968 个归到新增上游包，408 个仅触及既有未携带包，33 个归到自有包，853 个未触及包目录。混合提交使用[仓库的优先归类](../../scripts/upstream-commit-inventory.ts)，每个提交只计一次，审查路径可跨多个主题。
- 禁用重命名检测后，15,834 条净变化含新增 6,955、修改 6,877、删除 2,001、类型变化 1。文本新增 950,334 行，删除 313,312 行，另有 44 个二进制路径。使用 50% 相似度并解除重命名对数限制可配出 1,271 对。配对只帮助追踪移动，不改变路径总数。
- 遍历非合并提交及合并提交相对第一父提交的差异，共触及 22,894 个不同路径。7,060 个在两个发布端点之间没有净变化，可能是中途撤回、改名或分支继承。另有 20 个最终路径只在合并差异中出现，候选矩阵逐一列出相关合并提交。8 个非合并和 6 个合并提交按上述口径没有路径变化，仍保留提交记录。
- 十版中文发布说明包含 406 条，英文区不重复计数。按条目建议分为 122 条必核、182 条适配、16 条保留、49 条暂缓、37 条排除。不同版本存在重复和汇总。另按目标树核对 144 份中文迁移指南及其英文对照。发布条目、指南、提交和路径分别统计。
- 499 个有净变化的矩阵行覆盖 462 个包目录与 37 个其他分组。按主要处置分为 158 个必核、178 个适配、73 个保留、58 个暂缓、32 个排除。另有 46 个仅在区间历史出现的分组。行级建议用于派工，同一目录内的具体行为可以有不同处置。以发布条目中的具体例外为准，例如暂缓引入新电脑操作组件，同时核实现有驱动的按键释放修复。

| 路径范围 | 数量 | 重点 |
| --- | ---: | --- |
| packages | 9,468 | 3,124 个 src 路径、2,813 个 tests 路径、462 份包清单及其余文档、配置和原生产物 |
| .agents | 2,461 | 记录路径变化，历史归档不作为当前实现依据 |
| snapshots | 1,169 | 核对模型输入、工具 schema、流式事件与界面输出 |
| apps | 1,065 | Web 510、CLI 116、桌面及其宿主和发布器 435、市场生成器 4 |
| docs | 893 | 迁移指南、生成目录与协议说明 |
| vendor | 323 | Cordis 及依赖、IM 相关来源，须保留本地调整 |
| scripts 与 .github | 341 | 构建、检查、测试基础设施和发布流程 |
| 其余 | 114 | benchmarks 58、Python 27、native 4、website 3、patches 3、根文件 19 |

## 最容易造成生产回归的差异

### 会话、数据和投影

| 证据 | 影响与建议 |
| --- | --- |
| [目标 Session](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/core/session/src/types.ts) 写入版本为 4，[本地](../../packages/core/session/src/types.ts)为 7 | 本轮上游起止均为 4。保留本地不可变代、相邻迁移、父来源及旧构建拒绝规则。上游同名 v3→v4 目录在本地已标为自有，仍需单独审阅 |
| [目标 SQLite](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/session/session-persistence-sqlite/src/schema.ts) 的 `SCHEMA_VERSION` 为 3，[本地](../../packages/session/session-persistence-sqlite/src/schema.ts)为 21 | 两套实现使用同一个 npm 名称。上游支持 JSONL 导入、事件 SQL 查询与归档，本地有压缩及独立修订号处理。不得互用数据库文件。建议延续本地所有权并登记同名例外 |
| [SessionStore](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/core/session-store/src/index.ts)、[SessionData](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/core/session-data/src/data.ts) 与 [持久数据服务](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/session/session-data-persisted/README.zh.md) | 上游把会话实例、数据和投影分开。迁移调用者时须保留[本地 PostgreSQL 提供方](../../packages/session/session-persistence-gateway/src/index.ts)的鉴权和落盘时序，以及 JSONL 与可选 SQLite 的差异 |
| [目标投影发布规则](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.3-alpha.4/session-projection-publication/guide.zh.md) | 本地已有逐事件帧。复核读操作提前推进、只读视图、失效单元和缓存恢复后的可见水位。重点比对 `5df13d15a5`、`3fcb45f8cd` 和 `75fa0c24fa`，不能据功能名称判断等价 |

### Agent、工具和执行环境

- **Agent 创建。** 目标将归属相关的创建和恢复集中到 `ctx.agents`。[最终实现](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/core/agent-loop/src/index.ts)仍有委派式 `create`，会接受旧 `agents` 键并警告后忽略。中途的严格拒绝被 `fa95a067ea` 改写。[本地组合](../../packages/bundle/base/cordis.patch.yml)仍显式写入 `agents: []`。先迁移有实际创建语义的配置、测试夹具和所有者上下文。对继承历史、无预设历史和子代理终止原因分别测试。
- **可调用工具。** [本地单执行器](../../packages/core/tools/src/index.ts)使用 `setExecutor`，[目标注册表](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/core/tools/src/index.ts)使用 `setRoot`。Native 和 PTC 包、根配置、Agent 可见集合、工具说明及错误分类同步改变。检查 [chat 限制](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.2/chat-tools/guide.zh.md)，确保插件启停不扩大受限模式的调用范围。
- **PTC。** [本地协议](../../packages/ptc-runtime/ptc-runtime-node/src/protocol.ts)为 2，[最终协议](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/ptc-runtime/ptc-runtime-node/src/protocol.ts)为 6。区间内也有 5 的迁移说明。目标改为持久 scoped REPL，新增限制 Node API 的选项，移除 Python PTC。重点核对 `fb6f430159` 与 `6a724ffc65` 的取消传播、程序结束与绑定释放，连同远端 helper 一起升级。
- **文件与工作树。** [本地工具](../../packages/fs/tool-fs/src/index.ts)已有补丁实现，缺省为关闭，[目标](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/fs/tool-fs/src/index.ts)缺省跟随 `edit`。二进制写入需要贯通 FS、沙箱和 SSH。核对 `5f3dc8397e` 的部分检索、`4e4a0f1bc2` 的远程写入、`a23f582932` 的工作树范围。目录上下文、进出工作树及关联 Git 元数据分别评价，保留 CoHarness 的目录授权。

### 模型、凭据和多用户产品

- **会话外发。** [本地 base](../../packages/bundle/base/cordis.patch.yml)用 `COHARNESS_UPLOAD_SESSION_LOG` 显式启用，并有紧急关闭开关。[本地扩展](../../packages/session/session-log-deepseek/src/index.ts)仅在列表非空时比较端点。[目标扩展](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/session/session-log-deepseek/src/index.ts)另有自定义主机许可和独立的子代理请求头。建议继续默认关闭，启用后同时核对最终目的地、授权、父会话标识与环境元数据。这里记录的是静态配置差异，未观察到实际传输。
- **模型与搜索。** 目标 pi-ai 依赖从 `^1.3.0` 走到 `^1.9.0`，[本地适配器](../../packages/llm/llm-pi-ai/package.json)声明 `^1.1.0`。对照自定义路由、目录外模型、工具切换后的签名、图片预算、超时与错误重试。OAR 的独立依赖和本地补丁需单独核验。[新检索路由](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.2.2-rc.4/web-search-deepseek-model-default/guide.zh.md)对官方模型可走辅助模型请求，其他模型使用 Search API。本地 base 固定 Search API，迁移不得覆盖已有显式选择。
- **鉴权与恢复。** 目标新增设备配对、登录入口、连接器及 CLI 账号管理。保留本地 Gateway、成员权限、受管设备和管理员审批路径。对照 `bd00924c79` 的代次切换和 `afad4cd500`、`e4f9506d5f` 的 MCP 失效恢复。现有 [MCP 连接实现](../../packages/mcp/mcp-client/src/generation.ts)需核验旧回调、重试幂等性和撤权。未确认结果的外部写操作不得盲目重放。
- **界面和文档。** 上游 Web 从 React 18 升至 19，[本地 Web](../../apps/web/package.json)已声明 `^19.3.0`，目标为 `^19.3.1`。重点检查插件分片、模块隔离、CSS 挂载、状态面板、草稿、未读和工作台复位。复用本地 [Forge](../../packages/experimental/client-ui-forge/) 与 [Documents](../../packages/client/ui-documents/)。Office 工具迁移到 `document_*` 时核对旧历史、文件域和 Linux 原生套件。`office-kit` 在本地与目标分别依赖 LibreOffice Kit 0.2.3 与 0.2.5。
- **电脑操作。** [最终默认配置](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/upgrade-guide/v0.3.0-rc.2/cua-default-enabled/guide.zh.md)在 macOS 和 Windows 启用内置组件。目标还修复了取消后输入释放、临时窗口识别、截图与预览。先验证本地已有驱动及实际安装路径。新增工具、投屏和云端语音均保留显式选择。

### 运行时及分包

[目标根包](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/package.json)要求 Node `^24.22.3 || >=26.13.1`，上游起点为 `>=24.9.0`，[本地](../../package.json)为 `^22.19.0 || >=24.0.0`。本次审计环境 Node 25.8.1 不在目标范围内。上游固定 pnpm 11.28.5，本地固定 11.28.11。不能据本地文档检查推断目标可在当前 Node 运行。

Cordis 的外部发布标识与仓库重定域包版本各自独立。上游发行说明引用 Cordis 4.0.0-rc.12。`vendor/cordis/package.json` 在本轮上游从 4.1.0 变为 4.2.1，本地为 4.0.5。按[同步规程](../../vendor/README.md)比对来源、事件分发、依赖解析、HMR 和清理语义。另审阅 native、IM 依赖、锁文件、二进制签名、构建脚本及第三方声明。

## 包归属与缺口

上游包目录由 374 个增至 443 个，新增 88、移除 19。按 `packages/<group>/<name>/package.json` 比较，本地 370 个目录中 299 个与目标同路径，71 个仅本地有，144 个目标目录没有同路径本地包。其中 10 个目标目录能在本地其他路径找到同名 npm 包。新增目录不能等同于全新能力。目标还改变了 25 个存续包的 exports 声明。完整名单见候选矩阵的 `packages`。

| 旧归属 | 涉及包目录 | 其中 src 变更路径 | 处置依据 |
| --- | ---: | ---: | --- |
| tracked | 31 | 18 | 仅 10 包触及 src，其余仍需复核配置、依赖与测试 |
| adapted | 271 | 1,788 | 逐项核对本地差异和消费者 |
| replaced | 2 | 9 | API Gateway 与会话持久化按行为移植 |
| owned | 2 | 24 | 核实既有 v3→v4 同名记录与新增 SQLite 同名冲突 |
| upstreamOnly | 69 | 533 | 检查本地替代方案与功能入口，保留不携带理由 |
| 尚未登记 | 87 | 752 | 逐包明确引入、由现有组件承接、暂缓或排除 |

目标移除且本地仍有的七个目录为 `core/tool-executor-native`、`core/tool-executor-ptc`、`document/tool-office`、`session/tool-working-directory`、`experimental/ptc-runtime-python`、`client/ui-settings-plugin-inventory` 和 `client/ui-settings-plugins`。先核对调用方和配置，再分别迁移或保留。尤其要检查 Gateway 管理页对插件设置和安装状态的依赖。

### 本地源码冲突清单

对 3,124 个包内 `src/` 差异路径做三方 blob 比较。上游修改的路径有 170 个本地仍等于旧基线、849 个本地另有实现、504 个本地无同路径文件。上游删除的路径有 191 个仍在本地，其中 134 个带本地差异，另有 155 个两侧均未保留。上游新增的路径有 1,250 个在本地不存在，另外 5 个已经被本地占用。逐包的 `sourceByChangeAndLocalBlob` 可以列出这些文件。路径不同不代表功能缺失。

| 同路径新增 | 上游用途 | 本地用途与处置 |
| --- | --- | --- |
| [插件目录](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/boot/plugin-manager/src/catalog.ts) | 推荐技能读取插件名称、说明与启用状态 | [本地管理入口](../../packages/boot/plugin-manager/src/catalog.ts)是带权限的 Typert Remote。保留现有查询，将推荐展示单独评估，不能覆盖管理接口 |
| [电脑操作类型](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/computer-use/computer-use/src/types.ts) | 导出提供方名称类型 | [本地类型](../../packages/computer-use/computer-use/src/types.ts)承载桌面占用、不可用原因与确认。合并类型导出并验证客户端确认路径 |
| [SQLite 源码](https://github.com/deepseek-ai/deepseek-harness/tree/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/session/session-persistence-sqlite/src) | `index.ts`、`schema.ts`、`sql.ts` | [本地目录](../../packages/session/session-persistence-sqlite/src/)的三个文件均不同，按本地物理格式维护，先做隔离副本验证 |

首次排查可按候选矩阵的 `localSearch` 搜索。会话创建与打开命中 360 个文件，旧工具类型及注册命中 234 个，状态与投影命中 100 个，Agent 工厂命中 99 个，PTC 协议和运行时命中 41 个。集合之间有交集，其中包含测试、定义和注释。优先核对 Gateway、已安装插件和运行组合，再按真实调用关系更新测试。

## 复核及证据限制

本次逐项归类所有发布条目，完整核查清单成员、路径与包归属，并对上述高影响代码做静态比较。未逐行审阅全部改动，也未对每个提交独立验证行为。所有候选行均保留待实施复核状态。`gateReplayComparison` 记录 30 个既有检查输入，22 个 blob 变化、8 个相同。更新前须核实每条本地回归用例。

[矩阵生成器](../../scripts/gen-upstream-alignment-matrix.ts)要求目标等于已登记的同步提交。[升级记录检查](../../scripts/verify-upgrade-records.ts)会从 Git 重算所有正式 v3 矩阵的完整路径，而 [CI 拉取脚本](../../scripts/fetch-upstream-baseline.ts)只准备已登记区间。规划期间用 `UPSTREAM-AUDIT` 保存候选矩阵和内嵌 `inventory`，避免使已有检出依赖尚未提升的目标提交。以下只读核对使用内存中的候选端点及审计时的包归属，要求两端完整历史。若检出缺少目标，先执行 `git fetch --no-tags upstream tag dsh-v0.3.0-rc.3`，再核对标签提交和祖先完整性。

```sh
pnpm run upstream-sync:report -- --tag dsh-v0.3.0-rc.3
pnpm run change-scope --base dsh-v0.2.2-rc.3 --head dsh-v0.3.0-rc.3
node --import tsx/esm --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import * as verify from './scripts/verify-upgrade-records.ts'
const path = 'upgrades/alignment/UPSTREAM-AUDIT-dsh-v0.3.0-rc.3.json'
const matrix = JSON.parse(readFileSync(path, 'utf8'))
const config = JSON.parse(execFileSync('git', ['show', matrix.local.commit + ':scripts/upstream-sync.json'], { encoding: 'utf8' }))
verify.checkMatrix(path, matrix)
verify.checkMatrixFileInventories(process.cwd(), path, matrix)
verify.checkInventoryCoverage(path, matrix.inventory, matrix, 'segments')
verify.checkActiveInventory(process.cwd(), path, matrix.inventory, matrix, {
  ...config, syncedCommit: matrix.target.commit, syncedTag: matrix.target.tag,
})
JS
```

每条非合并提交 `inventory.commits[i]` 对应 `nonMergeCoverage[i]`，合并提交直接携带父提交和归属。`releaseIndex` 从 1 起算，`rowIndexes` 从 0 起算。`rows[].cumulativeFiles` 构成净变化全集。`historyOnlyPaths` 仅用于追踪撤销、更名及分支交汇。`topic` 可关联同一版本决策清单的 `decisions[].id`，再查本地入口、验收用例、发布条目与指南。
