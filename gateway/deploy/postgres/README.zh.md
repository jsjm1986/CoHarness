# 本机 PostgreSQL 控制面

[English](README.md) | 中文

本目录运行 Gateway PostgreSQL 控制面。它只使用一个 PostgreSQL 17 数据库：控制数据使用普通列，追加式会话事件使用 PostgreSQL JSON，大型本机文件继续保存为宿主机路径。不引入 MongoDB、Redis、对象存储或第二套服务层。Gateway 入口要求该数据库，且不会打开 SQLite。

## 本机启动

```bash
cd gateway/deploy/postgres
mkdir -p secrets "$HOME/harness-postgres-backups"
openssl rand -hex 32 > secrets/postgres_password
chmod 600 secrets/postgres_password
cp .env.example .env
set -a; . ./.env; set +a

docker compose up -d --wait
PASSWORD="$(cat secrets/postgres_password)"
ENCODED="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$PASSWORD")"
mkdir -p "$HOME/.config/harness-gateway"
printf 'postgresql://harness_owner:%s@127.0.0.1:%s/harness\n' "$ENCODED" "${HGW_POSTGRES_PORT:-5432}" \
  > "$HOME/.config/harness-gateway/database-url"
chmod 600 "$HOME/.config/harness-gateway/database-url"
export HGW_DATABASE_URL_FILE="$HOME/.config/harness-gateway/database-url"
cd ../..
npm run pg:migrate
npm run pg:check
```

加载 `.env` 前，先在其中调整宿主机备份目录与端口。

镜像同时钉死 tag 与 digest。PostgreSQL 只绑定回环地址，数据放在 Docker named volume `harness_postgres_data` 中。`secrets/postgres_password` 与 `.env` 均被 Git 忽略。

## Schema 与会话数据

`migrations/001_initial.sql` 创建单一 `harness` schema，包含身份、项目、实例、模型治理、用量、审计与会话表。`002_gateway_public_ids.sql` 保留导入的 SQLite 用户/项目数字，并在 UUID 继续只供内部使用时分配数字公共 ID。`003_project_collaboration.sql` 加入共享项目运行时归属、根继承对话可见性、参与者投影、审批/问题原子抢占，以及项目用量/额度主体。`004_conversation_event_json.sql` 把完整事件列改为 PostgreSQL `json`，从而保留包括转义 NUL 在内的所有合法 JSON 字符串，并移除 payload 表达式索引。`005_user_owned_projects.sql` 增加项目来源/所有者元数据和事务化邀请，使账户创建的工作空间与管理员登记的目录使用同一套控制面模型。`006_user_deletion.sql` 加入 `users.deleted_at` 时间戳和活跃账号部分索引，用于用户逻辑删除。`010_push_device_providers.sql` 记录每个 Android 注册使用 FCM 还是 JPush，并把 provider 纳入 Token 唯一性。`011_model_registration_events.sql` 新增不含敏感信息的个人 Provider/model 登记历史，供管理员只读统计。`012_document_catalog.sql` 增加组织级文档元数据、所有权、快照谱系、操作条目和历史，文件字节仍留在运行时根目录。`013_project_model_default_access.sql` 增加项目级默认规则，使新项目跟随可用的组织模型目录。`014_usage_attribution_status.sql` 增加已验证的项目发起人归属和明确的历史/价格覆盖状态，但不改变账务主体。`015_conversation_archives.sql` 增加组织级归档生命周期索引、个人运行时搜索投影、可重试的恢复/回收站/清理命令，以及可配置的回收站保留元数据。`017_document_trash_lifecycle.sql` 将文档目录状态扩展为活跃、回收站和永久清理，并记录恢复/清理时间与保留期限。`018_document_catalog_tenant_fks.sql` 将文档目录中的用户引用替换为带企业范围的复合外键，增加活跃修改时间和 trigram 搜索索引，并确保来自其他企业的导入或扩展 UUID 不能满足所有权或审计引用。`019_conversation_archive_file_cleanup.sql` 增加带租约和重试时间的本机归档文件清理台账，使文件系统暂时不可用时数据库清理仍可持久恢复。`020_user_preferences.sql` 保存账户级语言、主题和忙碌 Enter 偏好，支持 revision 校验与旧设置文件惰性迁移。`021_project_ui_policy.sql` 增加项目主题策略。`022_project_model_providers.sql` 增加项目 Provider 配置、模型目录、加密凭据和项目配置 revision。`023_user_conversation_display_preferences.sql` 增加账户级对话宽度和字号偏好。会话 envelope 把可查询字段（`session_id`、`seq`、事件类型和时间）放在普通列中；完整的结构化 Harness 事件存入 `conversation_events.event`，可搜索文本则使用专用投影表。连续 chunk 继续由现有 Harness 持久化路径打包，不会把每个 token 写成一行 SQL。

图片、归档、生成文件和超大工具输出继续留在本机文件系统。`content_files` 记录用户或项目归属、本机路径、SHA-256、字节数和媒体类型。SQLite 导入器只迁移 Gateway 控制面，绝不导入既有 JSONL 会话日志。个人运行时保留其配置的本地持久化；新的共享项目运行时使用经过认证的 Gateway `SessionPersistence` 提供方，并把完整 Session header/事件存入这些 PostgreSQL 对话表。

`012_document_catalog.sql` 创建文档目录索引。`017_document_trash_lifecycle.sql` 增加可恢复回收、终态清除及保留时间；`018_document_catalog_tenant_fks.sql` 按组织限定目录索引引用。`075_document_incarnations.sql` 分别保留运行时实例和回收操作标识，允许保留版本与活动替代文件共存，并记录绑定单个根及作用域的有序投递检查点。`019_conversation_archive_file_cleanup.sql` 保留带租约的归档清理重试。

迁移 `016_session_content_and_drafts.sql` 增加事务内可见内容水位、按 scope 限定的一小时浏览器草稿 reservation，以及仅维护视图使用的 `empty-draft` 归档记录类型。既有行会从事件 JSON 回填；含转义 NUL 的历史事件 JSON 会在不对该值使用 JSON 运算符的情况下采用保守归类。任何行进入回收站前都必须先由管理员审查维护预览。

迁移 `023_user_conversation_display_preferences.sql` 增加可空的账户级对话宽度和字号列。NULL 保留现有默认值，因此该迁移不会重写对话事件，也不会改变已有的设置选择。

迁移 [030](migrations/030_execution_identity.sql) 保存运行时作用域内的 Session 谱系、不可变的已认证输入记录和只增不减的执行发起人集合。输入消费只标记首次准入，不能改变创建者、内容哈希或继承的发起人。初始继承哈希与按接收消息保存的转送记录使重试保留后续归因。这些记录在运行时重启后仍然存在，并在账户访问被撤销后保留历史用量归因。它们必须与 Session 元数据和账务一起备份；个人 JSONL 正文仍在 PostgreSQL 之外。这些记录只包含标识与哈希，不包含消息正文或运行时凭据。

迁移 [096](migrations/096_execution_runtime_namespace.sql) 将持久 Runtime 纳入会话与凭据的唯一性和外键。独立 Runtime 可以保留相同的原始 Host Session ID。输入、执行范围、转发与桌面确认只继承会话已记录的 Runtime；未归属历史保持未归属。迁移保留现有输入 ID、参与人集合、哈希、时间戳与 Session JSONL 代际。共享该数据库的所有 Gateway 必须一同升级；旧写入者无法理解含 Runtime 的键。参见[升级指南](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/runtime-usage-execution-ownership/guide.zh.md)。

迁移 [160](migrations/160_resource_diagnostics.sql) 按原因累计调度拒绝次数，并记录占用进入未确认状态的时间。旧的未确认记录保留未知起始时间。原有登记函数签名仍可调用，诊断重载返回观测到的阻塞来源和额度状态。占用时长和心跳均不能触发许可释放。

迁移 [161](migrations/161_verification_hosts.sql) 新增独立的验证机登记表和按项目、操作人分配的授权表。新安装时两张表均为空，新登记的验证机默认停用。同一组织内，数据库禁止验证机与已登记的计算节点或普通 SSH 目标共用地址。撤权时通知对应节点，普通 SSH 会话保持连接。

迁移 [162](migrations/162_account_coding_view.sql) 在 `harness.user_preferences` 中增加可选的代码工作视图偏好及导入时间戳。账号没有明确选择时，首次偏好事务从该账号的个人设置文件导入布尔值 `ui-settings.enabled`。重置后默认显示代码工作视图。时间戳可防止后续读取再次导入旧选择。

迁移 [163](migrations/163_account_thread_messages.sql) 将跨对话消息权限保存在 `harness.user_preferences` 中。默认允许账号在同一项目或个人工作区内向自己的其他对话发送消息。跨项目发送和协作者之间互发消息各有独立开关，均需主动开启。

迁移 [164](migrations/164_document_catalog_invalidation_scope.sql) 为 `document_catalog` 触发的访问失效事件标记 `documentCatalog: true`，在继续立即中断活跃文档传输的同时，避免切断无关会话、事件流或触发变更的 trash/restore/move 响应本身。

迁移 [165](migrations/165_session_shares.sql) 新增组织级会话分享策略表（`harness.session_share_policies`）、限时会话分享授权表（`harness.session_shares`）与访客凭证会话表（`harness.session_share_guests`），并通过标记 `shareId` 或 `sharePolicy: true` 的访问失效触发器在不打断无关流的前提下实现即时撤销。

迁移 [166](migrations/166_browser_profiles.sql) 新增节点作用域的持久化受管浏览器身份表（`harness.browser_profiles`，保存明文 `fingerprint_config` JSONB、可选宿主机 Chrome 挂载元数据及 URL/DevTools 安全策略）、Runtime 级授权表（`harness.browser_profile_grants`）、单活独占租约表（`harness.browser_profile_leases`）、严格 FIFO 排队表（`harness.browser_profile_queue`）与身份审计表（`harness.browser_profile_audit_events`），并通过标记 `browserProfileId` 的访问失效触发器实现即时断开。

迁移 [167](migrations/167_session_share_policy_insert.sql) 在首次写入分享策略时使权限缓存失效。迁移 [168](migrations/168_shared_resource_queue.sql) 按节点和持有进程代次管理定时资源队列。迁移 [169](migrations/169_thread_message_policy.sql) 增加账号轮数偏好、个人 Runtime 覆盖、项目限制和一次性审核记录。已有账号保留原开关，默认自动三轮，到限后申请人工授权。

迁移 [170](migrations/170_thread_workspace_scope.sql) 将同一空间内的跨工作区权限从跨空间权限中拆出。账号默认值、个人覆盖和项目限制分别沿用该层原值，保留继承状态。此后两个开关独立保存。

迁移 [171](migrations/171_browser_queue_control.sql) 记录首次排队时请求的控制方，并防止人工接管期间因空闲而自动释放。已有队列记录默认由人控制。这两个字段只用于实时协调，治理恢复时不导入。

迁移 [172](migrations/172_temporary_browser.sql) 将临时浏览器绑定到所属节点和根对话。协调记录不含网站登录状态，治理恢复时不导入占用者标识。

迁移 [173](migrations/173_artifact_shares.sql) 记录独立的发布副本。[174](migrations/174_external_users.sql) 将外部身份与内部成员资格分开。[175](migrations/175_download_controls.sql) 新增下载策略和准入记录。[176](migrations/176_follow_artifacts.sql) 允许发布者主动选择跟随源文件更新。已有快照保持不变。

迁移 [177](migrations/177_plugin_start_guard.sql) 为每条 Runtime 分配记录新增可为空的 `plugin_start_guard` 字段。已有记录的初值为 SQL `NULL`。该 JSON 记录跟踪受管插件变更及其首次冷启动，文本表示最多占 4,096 字节。治理重建不导入这条节点本地记录，Runtime 保持停止，等待复核。

[迁移历史](../migration-history.json) 记录数据库域、版本、文件名和原始 SQL 字节的 SHA-256。各域已接受的历史前缀连同换行符一起保留。治理库的 [171](migrations/171_browser_queue_control.sql) 属于浏览器队列控制。遇到冲突台账时暂停升级，先查明来源。

[175](migrations/175_download_controls.sql) 已生效的校验值包含文件末尾的空行。Git 仅对此路径允许末尾空行，删除该空行会使历史检查失败。

每次新增迁移通过评审后，在对应域按顺序追加 SQL 文件和历史条目，补齐[发行必需文件](../required-release-files.txt)中的对应区段。治理库提高版本前先评审重建时各字段的处置方式。根据已批准的历史追加独立的[校验摘要](../../src/release-migrations.ts)。各域分别按顺序计算摘要，每行依次写十进制版本、文件名和小写 SHA-256，字段用制表符分隔，每行以一个 LF 结尾。在仓库根目录运行 `pnpm run verify-release-migrations`。

已执行的迁移必须与发布包中的文件名和校验值一致。161 对应验证机，162 对应代码工作视图。若账本在 161 记录代码工作视图或在 162 记录跨对话消息，升级会停止，迁移账本和账号数据保持不变。部署命令仍可能记录这次失败的操作。执行 163 后，回退包也必须识别完整的 163 账本。

从 159、任一受支持的 160、161 或 162 的加密治理备份重建到 163 时，Gateway 按源版本的列清单读取偏好，并为跨对话消息使用默认权限。162 及之后的备份保留代码工作视图选择和导入时间，163 的备份还保留三个消息开关。

## 从 160 升级

激活前在候选 Gateway 目录配置目标数据库和组织，运行 `pnpm run pg:deploy status`。账本停在 160 时，普通启动和 `pg:migrate` 会停止。核对迁移文件名和摘要，保留独立且已验证的数据库与受管文件备份。所有组织都须进入维护模式，等写入方全部停机或完成物理隔离后，再运行 `pnpm run pg:deploy apply`。确认状态中没有待执行 SQL、摘要差异或待移动记录，核验候选和回退包都能读取该账本后再退出维护。

部署命令只能通过 `pnpm run pg:*` 脚本调用，这些脚本固定传入 `--tsconfig tsconfig.run.json`。在 Gateway 目录直接执行 `node --import tsx` 会自动发现类型检查用的 `tsconfig.json`，其 paths 指向 `.d.ts` 声明文件，模块解析会在声明文件内的 `.ts` 再导出上失败。

| 状态 | 协调迁移的处理 |
| --- | --- |
| `migration_maintenance=resource` | 保留 160 及其资源准入记录，执行 161，创建空的验证机登记和授权表。 |
| `migration_maintenance=verification` 并显示 `migration_relocations=160->161` | 将匹配的账本记录移至 161，不重复执行验证机 SQL。保留原应用时间、机器和授权。在同一事务内执行缺少的资源准入迁移 160。 |

前序账本、SQL 身份、表列、字段类型、触发器的时机与条件、函数正文及设置或准入索引定义不符时，升级停止。验证机版本还要求 `verification_hosts.enabled` 的定义为 `boolean NOT NULL DEFAULT false`，已有验证机保留原来的启停状态。先排查安装包与源库记录，再决定是否重试。禁止修改已执行的摘要来绕过核验。两种历史的加密治理备份各自匹配原有清单，重建不导入验证机授权或临时诊断信息。使用 159 或 160 版本回退时，需要从对应的独立备份恢复。

## 导入 Gateway SQLite 快照

始终导入 SQLite 在线备份，不能直接复制正在使用 WAL 的数据库：

```bash
sqlite3 "$HOME/harness-gateway-data/gateway.sqlite" \
  ".backup '/tmp/gateway-before-postgres.sqlite'"

HGW_ORGANIZATION_SLUG=internal \
HGW_ORGANIZATION_NAME='Internal Harness' \
HGW_COMPUTE_NODE_NAME=mac-mini \
  npm run pg:import-sqlite -- /tmp/gateway-before-postgres.sqlite
npm run pg:check
```

导入器在一个事务内运行，并可对同一企业重复执行。它保留密码哈希、用户、项目来源/所有者元数据、挂载、停止状态的个人实例分配、成员、待处理和已完成的项目邀请、模型策略、价格、额度、用量、告警与审计记录。导入的邀请 UUID 由企业和 SQLite 旧邀请 ID 稳定派生，重复导入会更新同一行。Migration 3 会在需要时让每个既有项目创建者成为 `rw` 成员；除非 SQLite 行明确带有用户所有者，否则既有项目保持管理员发起来源。Gateway 启动时会用节点范围的 PostgreSQL advisory lock 串行化第一个空闲端口的分配，并从 `HGW_INSTANCE_PORT_BASE` 开始为已挂载的活跃项目创建缺失的运行时记录；删除的运行时实例行会释放其节点本地端口，schema SQL 不嵌入部署端口号。登录会话、锁定尝试、运行时/intake token 和既有 JSONL/Zstd 对话明确不迁移；用户需要重新登录，凭据会重新签发，个人 transcript 继续留在原会话目录，协作 PostgreSQL 历史从切换后新建的项目 scope 对话开始。

账号额度采用与 SQLite 读取相同的规范十进制账号键。未生效的数字别名计入导入报告的 `skippedQuotaAliases`，不会成为有效额度。每次重复导入会恢复源库账号的额度覆盖，没有规范行时恢复继承，并保留仅在 PostgreSQL 中存在的账号。无效额度 ID 或缺失账号会回滚导入。[额度升级指南](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/model-administration-authority/guide.zh.md)说明如何配置确实需要的替代额度。

SQLite 导入接受 schema v7 与 v9，且不修改源文件。v7 源中的所有用户都以未授予 Auto 审查资格导入；v9 源保留显式资格值，字段缺失或无效会被拒绝。PostgreSQL 迁移 [031](migrations/031_auto_review_eligibility.sql) 增加默认 false 的用户授权，并将资格变更纳入既有访问失效触发器。

迁移 [032](migrations/032_desktop_qualification.sql)–[042](migrations/042_webhook_repository_filter.sql) 覆盖受管执行面：桌面资格策略与逐会话确认（032/033）、按用户终端资格策略与可撤销的终端会话授权（034/035）、Webhook 投递回执与受理窗口（036）、把每个已见 Provider 投递 ID 绑定到同一回执的正文防重放别名（037）、SSH 目标登记与按用户资格策略及项目共享（038）、管理员管理的 Webhook 端点——保存结构化 Provider 规则、执行账号与运行时目标、受理限值、防重放窗口和只写 AES-256-GCM 签名密钥（039；同时向 `webhook_delivery_receipts` 增加供管理员重跑的已验证事件载荷）、让恢复的会话停留在已登记主机并阻止草稿预留跨目标落盘的会话级 SSH 目标绑定（040）、保存维护窗口、写者收敛纪元、操作台账与备份登记表的部署控制面（041），以及端点的结构化 `owner/repo` 仓库筛选（042）。资格策略变更经既有访问失效外发通知已连接运行时重新解析，无需重启；Webhook 密钥仅在网关内部解密，不出现在任何管理视图。

迁移 [159](migrations/159_desktop_owner_generations.sql) 根据保留的桌面授权和排队请求，恢复各节点上每个用户或项目已记录的最高 Runtime 代次。节点字段只含 UUID 时，资源键中的组织必须与节点所属组织一致。已有的更高代次保持不变。

## Gateway 运行时与切换

运行中的进程需要 `HGW_DATABASE_URL_FILE`、`HGW_ORGANIZATION_SLUG` 和 `HGW_COMPUTE_NODE_NAME`。企业和节点必须已经存在并保持活跃。启动会在绑定 HTTP 端口前应用待执行 migration；PostgreSQL 或任一所选记录不可用时，`/healthz` 返回 `503`。

从 SQLite 生产库迁移时，先停止 Gateway，创建最终 SQLite 在线备份，对该冻结文件运行导入器，再应用 migration、创建 PostgreSQL dump 并完成恢复校验。只有这些命令成功后才能启动新 Gateway。验证重新登录、`/admin` 资源与 API、用户/项目/模型/用量/审计视图、个人与项目运行时代理、项目 scope/可见性/参与者行为、`ro` 拒绝、项目额度/用量更新和私有 intake 端口，并确认冻结 SQLite 文件的修改时间不再前进。

回滚时停止 PostgreSQL Gateway，恢复切换前仍使用 SQLite 的 Gateway 产物，再把冻结的独立 SQLite 备份恢复到其配置数据路径，之后才启动旧产物。绝不能让两份产物同时承接用户流量，也不能把 PostgreSQL 写入反向导入 SQLite。再次尝试切换前，应单独调查或保留 PostgreSQL 数据库。

## 备份与恢复检查

```bash
npm run pg:backup
npm run pg:restore-check -- "$HOME/harness-postgres-backups/harness-YYYYMMDD-HHMMSS.dump"
```

`pg:backup` 生成 PostgreSQL custom-format dump，临时文件从写入首个字节起仅所有者可读，校验其目录后原子发布，默认只保留最新 30 份。`pg:restore-check` 把某个 dump 恢复到一次性数据库中，校验 migration ledger，然后删除该一次性数据库。`HGW_ORGANIZATION_MODEL_CREDENTIAL_KEY_FILE` 必须放在数据库之外并设置为 `0600`；migration 022 使用该部署密钥加密组织和项目 API Key，密钥丢失后这些凭据无法解密。

Named volume 与宿主机备份目录仍在同一台机器上，只能防逻辑误操作和容器损坏，不能防整机或磁盘损坏。在把它当作企业备份前，必须把成功的 dump 同步到第二台机器或 NAS。

<a id="private-maintenance-connections"></a>

## 私密维护连接

Gateway 维护操作和 `pg:deploy` 通过管道传递部署连接。原生 `pg_dump` 和 `psql` 的参数只含解析后的非密码选项，所选密码通过 `PGPASSWORD` 传递。Gateway 清理后的子进程环境仍保留明确允许的 PostgreSQL 凭据输入。这避免数据库密码出现在普通命令参数检查中；操作系统管理员及获准检查其他进程环境的进程仍可读取密码。

在维护执行主机上安装 C 编译器、PostgreSQL 客户端工具、libpq 头文件及开发库。Gateway 工作区依赖构建完成后，针对客户端使用的同一套 libpq 安装执行构建：

```bash
npm run build:pg-client -- --pg-config /path/to/postgres/bin/pg_config
```

适配器生成在 `gateway/lib/native/hgw-pg-client`，Windows 文件名带 `.exe`。`HGW_PG_CONNECTION_COMMAND` 可指定其他本机解析器命令。`HGW_PG_CONNECTION_TIMEOUT_MS` 限制本机解析与包装命令就绪等待，默认 `30000`，接受不超过 `2147483647` 的正整数。获准执行后的导出或 SQL 事务继续沿用原有取消生命周期，不受这个就绪期限限制。缺少适配器或包装命令不兼容时，维护操作失败，不发布备份，也不提交恢复 SQL。普通 Gateway 与节点代理构建仍不依赖 libpq 开发工具。

解析得到的 TLS 密钥密码、OAuth 客户端秘密和 SCRAM 密钥需要额外的私密凭据通道。内置适配器在暴露客户端参数前拒绝这些非空字段，不会丢弃它们或尝试更弱的认证。

部署连接指定数据库、账户与连接设置。连接目标应写入该值，不应依赖固定客户端参数覆盖未填写的字段。Libpq 解析 URI 与关键字语法、重复值、服务文件选择、环境默认值及密码文件回退。显式选定的密码保留包括换行在内的完整字节。解析会在实际客户端启动前发起并关闭一个非阻塞辅助连接；就绪期限也限制解析器启动与 DNS 工作。

自定义包装命令必须在 PostgreSQL 客户端的实际执行环境中运行 `hgw-pg-client`，并保持 stdin 和 stdout 为二进制。例如，将 `HGW_PGDUMP_COMMAND` 设置为 `docker compose exec -T postgres /usr/local/bin/hgw-pg-client pg_dump`，将 `HGW_PGRESTORE_COMMAND` 设置为同一前缀并以 `pg_restore` 结尾。在该容器内针对其自身 libpq 安装适配器。SSH 使用相应远端前缀，并禁用伪终端。`HGW_PSQL_COMMAND` 可显式指定 SQL 执行器，否则会将 `pg_restore` 配对为 `psql`。PostgreSQL 凭据环境转发及引用文件必须在执行主机上可用；Gateway 本机路径不足以让容器或远端电脑读取文件。POSIX 包装模式通过 `exec` 保持原生客户端的进程身份。Windows 维护使用本机解析器，再直接启动原生客户端。

数据库调用会添加 `--hgw-connection-stdin-v1=<32 个小写十六进制字符>`。Stdin 先包含四字节无符号大端 UTF-8 字节长度，再包含该长度的连接字节；连接最多一 MiB，禁止 NUL。适配器解析连接后，先输出精确的 `hgw-pg-client/1 <nonce>\n`，再输出原生客户端数据。Gateway 从导出文件中去掉该前缀，并在匹配成功前保留后续恢复 SQL。离线 `pg_restore` 检查和渲染不携带标记或连接帧。本机解析模式 `--resolve-stdin-v1 <nonce>` 通过私密 stdout 管道返回带版本和 nonce 的头部，以及有长度上限、由 NUL 分隔的 libpq 关键字／值；这些内容不会进入操作员输出。

取消会等待本机命令实际退出，并移除未完成的备份文件。Docker 或 SSH 载体可能与远端连接分离；事务恢复仍保留独立的数据库锁，并在修改与提交前检查确切的协调 lease。取消载体不证明远端 SQL 事务已经停止。参见[维护决策](../../../.agents/notes/implemented/architecture/2026-09-25-gateway-deployment-maintenance.zh.md)。

## 测试

只有显式设置 `HGW_TEST_DATABASE_URL` 才会启用集成测试：

```bash
HGW_TEST_DATABASE_URL="$HGW_DATABASE_URL" \
HGW_TEST_SQLITE_FILE=/tmp/gateway-before-postgres.sqlite \
  npm run test:postgres
```

测试会删除所提供测试数据库中的 `harness` schema，绝不能指向生产库。覆盖内容包括不可变 migration（含管理员管理的 Auto 资格与跨连接失效通知、转义 NUL 回填回归、账户偏好迁移与 revision 冲突、账户级对话显示偏好、项目主题策略、项目 Provider 配置与模型目录、加密项目凭据隔离与就绪状态、文档回收站生命周期字段与保留索引、带企业范围的文档复合外键、归档文件清理台账）、未知 migration ledger 拒绝、企业隔离、任意字符串 Session ID、包含 NUL 字符串的完整 JSON 往返、连续序号约束、并发批次幂等、嵌套工具结果搜索、包含项目邀请的可重复 SQLite 导入、根继承协作 ACL、贡献投影、交互竞态、从空节点配置端口基准分配共享项目运行时、项目文档所有权与谱系、个人 Provider/model 登记历史、项目默认模型授权、项目凭据/额度/用量、归档索引生命周期与保留策略，以及在线认证、用户、项目、节点实例、审计和模型治理服务。
