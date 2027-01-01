# harness-gateway

[English](README.md) | 中文

DeepSeek Harness 公网化门户网关：PostgreSQL 支撑的登录/会话、用户/项目/目录授权、HTTP+WS 反向代理（把 Host/Origin 改写为实例回环地址）、个人与共享项目 dsh 运行时生命周期、`/admin` SPA 与 `/admin/api` JSON、协作对话、模型治理、用量核算与审计。设计与阶段计划见[设计文档](../.agents/superpowers/specs/2026-08-14-user-directory-permission-gateway-design.md)、[Phase 1 计划](../.agents/superpowers/plans/2026-08-14-gateway-phase1.md)与[项目制管理端](../.agents/superpowers/specs/2026-08-14-project-centric-admin-design.md)。

自动空闲回收要求确切进程代次提供新的受认证空闲判断，并明确设置 `runtime-execution.mode: on-demand`；默认保持运行。策略缺失、探测不可用、判断未通过签名验证，以及恢复接管后无法获取挑战凭据的进程，都会保留运行。PostgreSQL 最终空闲停止申请先锁定节点资源准入，再锁实例，重新检查活动时间和代次，并为排队、运行中或清理未确认的资源预留拒绝停止。新工作或者先获准并阻止释放，或者在停止意图提交后被拒绝。现有 HTTP 和 WebSocket lease 继续保护前台工作。定时器仍在原 Runtime 中运行，本版本不提供进程外定时启动。

## 工具链

- **Node 25**（`.nvmrc`；dsh 仓库 engines `^22.19 || >=24` 亦兼容）。`better-sqlite3` 与 `argon2` 是原生模块，ABI 绑定安装时的 Node 大版本——切换 Node 后运行 `npm rebuild better-sqlite3 argon2`，否则报 `NODE_MODULE_VERSION` 不匹配。
- `npm run dev` 通过 tsx 启动源码，`npm run build` 生成生产入口 `lib/index.js`。`npm run typecheck` 检查 Gateway 源码、测试及测试导入的 Runtime 模块。CI 运行 `npm test` 执行单元测试，运行 `npm run test:postgres` 验证 PostgreSQL。PostgreSQL 套件在 `HGW_TEST_DATABASE_URL` 指定的可丢弃数据库上串行执行，并替换其中的 `harness` schema。
- 以源码启动离线 Session 恢复 worker 时使用 Gateway 的运行时 tsconfig。生产使用编译后的 JavaScript 和该发布中已安装的 Runtime 依赖。
- PostgreSQL 夹具 URI 必须显式选择以 `_test`、`_accept` 或 `_acceptance` 结尾的数据库；检查的是驱动实际解析出的名称，凭据或查询字段中的后缀不提供资格。必需命令包含项目管理者、管理员、账户、邀请及删除 HTTP 回放。写入停止后，使用[组织清理函数](tests/fixtures/postgres-fixture-cleanup.mjs)从实体表中移除该夹具的记录，保留其他组织的数据。重置 schema 的迁移与恢复套件要求独占数据库。单独运行的 spec、诊断及子夹具使用同一选择器；必需启动夹具在运行时准备前拒绝缺失配置。
- 在共享主机上保留现有服务运行。启动和个人策略测试自行选择第一个 Runtime 端口。[接管检查](../.agents/notes/implemented/testing/2026-12-20-gateway-rehearsal-isolation.zh.md)验证调度恢复后的消息投递。
- 将 `HGW_TEST_RESTIC` 指向 Restic 可执行文件即可启用[对端恢复演练](tests/peer-backup-postgres.spec.ts)。审批和历史记录检查单独运行。在 Windows 测试机上，只有获准创建临时 SYSTEM 任务后才能设置 `HGW_TEST_WINDOWS_SCHEDULED_TASKS=1`。[测试脚本](tests/fixtures/windows-agent-task-arguments.ps1)确认本次任务、进程和目录均已清理才报告成功。
- 托管执行：在仓库根目录，将 `HGW_TEST_DATABASE_URL` 指向可丢弃的 PostgreSQL 数据库，再运行 `pnpm run test:gateway:execution`。它需要工作区和 Gateway 运行时依赖，先用普通 Node 检查编译产物的 Runtime 压力准入，再通过真实 Loader 和 HTTP 授权验证，无需模型 API Key；CI 在 Gateway 相关变更时于现有消费者任务中执行它。
- Web 生命周期：工作区构建后，在本目录运行 `npm run test:built-web-assembly`，并用 `HGW_TEST_DATABASE_URL` 指向名称以 `_test`、`_accept` 或 `_acceptance` 结尾的可丢弃数据库。`npm run test:local-web-assembly` 选择源码启动器。两者通过登录、个人／共享范围选择、不改变执行活跃时间的带修订资源 GET/HEAD、手动停止拒绝、Gateway 崩溃恢复与正常关闭验证发布的 Web 配置，无需模型 API Key。编译产物检查还会在隔离数据库中验证跨项目通讯，需要建库权限。CI 在消费者构建后运行该检查。在仓库根运行 `HGW_TEST_PG_BINDIR=<PostgreSQL-bin> node gateway/tests/run-node-content-postgres.mjs --web-assembly` 会为编译场景持有一次性本地数据库集群；`--assets` 选择聚焦授权和实时撤权的数据库套件。

`npm run build` 会把 Gateway 源码图生成到 `lib/`，并将相对导入改写为 `.js`；生产 supervisor 必须在同一个 release 目录中执行 `node lib/index.js`。源码 `tsx` 入口只用于开发和测试。

创建用户、项目、运行时文件或部署状态的夹具使用 `tests/test-config.ts`，并传入自己通过 `mkdtemp` 创建的目录。它在服务启动前将可写配置路径限制在该目录内；子进程使用同一份显式环境。解析器测试仍直接验证生产默认值。只覆盖 `HGW_USERS_ROOT` 并不能隔离项目运行时、密钥、备份或 systemd 单元文件。

浏览器验证在等待会话锁后重新检查当前账户权限与两个过期期限。登录签发和失败窗口检查在准入后使用当前数据库时间，等待不会缩短新会话有效期。已经完成的管理员降权会拒绝排队的管理请求；空闲和绝对期限均不包含到期时刻。参见[认证等待决策](../.agents/notes/implemented/bug-fix/2026-10-24-browser-authentication-lock-waits.zh.md)。

可通过[节点接入 API 和进程](docs/node-agent/README.zh.md)登记节点、查看出站连接状态，并显式验证到其他电脑现有 Gateway 的服务转发。仅连接成功不授予执行权限，也不确认写者已停止。转发复用同一项目的现有本机服务。[电脑权限后端](docs/node-agent/README.zh.md#computer-permissions)按电脑区分使用权及能力资格，迁移方式见[升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/computer-permissions/guide.zh.md)。启动时的实例分配修复要求目标电脑已获授权；可信 SQLite 导入保留所选电脑，且不重新打开已撤销授权。Admin 选择在现有页面和 API 调用中保留目标。切换电脑会保留当前页面、查询和片段；存在未保存编辑时保留原页面，并提供在新标签页打开准确目标的入口。用户界面的 Runtime 选择及部署验收独立于分配 API。

HTML 启动请求的远端响应丢失时，页面只读等待原账号、电脑、Runtime 和空间，不重复发送 POST。每次刷新重新检查当前使用权限和入口拓扑；就绪后跳转到确切目标，停止、撤权或分配迁移则结束等待。额外等待预算为 `HGW_RUNTIME_QUEUE_WAIT_MS` 加 `HGW_READINESS_TIMEOUT_MS`。等待到期不会干预后台启动。Gateway 重启后等待链接失效，且不会改变其他标签页的空间 Cookie。

所属 Gateway 会从不超过 1 MiB 的已认证 Runtime 结构化启动响应中去掉推测性的脚本预加载提示。浏览器可以先加载模块加载器，避免其他插件请求争用节点连接。完整 index 响应和更大的消息保留原始响应体。

## 配置（环境变量，见 src/config.ts）

已认证的 `GET /account/api/runtimes` 列出调用人的个人环境和获授权项目环境；`GET /admin/api/runtimes` 重新核验管理员资格后列出组织环境。两者均以 `items` 和 `nextCursor` 返回有界元数据分页；可选的 `limit` 和 `cursor` 查询字段选择下一页。读取不启动运行时、不探测节点、不扫描目录。环境 ID 跨普通进程代次变化保持稳定，已退役实例分配的身份仍保留记录。远端条目的 `routing: 'unavailable'` 表示无法在本地直接执行；受管分发通过所属电脑的[节点服务](docs/node-agent/README.zh.md#existing-gateway-services)执行，该服务默认关闭。可选的 `ids` 筛选接受最多 32 个以逗号分隔的 UUID，重新检查当前访问权，并将续传游标绑定到该组 ID，用于解析已保存的快捷入口，不枚举或启动电脑。

在账号接口中，`projectId=<项目公开号>` 可精确查找所选项目，即使它的 Runtime 尚未出现在已载入的分页中。项目成员资格、电脑使用权或当前入口范围不允许访问时，返回空页。

Gateway 入口页为启动失败后返回空间列表和加载下一页环境提供至少 44×44 CSS 像素的触控目标。

API 请求可通过 `dshRuntime=<环境 UUID>` 选择获授权的环境。显式环境选择优先于作用域 Cookie；与 `dshTarget` 冲突时返回 400。未知、不可访问和已退役身份返回 404，畸形 ID 返回 400，关闭转发时分配到远端的环境返回 503。现有属主选择要求只有一个获授权匹配；存在歧义时返回409。分配、配额、精确进程控制、私有存储及电脑本地数据参见[运行时隔离与管理](docs/node-agent/README.zh.md#runtime-isolation)。用户管理按账号返回一行；`runtimeCount` 汇总本机实例分配，没有唯一的本机 Runtime 时 `port` 为 null。

| 变量 | 默认 | 说明 |
|---|---|---|
| `HGW_PORT` | 8899 | 网关监听端口 |
| `HGW_DATABASE_URL` | （未设置文件时必需） | PostgreSQL 连接 URL；生产优先使用文件形式 |
| `HGW_DATABASE_URL_FILE` | （未设置 URL 时必需） | 包含 PostgreSQL 连接 URL 的 `0600` 权限文件 |
| `HGW_NODE_CONTENT_DATABASE_URL_FILE`、`HGW_NODE_CONTENT_VOLUME_ID`、`HGW_NODE_CONTENT_PGDATA` | 未设置 | 节点专用数据库连接文件、登记的数据卷 UUID 和 PostgreSQL 数据目录绝对路径。三项一并配置。 |
| `HGW_PROJECT_NAME_KEY_FILE` | 未设置 | 主入口专用的项目名查重密钥文件。仅组织已配置项目名策略时，备份和恢复才需要该文件。参见[组织内项目名设置](deploy/node-content/README.zh.md)。 |
| `HGW_DOCUMENT_OVERVIEW_DEADLINE_MS` | `1200` | JSON 文档概览的远端来源截止时间，单位为毫秒。浏览器渐进读取会先显示就绪的行，并以 `HGW_UPSTREAM_TIMEOUT_MS` 限制远端补齐时间。 |
| `HGW_PEER_BACKUP_CONFIG_FILE` | 未设置 | 密文备份仓库及后台任务的节点私有配置文件。 |
| `HGW_DATABASE_MAX_CONNECTIONS` | 20 | 业务池连接数上限 |
| `HGW_DATABASE_MIN_CONNECTIONS` | `min(4, HGW_DATABASE_MAX_CONNECTIONS)` | 业务池维持的最小预热空闲连接数（不超过 `HGW_DATABASE_MAX_CONNECTIONS`） |
| `HGW_DATABASE_MAX_CHECKOUT_QUEUE` | 256 | query、callback 与 promise 调用共享的业务池未完成连接获取上限 |
| `HGW_DATABASE_CONTROL_MAX_CONNECTIONS` | 6 | 就绪检查、租约控制及写入代次检查的保留池连接数上限，最多保留 2 条预热连接 |
| `HGW_DATABASE_CONTROL_MAX_CHECKOUT_QUEUE` | 32 | 保留控制池的未完成连接获取上限 |
| `HGW_DATABASE_CONTROL_TUNNEL_PORT` | 未设置 | 控制池和访问失效监听池专用的 PostgreSQL 回环转发端口。两个转发必须指向同一数据库。 |
| `HGW_DATABASE_ADMISSION_TUNNEL_PORT` | 未设置 | 就绪会话准入语句使用的独立治理库回环转发端口。端口须与业务和控制池不同，且指向同一数据库。 |
| `HGW_DATABASE_ADMISSION_MAX_CONNECTIONS` | 4 | 可选的准入连接池连接数上限。 |
| `HGW_DATABASE_CONNECTION_TIMEOUT_MS` | 5 秒 | 各连接池的最长连接获取等待时间 |
| `HGW_ORGANIZATION_SLUG` | `default` | 本进程选择的现有活跃 PostgreSQL 企业 |
| `HGW_COMPUTE_NODE_NAME` | `local` | 拥有挂载、端口和实例状态的现有活跃计算节点 |
| `HGW_INTAKE_PORT` | `HGW_PORT + 1` | 仅回环监听、Bearer 鉴权的用量 intake 端口 |
| `HGW_USAGE_TIME_ZONE` | `Asia/Shanghai` | 定义自然月边界的 IANA 时区 |
| `HGW_PUBLIC_ORIGINS` | `http://127.0.0.1:8899` | 逗号分隔的公网 Origin 白名单（CSRF 校验；https 时 Cookie 标记 Secure） |
| `HGW_TRUSTED_PROXIES` | `127.0.0.1,::1` | 逗号分隔的反向代理地址或 CIDR 网段；只有来自这些地址的 `X-Forwarded-For` 跳才会被用作登录限制和审计的客户端 IP；为空时不信任任何代理 |
| `HGW_SESSION_TTL_MS` | 7 天 | 服务端滑动空闲期限 |
| `HGW_SESSION_RENEW_INTERVAL_MS` | 30000 | PostgreSQL 登录会话续期间隔，最多为滑动空闲期限的一半。设为 0 表示每次校验续期。每次校验都读取当前权限。 |
| `HGW_SESSION_ABS_TTL_MS` | 30 天 | 服务端绝对期限及浏览器 Cookie 保留期限；不短于空闲期限 |
| `HGW_LOGIN_MAX_ACTIVE` | 4 | 每个 Gateway 进程同时处理的登录和当前密码验证数量 |
| `HGW_LOGIN_MAX_QUEUED` | 32 | 每个进程等待登录和验证的请求上限，超出后返回可重试的 503 |
| `HGW_USERS_ROOT` | `~/harness-users` | 用户目录根（生产 `/srv/harness/users`） |
| `HGW_PROJECT_RUNTIMES_ROOT` | `~/harness-project-runtimes` | 共享项目运行时由宿主拥有的 `$DSH_HOME` 根目录 |
| `HGW_PROJECT_QUESTIONS` | `on` | 为标准共享项目新提出的业务问题登记持久交接。设为 `off` 后仍可答复和恢复已登记问题。 |
| `HGW_PROJECTS_ROOT` | `~/harness-projects` | 管理员仅凭名称创建项目的受控根（`<root>/<name>`，mode `0770`；生产为 `/srv/harness/projects/admin`） |
| `HGW_USER_PROJECTS_ROOT` | `<第一个项目根>/user-projects` | 用户创建项目的受控目录根；生产为 `/srv/harness/projects/user-projects` |
| `HGW_PROJECT_PATH_ROOTS` | （`systemd` 必填） | 管理员宿主机浏览器显示且包含所有项目目录的逗号分隔、互不重叠 Linux 绝对根路径；禁止使用 `/` |
| `HGW_PROJECT_RESERVED_ROOTS` | （未设置） | 包含 1 至 64 个绝对目录路径的 JSON 数组。无论管家是否启用，项目浏览和导入都会排除这些目录。详见[项目保留目录](#project-directory-reservations) |
| `HGW_PROJECT_RUNTIME_USER` | `harness-project` | 项目 scope systemd 单元使用的专用 Linux 账户 |
| `HGW_PRINCIPAL_KEY_DIR` | `~/.harness-gateway/principal-keys` | 用于签发浏览器请求 principal 的仅所有者可读 Ed25519 密钥对 |
| `HGW_PRINCIPAL_ASSERTION_TTL_MS` | 30 秒 | 一份请求 principal 的签名有效期；事件 WebSocket 的每次授权仍以 30 秒为上限 |
| `HGW_STREAM_PRINCIPAL_RENEWAL_ENABLED` | `true` | 仅通过私有运行时 API 续租已登记的 mux/host WebSocket |
| `HGW_STREAM_PRINCIPAL_RENEWAL_INTERVAL_MS` | `10000` | 续租间隔，同时不超过当前签名剩余有效期的一半 |
| `HGW_STREAM_PRINCIPAL_RENEWAL_TIMEOUT_MS` | `5000` | 私有合批请求期限，同时不超过最早的签名到期时间 |
| `HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH` | `64` | 每批连接 ID 上限；不超过 1,024 的正整数 |
| `HGW_ACCESS_INVALIDATION_POLL_MS` | 1 秒 | 持久授权变更的兜底读取及重连间隔；通知与请求准入也会触发读取 |
| `HGW_ACCESS_INVALIDATION_HEALTHY_POLL_MS` | 15 秒 | PostgreSQL `LISTEN` 连通且游标追平时的低频对账间隔（不小于 `HGW_ACCESS_INVALIDATION_POLL_MS`） |
| `HGW_NODE_SERVICE_IDENTITY_CACHE_MS` | 5 秒 | 节点服务身份校验的失效联动缓存，包含同一次租约查询给出的受管主入口（`0`–`30000` 毫秒） |
| `HGW_EXECUTION_WATCH_HEARTBEAT_MS` | 15 秒 | 运行时执行监视流的存活帧间隔；必须为正数且不超过 2,147,483,647 毫秒 |
| `HGW_RUNTIME_CREDENTIAL_DIR` | `~/.harness-gateway/runtime-credentials` | systemd 用户/项目运行时加载的宿主私有凭据文件 |
| `HGW_ORGANIZATION_MODEL_CREDENTIAL_KEY_FILE` | `~/.harness-gateway/organization-model-credentials.key` | 用于加密组织和项目 Provider API Key 的仅所有者可读 AES-GCM 密钥 |
| `HGW_WEBHOOK_SECRET_KEY_FILE` | `~/.harness-gateway/webhook-secrets.key` | 用于加密 Webhook 端点签名密钥的仅所有者可读 AES-GCM 密钥 |
| `HGW_TUNNEL_CREDENTIAL_KEY_FILE` | `~/.harness-gateway/tunnel-credentials.key` | 加密管理端隧道 Cloudflare API 与运行令牌的仅所有者可读 AES-GCM 密钥；完整备份捕获此文件并随数据库恢复其字节；目标路径不同需要显式迁移 |
| `HGW_TUNNEL_STATE_DIR` | `~/.harness-gateway/tunnel` | 隧道工作目录；承载受管 `cloudflared` 安装 |
| `HGW_TUNNEL_STARTUP_TIMEOUT_MS` | `30000` | 等待所属连接器注册证据和临时 URL 的期限 |
| `HGW_TUNNEL_CLOSE_TIMEOUT_MS` | `5000` | 强制终止后的原生关闭等待；Gateway 进程另有整体关闭期限 |
| `HGW_TUNNEL_PROBE_INTERVAL_MS` | `25` | 私有注册文件轮询间隔，不得超过启动期限 |
| `HGW_CLOUDFLARED` | (unset) | `cloudflared` 二进制绝对路径覆盖；未设置时先解析受管安装，再查 PATH 与常见路径 |
| `HGW_RUNTIME_API_BODY_LIMIT_BYTES` | 64 MiB | 单次认证私有运行时 API 请求允许缓冲的控制 body 大小 |
| `HGW_ARCHIVE_RETENTION_DAYS` | 30 | 归档进入回收站后自动清理前的可恢复天数 |
| `HGW_DATABASE_STARTUP_RETRY_INITIAL_MS` | 1 秒 | PostgreSQL 启动连接暂时失败时的初始重试间隔，最大 2,147,483,647 毫秒 |
| `HGW_DATABASE_STARTUP_RETRY_MAX_MS` | 30 秒 | PostgreSQL 启动瞬时故障的最大重试间隔，最大 2,147,483,647 毫秒；认证和 migration 错误仍会立即失败 |
| `HGW_RELEASE_ROOT` | （未设置） | 受控部署的规范化不可变 release 目录；Gateway、CLI、策略插件和 `/healthz` 共用由目录名派生的 release id |
| `HGW_DSH_COMMAND` | 源码入口 `apps/cli/src/bin.ts web --no-open --port {port}` | 实例启动命令；Gateway 管理的运行时必须保留 `--no-open`，这样切换作用域不会打开宿主机本地运行时页面；设置 `HGW_RELEASE_ROOT` 时必须留空，由该 release 派生已构建 CLI 命令 |
| `HGW_DSH_REPO_ROOT` | 仓库根 | 解析源码运行入口；受控 release 模式下必须解析到 `HGW_RELEASE_ROOT` |
| `HGW_INSTANCE_PORT_BASE` | 42000 | 节点本地实例端口分配的包含下界（总是选择第一个空闲端口） |
| `HGW_IDLE_TIMEOUT_MS` | 30 分钟 | 实例闲置休眠阈值 |
| `HGW_READINESS_TIMEOUT_MS` | 30 秒 | 实例就绪等待上限，最大 2,147,483,647 毫秒 |
| `HGW_RUNTIME_MAX_STARTING` | 2 | 当前 Gateway 同时冷启动的 Runtime 数 |
| `HGW_RUNTIME_CATALOG_PAGE_SIZE` | 50 | 每页运行环境目录的最大行数，范围 1–200 |
| `HGW_RECOVERY_INSPECTION_MAX_ROWS` | 100000 | 未配置互备服务时，节点本地恢复检查的行数上限，必须为正整数 |
| `HGW_RECOVERY_INSPECTION_MAX_BYTES` | 67108864 | 未配置互备服务时，节点本地恢复检查的字节上限，必须为正整数 |
| `HGW_RECOVERY_REVIEW_PAGE_SIZE` | 50 | 每页治理恢复审核的最大行数，范围 1–200 |
| `HGW_RUNTIME_CATALOG_MAX_BYTES` | 131072 | 完整运行环境目录分页 JSON 的字节预算，至少 512；不可分割的超限条目返回 413 |
| `HGW_DRAFT_HISTORY_REVISIONS` | 16 | 每份节点草稿保留的最近前版本数，必须为正整数 |
| `HGW_DRAFT_HISTORY_BYTES` | 262144 | 每份草稿所有前版本序列化后的 UTF-8 字节上限，必须为正整数。当前正文单独保存 |
| `HGW_RUNTIME_MAX_RESIDENT` | 0 | 常驻与启动中 Runtime 预约的可选应急上限；`0` 禁用此上限 |
| `HGW_RUNTIME_MAX_QUEUED` | 32 | 等待冷启动准入的 Runtime 数 |
| `HGW_RUNTIME_QUEUE_WAIT_MS` | 30 秒 | 冷启动准入最长等待时间 |
| `HGW_RUNTIME_PREPARE_WAIT_MS` | `1500` | 冷启动 `/api/prepare/v1/*` 请求的服务端有界短等待上限，单位为毫秒（`0`–`5000`） |
| `HGW_RUNTIME_ASSET_CACHE_MAX_BYTES` | 32 MiB | 主入口内存中已鉴权远端不可变 `/plugins/*` 与带哈希 `/assets/*` 响应体的缓存字节上限（`0` 禁用缓存） |
| `HGW_PERFORMANCE_ENABLED` | `true` | 启用有界累计请求／进程诊断和受管 Runtime 的一元响应耗时；仅接受 `true` 或 `false` |
| `HGW_PERFORMANCE_OPERATION_SAMPLES` | 256 | 每个 Gateway 在内存中保留的对话和资源准入计时数量，最多 4096 条。管理员可用响应中的操作 ID 查询 `GET /admin/api/performance/operations?id=<uuid>`。 |
| `HGW_PERFORMANCE_EVENT_LOOP_RESOLUTION_MS` | 20 毫秒 | 原生事件循环延迟采样间隔 |
| `HGW_UPSTREAM_TIMEOUT_MS` | 30 秒 | 单次 HTTP/WebSocket 代理操作或已转发的指定作用域文档元数据请求等待运行时上游的最长时间，最大 2,147,483,647 毫秒 |
| `HGW_MODEL_DISCOVERY_TIMEOUT_MS` | 30000 | 浏览器发现模型的毫秒截止时间，涵盖凭据准备和提供方响应。超时返回 HTTP 504 和 `model-discovery-timeout`。 |
| `HGW_RUNTIME_REQUEST_TIMEOUT_MS` | 5 秒 | 受管 Runtime 资源记账请求、空闲证明及节点本地存储／插件证明的期限，也作为原生快照命令的默认期限。按当前电脑的数据库往返延迟配置；授权与租约有效期单独控制 |
| `HGW_RUNTIME_CLEANUP_TIMEOUT_MS` | 30 秒 | 受管 Runtime 资源结算期限，必须长于请求期限；无法确认结算时保留占用 |
| `HGW_DRAIN_RUNTIMES_ON_SHUTDOWN` | `false` | Gateway 关闭时停止本节点已追踪或恢复的 Runtime 代次，涵盖本地和 systemd 进程 |
| `HGW_RUNTIME_DRAIN_TIMEOUT_MS` | 60 秒 | 启用排空时，Runtime 发现和全部停止批次共用的期限 |
| `HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS` | 15 秒 | 本地 Runtime 手动停止或 Gateway 排空时完成检查点的期限 |
| `HGW_RUNTIME_BROWSER_READY_TIMEOUT_MS` | 15 秒 | 受管浏览器连接就绪期限，包括 Host 元数据和事件流 |
| `HGW_RUNTIME_BROWSER_STREAM_TIMEOUT_MS` | 3 秒 | 受管浏览器事件流建立期限 |
| `HGW_RUNTIME_BROWSER_RPC_TIMEOUT_MS` | 30 秒 | 受管浏览器有界 RPC 期限；由用户控制完成的调用及持续流保留原有生命周期 |
| `HGW_RUNTIME_PREPARED_HISTORY_MESSAGES` | 未设置 | 可选的正整数，限定本机准备的对话首屏包含多少条追加消息。见 [Connection 配置](../packages/client/connection/README.zh.md#host-configuration)。 |
| `HGW_UPSTREAM_RESPONSE_LIMIT_BYTES` | 64 MiB | Gateway 保留或转发的运行时响应最大字节数。流式文档概览的全部进度帧和结束帧合计受此限制。 |
| `HGW_LAUNCHER` | `local` | 实例启动驱动为 `local`（本地监督进程）或 `systemd`（Linux 生产每用户单元）。显式配置其他值会使启动失败。 |
| `HGW_OFFICE_FONT_METADATA_CACHE_DIR` | `local` 为 `<state-root>/cache/office-font-metadata`；`systemd` 未设置 | 本机运行时共享 Office 字体元数据的绝对目录；`off` 保留各运行时的 kit 缓存。`systemd` 拒绝显式共享目录。 |
| `HGW_SYSTEMD_UNIT_DIR` | `/etc/systemd/system` | systemd 驱动写每用户单元文件的目录 |
| `HGW_SYSTEMD_COMMAND_TIMEOUT_MS` | 120 秒 | 每个原生 systemctl 客户端的期限，须为正数且不超过 2,147,483,647 毫秒 |
| `HGW_SYSTEMD_PROJECT_SUPERVISOR` | `/usr/local/libexec/hgw-runtime-supervisor` | systemd 项目单元使用的 root 所有的 PID 命名空间监督程序。 |
| `HGW_PLUGIN_MARKET_INDEXES` | `[]` | 项目配置可选择的运维批准 HTTP(S) 索引完整 URL，使用 JSON 数组。 |
| `HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS` | `[]` | 能独立约束公网 Web 目标的 HTTP(S) 代理 origin，使用 JSON 数组。 |
| `HGW_GUARD_PATCH` | `<仓库>/plugins/dsh-directory-guard/cordis.patch.yml` | 实体安装进每个实例的 directory-guard bundle 补丁；release 模式把它固定在 `HGW_RELEASE_ROOT` 内，`off` 可关闭 |
| `HGW_REMOTE_DESKTOP` | `on` | 启用受管 VNC 提供方；`off` 使新 Runtime 配置不包含其私有文件。见[桌面部署](deploy/README.zh.md)。 |
| `HGW_MODEL_GOVERNANCE_PACKAGE` | `<仓库>/plugins/dsh-model-governance` | 树外实例授权与用量插件；release 模式把它固定在 `HGW_RELEASE_ROOT` 内 |
| `HGW_DEFAULT_ENV_FILE` | （空） | 每次启动复制到实例 `$DSH_HOME/.env` 的公司默认凭据 |
| `HGW_BOOTSTRAP_ADMIN_PASSWORD_FILE` | `~/.harness-gateway/bootstrap-admin-password` | 仅所有者可读的首次管理员密码交付文件。发布需要硬链接，重试前请核实已有文件。若维护期间跳过了首次初始化，请确认组织没有账户，并在恢复服务后重启一台网关。 |
| `HGW_FCM_PROJECT_ID` | （未设置） | 用于 Android 完成通知的 Firebase Cloud Messaging 企业 id |
| `HGW_FCM_SERVICE_ACCOUNT_FILE` | （未设置） | 仅所有者可读的 Firebase service-account JSON 文件；未设置时仍保存 Token，但不发送 FCM |
| `HGW_JPUSH_APP_KEY` | （未设置） | JPush 应用 AppKey；必须与 `HGW_JPUSH_MASTER_SECRET` 成对设置 |
| `HGW_JPUSH_MASTER_SECRET` | （未设置） | 仅所有者可读的 JPush Master Secret；两项同时设置后才启用 JPush |
| `HGW_PUSH_DELIVERY_TIMEOUT_MS` | `30000` | 单次提供方尝试的正数毫秒期限，包含凭据准备；取消支持信号的 HTTP 传输 |
| `HGW_PUSH_MAX_DEVICES` | `16` | 每账号 Android 登记上限，也是每次完成事件的派送候选上限。 |
| `HGW_PUSH_DELIVERY_LEASE_MS` | `120000` | pending 投递允许重新领取前的正数毫秒年龄；必须大于投递超时 |
| `HGW_MEMORY_MAX` / `HGW_CPU_QUOTA` | `1G` / `100%` | 每实例 systemd 资源限额 |
| `HGW_GATEWAY_DIR` | 网关根目录 | 对实例遮蔽的目录（`InaccessiblePaths`）；release 模式固定为 `<HGW_RELEASE_ROOT>/gateway` |
| `HGW_STEWARD` | `off` | `on` 为本机登记在线运维项目（PostgreSQL），展示入口还需配置地址映射 |
| `HGW_STEWARD_RESCUE_URLS` | 未设置 | 可选 JSON 映射，将计算节点 UUID 映射到不同且不含凭据的 HTTPS 根地址，或带可选备用地址的[救援发现条目](../docs/user/guide/steward-rescue.zh.md#advertise-the-entry) |
| `HGW_STEWARD_RESCUE_CONSOLE_URL` | 未设置 | 某个主救援地址下的 /console/ 入口。将此地址单列，旧版 Gateway 回退时仍能解析节点配置。 |
| `HGW_STEWARD_READ_DATABASE_URL_FILE` | 未设置 | 绝对路径，指向存放维护中枢读取和预览专用组织登录 URL 的私有文件 |
| `HGW_STEWARD_ROOT` | `~/harness-steward` | 拥有维护工作区的绝对非根目录；启用时并入 systemd 项目路径根，且不得与 Gateway 保留目录重叠 |
| `HGW_STEWARD_WORKSPACE` | `<HGW_STEWARD_ROOT>/workspace` | 主站为保留项目准备的工作目录，必须是 steward 根的严格子目录 |
| `HGW_STEWARD_SOURCE` | （空） | 仓库目录的绝对路径。管家从其 `HEAD` 创建 worktree。省略或设为空字符串可跳过 Git 准备并保留已有文件。详见[升级说明](../docs/upgrade-guide/v0.3.0-rc.4/steward-source-path/guide.zh.md) |
| `HGW_STEWARD_PREPARE_TIMEOUT_MS` | `60000` | Git 工作区准备的总毫秒期限；必须适用于正整数 Node 计时器 |
| `HGW_STEWARD_PREPARE_KILL_GRACE_MS` | `1000` | 受管 Git 进程终止升级前的宽限时间；以毫秒表示的正整数 Node 计时器 |
| `HGW_STEWARD_TOOLS_PACKAGE` | `<仓库>/plugins/dsh-steward-tools` | 旧受管查询工具包，release 模式固定在 `HGW_RELEASE_ROOT` 内 |
| `HGW_STEWARD_RUNTIME_USER` | `HGW_PROJECT_RUNTIME_USER` | 旧受管 Linux 账户。独立部署单独设置 `serviceUser`。 |
| `HGW_STEWARD_READ_ROOTS` | （空） | 旧受管配置中额外可读的绝对路径 JSON 数组 |
| `HGW_STEWARD_PROJECT_NAME` | `维护中枢` | 保留维护项目的显示名称 |

Admin 的本机配置可调整草稿保留上限。每次保存新内容时，节点在两项预算内保留最近的连续修订。读取指定修订的 GET 请求只返回该版本；已移除的版本返回 HTTP 410，当前正文保持独立。

项目 Session 只有预留时，创建者可以通过精确且未过期的预留保存标签页私有草稿，并将该对话选为文档附件目标。账号、电脑、项目和 Runtime 的当前权限仍须有效。已取消或过期的预留不授予访问权；已经存在的 Session 始终沿用其可见性和生命周期检查。草稿正文留在所属电脑，不与项目成员共享，也不会触发 Runtime 启动。

生产安装、切流与验收见 [deploy/README.md](deploy/README.zh.md)。

Runtime 分发器在认证运行时令牌后，将文档流式操作交给 Gateway 持有的后端。已捕获的执行引用通过 Gateway 注册表解析并保留所有参与者；交互请求使用签名身份断言。后端在变更前复核当前作用域权限和目录索引批准的精确文档版本。浏览器和运行时元数据通知投递受保护日志，不能指定文档身份、归属或生命周期状态。投递保留每项变更的原始操作者，仅在目录索引提交相应前缀后确认私有日志。重试根据已验证的接收端游标补齐缺失的本地确认，即使已没有尚未投递的变更。

以 root 运行的 Linux Gateway 在打开文档引擎前异步解析 Runtime 账号。每次 UID/GID 查询使用 `HGW_READINESS_TIMEOUT_MS`，从环境中过滤 Gateway 凭据，并在失败返回前关闭子进程。查询失败后可重试引擎初始化，不会授予后备文件系统访问权。构建 Gateway 后，可在临时 Linux root 环境运行[已编译账号发布检查](tests/run-built-account-publication.mjs)，验证两种 Runtime 账号。

本地文档 broker 将初始化、身份观察、中断操作恢复、目录索引确认、上传最终确认和保留期清理计入写入。维护期间，不需要持久对账的已初始化读取仍可使用。上传返回 `202` 后，最终确认继续保留独立写入计数；准入被拒绝时保留可重试工作。`build:production` 在普通 Node 下运行已编译的文档身份检查；`test:built-document-authority` 和 `test:built-document-maintenance` 要求先准备工作区构建产物及发布内相对链接。

Windows 上的维护回放给各自的临时目录设置 Gateway 的私有 ACL。Linux 上以 root 启动维护回放时，每个独立回放进程切换到无特权的系统账号 `nobody`。

私有文档存储归属于组织及不可变的用户或项目 id。在保留目录上重建项目时，活动文件获得新身份且创建者保持未知；旧回收站和未完成上传独立保留为私有归档。broker 先等待原持有方结束，再打开替代作用域。持久归属记录拒绝过期作用域，并在服务新作用域前补齐中断的退役操作。按路径存储的私有数据只有在已提交的目录索引前缀确认当前持有方时才保留原身份；未绑定的私有数据独立保留。 已登记的文档对象库在重启和祖先权限变化后继续使用受保护清单中的原路径。登记缺失、不安全或冲突时，受影响的文档作用域停止开放；需修复已核验的清单或完成经验证的恢复后再重试。重新打开不会替换已记录的物理身份，也不会选择空目录作为替代。首次登记中断时，只有绑定仍在准备、已登记目录完全吻合且元数据与对象目录均不存在，才能补齐登记。流式复制在等待下一次上传前释放已消费的输入分块。

文档上传和传输元数据保留经过校验的可选实例身份字段，省略私有路径和未知身份字段。提供无效身份时拒绝响应；元数据本身不授予文档访问权。参见[文档引用 API](../packages/attachment/userdoc/README.zh.md)。

读取触发的目录索引写入独立于读取响应申请当前维护准入。变更请求保留已获准的写入计数，直到处理器结束；其延后索引更新在入队时独立保留写入计数，包括等待前序投递的时间。维护期间拒绝新的索引对齐，同时允许已接收的变更及其投递完整结束。队列始终保留原请求参与者。

<a id="registered-sharing"></a>
## 下载与分享

Admin 的「下载与分享」提供两个组织级开关。关闭下载会拒绝新的附件下载和浏览器导出请求，也会阻止通过旧链接下载原件。内部预览仍可用，用户可以保存浏览器能展示的内容。关闭分享会断开正在进行的分享协作、撤销对话和成果链接，并禁止新建分享。重新开启后需要重新创建链接。如果只需要内部链接，可以保持分享开启，关闭「允许登记后访问分享链接」。

「外部用户」展示登记信息和成功访问记录，可以查看账号、访问时间、分享人、链接编号和文件版本。访客在有效访客链接上填写用户名和密码即可登记，在配置的登录有效期内可直接回访。内部成员沿用已有登录。停用外部账号会使其所有登录失效。用户名由来访者填写，未经实名验证，登记不会授予工作区权限。持有旧匿名凭证的访客需通过原链接重新登记或登录。对话进入次数以链接的实际进入记录为准。加载历史、检查会话状态不会增加次数。缺少进入记录的旧请求不计入。

对话分享链接到期后，访问权限立即失效。只要进入该链接时的登录仍然有效，即使浏览器已清除分享凭证，打开的页面也能显示「该会话分享已过期」。重新登录后，不能用页面地址查询上次访问的状态。如需继续访问，请联系分享人获取新链接。

「下载记录」汇总各节点已认证账号的下载请求，包括管理端的归档导出和项目核验单下载。可按日期、结果、文件名、用户、IP 或编号查找。成功的 HEAD 预检不传文件，也不会重复计数。「已发送」表示 Gateway 完成响应。成果链接显示实际发送的文件版本。待确认、中断、拒绝、失败以及未记录发送详情的旧记录显示申请时版本。「获准导出」表示浏览器获准生成文件，文件名由客户端提供。若维护阻止了下载登记，Gateway 返回 HTTP 503 和 `maintenance`。恢复数据库后，旧进程在重启前返回 503 和 `stale-epoch`。HEAD 预检被拒绝时只有状态码，没有响应正文。「待确认」表示尚无最终结果。若维护或写入代次变更阻止了最后一次更新，该记录会保持待确认。服务端和浏览器都无法证明文件已保存到设备。

从文档库、对话或工作区选择单个文件分享。Gateway 默认保存固定副本，只在创建时返回完整链接，之后可以手动更新同一个链接。自包含 HTML 在沙箱中运行，不能读取父页面或相邻文件。过期立即阻止访问，定期清理任务移除过期文件内容。撤销时立即清空发布内容并保留记录。详见[分享链接登记](../.agents/notes/implemented/architecture/2026-12-28-registered-file-sharing.zh.md)。

对某条链接开启「跟随源文件更新」后，后续保存的内容会发布给原有受众。关闭时保留最后一次成功发布的版本。源文件所在节点每批最多检查 20 条链接，按分享人当前权限读取。工作区 Host 休眠时会延迟更新。存储空间不足时，重试可先核对文件大小，等空间足够再下载。读取失败时保留已发布的副本。确认源文件消失并保存结果后停止跟随。若关机时未能保存结果，重启后请检查链接状态。保存待重试状态失败后，网关会立即停止本批检查。工作区跟随同一路径，包括覆盖写入。文档库跟随同一份文档。`HGW_ARTIFACT_REFRESH_MS` 设置源文件与前台预览页各自的检查间隔，默认 5000 毫秒。仅支持下载的文件在点击下载时才传输正文。后台标签页在重新显示时检查。自动刷新可能重置表单或播放进度。详见[文件更新](../.agents/notes/implemented/architecture/2026-12-29-follow-file-shares.zh.md)。

<a id="shared-sign-in-state"></a>
## 共享登录状态

`HGW_BROWSER_PROFILES` 默认为 `on`。设为 `off` 时，网关拒绝启动、维护和连接浏览器。每个身份的数据只存在所属节点。已授权成员可在同一根会话共同查看，其他会话按先后顺序等待。只有发起查询的根会话正在为智能体排队时，Runtime 身份列表才会返回对应的 `callerAgentQueueId`。侧栏据此跟踪进度，无需重复排队。排队回执会标明是否复用原票，控制方式以首次申请为准。若指定票号已经晋升，账号撤票回执会返回该会话凭此票取得且仍有效的租约编号。管理员强制释放、撤权或授权到期后，失去资格的窗口会断开。登录完成后点击“完成登录并释放”才会记录确认时间。

浏览公开网页无需网站账号。首次使用时，Gateway 为每个 Runtime 的每条根对话单独创建临时 Chrome 目录，释放后删除。新建临时浏览器的空闲释放时间由 `HGW_TEMPORARY_BROWSER_IDLE_SECONDS` 设置，默认 300 秒，可选 60 至 86400 秒。人工接管期间暂停空闲释放。对话历史和审计记录仍保留。个人登录状态只供本人在个人空间使用。管理员将组织身份授权给指定的个人或协作空间，并分别决定是否允许智能体操作和仅可查看的项目成员使用。

对允许智能体使用的 `chromium_lite` 身份，Gateway 按需启动固定版本的 `agent-browser`。安装 Gateway 时请保留当前平台的原生可选依赖。浏览器留在所属节点。智能体能打开页面、读取文字、点击、填表、按键和选择选项。可见的页面内容可能进入对话记录。需要登录或验证时，点击“人工接管”亲自操作。期间智能体无法操作或读取页面，空闲计时也不会自动释放。点“交还控制权”可让智能体在原页面继续。点“释放占用”会让下一条有权限的对话沿用登录状态，从新标签页开始。“让智能体操作”在当前对话中发送指令。默认可跨该浏览器的标签页和窗口工作。选择“仅当前页面”可把本次指令限制在起始标签页。Gateway 每次操作前核对租约、范围和目标。网关复核查看权限后再读取当时的租约和控制方。若与本次交接不符，即使随后刷新窗口失败，请求也返回 HTTP 409。仅在这次刷新失败时记录告警 `[browser-profiles] viewer refresh failed after handoff conflict`。重试前请核对当前控制方。排到当前对话或用户主动交还控制权后，等待中的工具自动继续。已取消的等待不能占用后续租约。

在浏览器身份详情中，**复制明文指纹 JSON** 会复制已保存的指纹。浏览器写入剪贴板后，管理后台才会提示复制成功。如果剪贴板不可用或浏览器拒绝写入，请检查站点的剪贴板权限后重试。

**体检出口 IP 与机房风险**使用指纹表单中的代理地址。地址留空时检测直连出口。新建身份或更改代理后，临时体检不会写入身份历史。体检已保存的地址会使用原有凭据并记录结果。按出口地区对齐后，再次编辑代理会撤回尚未手动修改或保存的时区和语言建议。可以跳过体检直接保存。

**刷新**会保留当前身份中已编辑的指纹和安全策略字段，更新其余字段。只改地址首尾的空格不算更换代理。已保存的地址与草稿一致后，后续刷新会采用最新的已保存地址。要切换为直连，请清空已保存的代理地址并保存指纹。刷新后请重新选择授权目标。如果详情刷新失败，页面保留上次读取的内容，暂停身份操作和维护窗口交互。点击**重试读取身份**只会读取最新状态，不会重复提交操作。

新建浏览器身份或编辑**安全策略**时，**空闲自动释放**可填分钟数或用分和秒（`m:ss`）表示。`1.5` 和 `1:30` 都表示 90 秒。默认值为 30 分钟，允许范围为 60 至 86400 秒，必须是整秒。**保存安全策略**只提交有变化的字段。无法确认保存结果时，控制台会重新读取身份，不会自动重新提交。原请求可能在读取后才完成。再次保存前，请刷新并核对草稿。

新增 Runtime 授权需要成功加载组织用户目录和当前电脑的项目目录。任一目录加载失败时，仍可查看和撤销已有授权。请在 **Runtime 授权**中分别重试加载失败的目录。目录为空也算加载成功。

管理后台在窄面板中按记录分组显示浏览器身份、授权、队列、审计和会话分享信息。各字段保留名称，管理和撤销按钮跟随对应记录。分配 Runtime 与保存节点配置时，较长的操作文字可以换行。

将 `HGW_TEST_CHROME_PATH` 指向 Chrome，并用 `HGW_TEST_DATABASE_URL` 指定可丢弃的测试数据库。在 `gateway/` 中运行 `npx vitest run tests/browser-profiles-postgres.spec.ts`。测试使用本机回环页面验证管理员登录、项目成员协作和跨会话交接。桌面共享见[原生 Linux VNC 测试](deploy/browser-vnc/README.zh.md#native-linux-without-docker)。

重置只清理网关托管的登录数据。宿主机目录可解绑，无法远程重置。需要限制网址或开发者工具的身份使用 `chromium_lite`。VNC 仅提供人工控制，要求独立的 Xvfb 桌面或 Docker 容器。机器级共享桌面无法隔离不同身份，因此不可用。

<a id="performance-and-runtime-admission"></a>
## 性能与 Runtime 准入

`POST /api/prepare/v1/session.create` 与 `session.history` 在冷启动获准后返回 `503 INSTANCE_STARTING`，附带 `preparation: {id, waitMs}`、`Retry-After` 和确切的 `x-dsh-runtime-id`。客户端通过 `x-dsh-prepare-continuation` 续等同一操作，每次请求重新核验权限。凭据只对应一次已接受的启动及其就绪代次，停止或 Gateway 重启后失效，不能启动替代进程。等待预算使用目标的 `HGW_RUNTIME_QUEUE_WAIT_MS` 加 `HGW_READINESS_TIMEOUT_MS`，上限为浏览器计时器范围；它不保证覆盖全部配置准备和压力等待。每次 HTTP 请求的截止时间不变。取消仅结束浏览器等待，不停止已接受的 Runtime 启动。

开启 `HGW_PERFORMANCE_ENABLED=true` 后，所属 Gateway 为每次进入容量准入的冷启动写一条 `[runtime-start-timing]` 日志。用所有者、Runtime ID 和代次关联启动操作。`startedAt` 是 Gateway 的 Unix 毫秒时间，`stagesMs` 记录从首次请求到容量准入、策略准备、进程启动、签名就绪探测、资源登记和就绪发布各阶段的单调时钟偏移量。在同一时钟内用相邻偏移量之差计算阶段耗时。`sqlTotal` 与 `stageSql` 仅以元数据记录整次启动及各已完成阶段的 PostgreSQL 查询次数与耗时，不记录 SQL 文本。本地启动的 `localSupervisorStagesMs` 是可选字段，按监督进程自己的单调时钟，从接受引导信息起记录租约接管、启动身份核验、进程启动、凭据交付及就绪确认的偏移量。不要将这组偏移量与 `stagesMs` 相减。计时请求与其他启动进程间通信字段共用既有的 1 MiB UTF-8 负载上限；加入计时请求会超限时，启动器会省略它。诊断信息缺失或无效不影响就绪确认。即使 HTTP 已断开，日志仍记录最终结果及实际到达的阶段。Gateway 在冷启动前探测已分配的端口，遇到其他进程占用时会分配新端口。

`GET /admin/api/performance` 要求已登录管理员身份，返回不缓存的累计快照：HTTP、内部 HTTP 和 WebSocket 生命周期、错误及在途计数；固定时长分桶及近似分位数上界；Gateway 事件循环延迟／利用率和进程内存；原生数据库连接池计数；以及 Runtime 准入计数。快照包含自身读取请求的在途占用，不保留请求路径、账户名或 Session 标识。采样区间可比较计数与分桶差值；累计分位数、最大值和内存快照不能通过相减得到区间统计。WebSocket 时长衡量连接生命周期，不是逐帧投递延迟；Gateway 内存不包括 Runtime 子进程和 PostgreSQL。

业务池支持单连接。访问撤销使用一个独立连接接收 PostgreSQL 通知并读取持久 outbox。就绪检查、写者心跳、节点租约和已建立 Runtime 流的续期使用有界控制池。Runtime 和投影尚在清理时，就绪检查验证监听器能否观察已提交的变化并发出取消通知。随后通过控制池的一条查询检查节点资格和启动写入代次。清理完成后才确认持久版本。如果清理等待期间提交了新的撤权，监听器先阻断已准入流量，清理结束后再追赶持久版本。续期重新检查目标 Runtime 的精确凭据、当前写入代次、账号和电脑权限。项目流还检查活跃项目范围。性能快照在业务池计数之外提供 `databasePool.control` 和 `databasePool.accessListener`。每个 Gateway 分别计入这些连接预算。参见[控制池决策](../.agents/notes/implemented/architecture/2026-11-20-gateway-postgres-control-pools.zh.md)。

Admin 性能快照显示 Gateway 发布目录所在卷的可用空间与总容量。非托管发布使用状态目录所在卷。卷不可读时返回 `null`，响应不公开路径，该指标不代表 PostgreSQL 数据卷。选择电脑后，按需与入口 Gateway 比较时钟。两端在响应时记录当前时钟，浏览器用两条请求的单调时钟区间计算偏差范围。范围不包含零时，面板会标记偏差。

托管 Web 文档采样页面挂载、切换挂载以及同源的 Host 信息、工作区列表、会话列表、新建和发送请求耗时。`HGW_BROWSER_PERFORMANCE_SAMPLE_PERCENT` 取 0 至 100 的整数，开启性能观测时默认为 1。文档通过账号级请求向入口 Gateway 批量发送有界的指标名称和取整后的毫秒值，不发送标识、URL 或业务负载。Gateway 将分类直方图保留在内存中，进程重启时清空。发送指标计时到 HTTP 响应为止。

Gateway 将浏览器请求、事件流建立、就绪期限与服务端计时选项一同写入每个受管 Connection 插件。指定 Runtime 的页面使用所属电脑的配置。版本化对话诊断在保留就绪代次时，将 `runtimeQueue` 和 `runtimeLiveness` 记入 `admit`。在两端 Gateway 使用 `GET /admin/api/performance/operations?id=<uuid>` 对照所属端排队、本机进程监督、治理 SQL 和节点传输，按同一个操作 ID 匹配记录。各阶段耗时可能重叠。模型生成和浏览器绘制单独计时。

网关可以用已安装的内置客户端包重建带修订号的插件组合。所属 Runtime 须以当前浏览器授权和确切运行代次确认完整 SHA-256，网关在交付前再次检查准入。匹配的发布内容使用 `private, max-age=31536000, immutable`；私有插件和无法匹配的内容从所属节点传输，使用 `private, no-store`。将 `HGW_RUNTIME_ASSET_CACHE_MAX_BYTES` 设为 `0` 可停用本地副本。

主入口可在校验摘要期间准备 Brotli 质量 9 和 gzip 级别 6 的发布字节。有界缓存按完整 SHA-256 与编码保存结果，不缓存授权。每个 Gateway 最多运行 2 个压缩任务，未压缩输入合计不超过 8 MiB。任务数或输入字节达到上限时，验证通过的响应可发送未压缩字节。不接受 identity 编码的请求不会使用本地发布副本。关闭时等待已提交的发布压缩任务，但不保留其结果。

通过认证的脚本校验可使用为 Web 入口保留的连接。带 `dshAssetPreload=1` 的带修订号多脚本 GET 使用普通节点连接，Gateway 在转发和查缓存前移除该提示。所属 Gateway 确认摘要并结束空响应后，主入口先归还节点连接，再向浏览器发送本地字节。较旧的所属节点仍使用借出的连接发送自己的响应。

启用操作采样时，结构化启动 GET、不可变 `GET /plugins/combo.js` 或 `/api/workspaceFiles.{list,stat,read,readBytes}` POST 若未提供 `x-dsh-operation-id`，Gateway 会生成 UUID。Gateway 保留有效的传入 UUID，把该值写入响应，并在转发时传给所属 Gateway。分别查询两端的记录，以对照响应头计时和中断状态。只有携带有效 UUID 的 `POST /internal/runtime/resources/finish` 才记为 `resourceFinish`，并拆分 `authorize`、`resourceWriteAdmission` 与 `resourceFinishDatabase`。仍处于排队状态的 `resourceRequest` 和 `resourceStatuses` 响应会直接根据协调器内存中最新一次主机压力采样附加 `resourceQueue`，不增加额外数据库查询。参见 [Runtime 资源诊断](../packages/context/gateway-runtime/README.zh.md#resource-admission) 与模型尝试关联。

所属 Gateway 在两个诊断接口的 `readySession` 字段中统计就绪代次的对话转发尝试。`forwarded` 统计携带本机节点服务断言且目标明确的请求，`ordinary` 统计通过账号路由进入的准入。`ready` 和 `delegated` 表示已准入 Runtime 代理。`fallbackCandidate` 统计不满足签名就绪准入条件的断言，`fallbackDelegation` 统计无可用委托的结构化读取。其他计数分别记录服务不可用、无法持有当前代次、启动读取继续走维护路由、拒绝、客户端断开和处理异常。同一请求回退后可能计入两组。

对于已跟踪的就绪代次，个人对话准备请求使用共享实例锁，并在锁等待之后以一次 PostgreSQL 往返读取当前权限。工作区目录可同时持有自己的共享锁。进程内引用保护该代次，直到返回响应并记录该代次的完成活动。需要记录开始活动的就绪对话操作通过[迁移 140](deploy/postgres/migrations/140_ready_runtime_admission.sql) 在实例锁之后复核权限。Host 继续核验具体对话权限并保有持久输入回执。参见[个人对话准备准入决策](../.agents/notes/implemented/architecture/2026-11-21-personal-prepare-instance-lock.zh.md)。

浏览器声明预期账号和确切 Runtime 时，结构化启动读取、Host 描述、工作区列表、会话列表与历史 RPC 可对就绪代次复用上述准入。客户端沿用原路径、游标和归档读取规则。当前代次未就绪时，读取按普通路由及启动规则处理。恢复已保存的个人对话时，浏览器附加 `dshRestore=1`，只使用现有的就绪代次，不启动 Runtime。

绑定账号和确切 Runtime 的 `POST /api/workspaceFiles.list` 可以使用就绪准入，不使用主入口委托。所属 Gateway 实时从 PostgreSQL 核验权限和维护状态，并应用与准入结果精确匹配的权限修订。Host 仍检查原请求中的会话和工作区相对路径。文件 `stat`、`read` 和 `readBytes` 使用普通准入。

对于使用已验证节点内容卷的就绪项目，历史准备请求以及上述绑定账号的 POST 读取会持有当前代次。这也适用于选择器一致、入口节点获准的普通签名节点服务转发。首次治理查询验证账号权限，并返回[迁移 147](deploy/postgres/migrations/147_ready_project_content_admission.sql) 提供的存储标识。所属 Gateway 从该卷读取当前项目名，转发前再次验证权限和相同的存储归属。这类项目的写请求使用普通写入准入。

`HGW_NODE_SERVICE_PREPARED_READ_DELEGATION=on` 允许主入口核准个人历史准备请求，以及绑定账号的结构化启动、Host 描述、工作区列表、会话列表和历史读取。请在主入口和所属 Gateway 同时启用，并使用配套 Node Agent。主入口在转发前和返回结果前都复核当前权限。所属端在已认证的本机 Node Agent 连接上核验签名请求和会话，检查已应用的权限修订号，并保留获准的代次。符合条件时，所属端在响应前无需查询治理库。没有可用委托时，这些读取由所属 Gateway 准入。委托读取记录完成活动和启动审计事件。参见[个人 Runtime 读取决策](../.agents/notes/implemented/architecture/2026-11-21-personal-history-restore-admission.zh.md)。

`accessSync` 衡量 SQL 准入后所属 Gateway 的撤权复核。`hostPreparation` 记录 Host 解码请求正文、处理对话以及按需读取初始历史的耗时。对话处理包含执行登记。用同一个操作 ID 的 `executionRegister` 将执行登记 SQL 与其余 Host 处理分开。

在所属 Gateway，`hostAdmission` 记录一次持久发送的会话授权、Agent 准备、受理排队、执行身份验证、收件箱追加、刷盘和回读。`executionInput` 与 `executionRegister` 使用同一个操作 ID 记录内部请求的治理 SQL 次数和耗时。[迁移 141](deploy/postgres/migrations/141_personal_execution_admission.sql) 分别用一条语句登记个人根会话及受理个人空间的原始交互消息。这两类请求可在读取有大小限制的正文前，从已验证过的个人令牌取得精确 Runtime 身份。写入语句核验当前操作者及电脑授权、精确令牌、代次及节点租约、服务模式及写入代次，以及不可变回执。已识别令牌发起其他执行写入时须重新鉴权并检查共享维护状态。未知令牌在读取正文前走常规验证。 个人输入的 `executionInputServer` 记录 PostgreSQL 内部的耗时，包括锁等待。与客户端观测的语句耗时对照，可区分数据库内部和其余往返耗时。

Gateway 有界保留运行或控制鉴权时验证的 Runtime 身份坐标。个人执行仅选择个人坐标，模型凭据端点可以选择个人或项目坐标。普通令牌鉴权缓存失效后，坐标仍可读取，各条 SQL 语句在使用前核验当前权限。

预备新的空白个人草稿时，Gateway 记录在途写入，并对确切就绪代次核验当前浏览器权限。草稿可以直接进入编辑。首条预备消息到达时，所属 Gateway 在同一条语句中登记根会话和输入回执。如果首次操作需要会话谱系，或者请求未携带已签名的预备发送标记，Runtime 通过常规路径登记。过期租约或写入代次拒绝受理，重试复用原回执。

已识别 Runtime 的个人根会话原始输入先检查本机关停状态，再通过一条数据库语句进入执行。语句锁定会话，核验当前令牌、代次、租约、电脑权限和写入代次，然后消耗回执并记录不可变范围。已有执行范围、委派、编辑或会话修订变化时，重新检查共享维护状态和 Runtime 鉴权，使用常规事务。`executionEnter` 样本记录 SQL 次数和耗时。每次实际调用模型仍核验当前执行权限。

定时任务共享资源时，PostgreSQL 为整组资源分配一张排队票。当前 Gateway 确认、释放或清除过期票据时，只唤醒至少共用一项资源的观察者。多项资源同时匹配时，同一观察者只唤醒一次。初次查询期间发生变更或 Runtime 停止时会保守地复查。超时刷新仍能发现其他 Gateway 的变更。只有 PostgreSQL 能判定是否取得资源。Runtime 只收到持有和争用两个标记。

[迁移 142](deploy/postgres/migrations/142_execution_hot_path.sql) 将模型或进程的预留登记和状态读取分别收为事务内的一条语句。Gateway 在提交前校验持久策略，并在释放节点行锁后重新核验已记录的执行权限。完成操作紧接提交前锁定并核验精确 Runtime 代次，浏览器在前面的记账语句执行期间仍可更新活动时间。每次普通个人执行检查用一条语句核验当前令牌、代次、节点租约、服务写入代次、电脑权限及不可变范围。共享项目批量读取同一 Runtime 的凭据，沿用项目和会话权限检查。

带执行范围的个人模型请求可以在一次数据库往返内锁定节点策略、核验当前会话权限并提交预留。持久策略在锁定时必须与 Gateway 已校验的策略一致。策略缺失或不同时使用显式事务，在提交前校验策略。额度立即获准时，语句在锁仍有效时复核执行范围，响应可携带该精确许可的确认。排队的预留和缺少确认的响应沿用常规核验。Runtime 在实际调用模型前再次核验执行权限。

已识别的个人或项目 Runtime 通过本机关停检查后，用一条语句读取托管模型凭据。语句在同一快照中核验当前令牌、Runtime 代次、服务写入代次和凭据权限。项目自有凭据仅供所属项目读取。`modelCredential` 诊断记录耗时与 SQL 次数，凭据内容不进入样本。

连接额度支持并发传输时，页面启动与对话准备请求为每台电脑保留一条可复用的 HTTP 连接。后台请求共享其余连接。远端 WebSocket 握手可在复核节点租约后复用一条空闲 HTTP 连接。握手成功后，WebSocket 独占这条连接直至关闭。精确代次的 HTTP 和 WebSocket 引用在活动写入期间阻止空闲回收，并释放生命周期队列供其他对话请求使用。

节点传输观测将 `nodeQueue`、`nodeLeaseCheck` 和 `nodeServiceOpen` 从完整的 `nodeConnection` 耗时中拆出。可用连接交给本节点最早符合条件的等待请求。正在关闭的传输计入连接上限，直到其持有方确认关闭。Windows Runtime 监督使用原生安全描述符查询常规的所有者文件 ACL。遇到不支持的描述符或原生读取不可用时，沿用 PowerShell 核验。

`startedAtMs` 记录本机收到请求的墙钟时间。`responseHeadersMs` 衡量从本机收到请求到写入响应头的耗时。`forwarding` 记录入口 Gateway 获取传输、签名、分配 HTTP Socket、写完请求和收到响应头的时刻。请求可在对端收到字节前完成本机写入。估算单程耗时时，将两端 Gateway 的记录与实测时钟偏差区间配对。

`governanceCheckout` 和 `contentCheckout` 衡量取得数据库连接的耗时。`databaseCheckout` 按连接池用途统计新建、复用和失败次数，复用次数包含归还后转借的次数。它分别记录新连接建立时间（`setupMs`）、成功取连接的其余时间（`waitMs`）和失败耗时（`failedMs`）。SQL 计时从取得连接后开始。`HGW_DATABASE_MIN_CONNECTIONS` 大于零时，归还的连接先满足 pg 队列中的请求，仍有空闲则可交给正在等待新连接的请求。参见[连接池准入决策](../.agents/notes/implemented/architecture/2026-10-23-postgres-checkout-admission.zh.md)。

已受监督的个人 Runtime 为精确定位的 WebSocket 记录开始和完成活动。转发的升级请求在分派前核验当前签名密钥、签发节点租约和浏览器会话。Gateway 在监听前计算启动指纹，包括没有遗留 Runtime 的部署。

构建 Gateway 和 Web profile 后，`HGW_TEST_VERSIONED_OPERATIONS=50 node gateway/tests/run-node-content-postgres.mjs --operations` 通过节点出站通道测量 50 轮打开、新建、发送持久受理和模型首字。首字从发起发送开始，计到已连接的事件连接收到第一条文本帧。两台 Gateway 使用临时治理数据库，Runtime 使用本机测试模型。同一命令设置 `HGW_TEST_PROJECT_PROMPT_RECONNECT_ONLY=1`，验证项目草稿换代恢复，覆盖回执丢失和离线期间模型权限被撤销。

冷 Runtime 准入在当前 Gateway 的个人与项目运行时之间共享 FIFO 启动和常驻预约。冷启动等待不阻止热运行时继续使用。容量保留至进程确认终止。重启后由 supervisor 保留的进程计入限额，不会仅因配置限额较低而被终止。默认值是保守保护设置，不代表实测支持 300 人或 100 个混合任务。这些限额覆盖受管 Runtime 进程，不覆盖 Agent／工具／PTY 并发、非受管进程或同机另一 Gateway。参见 [Runtime 准入决策](../.agents/notes/implemented/architecture/2026-10-23-gateway-runtime-admission.zh.md)。

冷启动还会在分配本地进程或发出 systemd 启动命令之前，消耗节点共享的压力额度。压力观测缺失或过期、内存告警、CPU 压力及事件循环压力都会触发有界等待；取消会阻止分配。观测有效期从主机采样开始，传感器及数据库等待都会消耗它。新鲜告警立即阻止新额度发放；恢复要求可证明更晚的观测。排队预留会复查压力过期时间和自身截止时间。常驻应急上限可选，与这项准入相互独立。启动节奏控制不为每个 Runtime 预留经过校准的内存字节数。

节点记账锁定与公平队列调度通过迁移105的函数在 PostgreSQL 内执行，保留行锁和当前期限检查，减少逐条语句的网络往返。节点记账与实例活动在配置的 PostgreSQL 语句超时内等待并保留锁。租约取得分配行锁后才检查当前资格；等待期间撤权会拒绝准入。有界锁争用返回503，不重放工作或释放未确认的预留。参见 [Runtime 准入决策](../.agents/notes/implemented/architecture/2026-10-23-gateway-runtime-admission.zh.md)。

Runtime 资源请求在鉴权与准入阶段共用一个按单调时钟计算的连接获取期限。系统从 Runtime 请求超时中为 SQL 和响应预留一个采样周期，最多预留一半时间，剩余时间与数据库连接超时取较小值。仅在连接获取期限还剩至少两个采样周期时，Gateway 才在本地等待队列变化。剩余时间较短时，Gateway 立即查询状态，Runtime 按周期继续轮询。获取连接超时返回 HTTP 503 和 `resource-db-timeout`，等待队列已满返回 HTTP 503 和 `resource-database-busy`，两者均提供 `retryAfterMs`。迟到的连接直接归还连接池。已在执行的语句仍受 PostgreSQL 语句超时约束。

迁移137将冷启动的归属、租约、队列和压力检查及可能分配记录合并为一条数据库语句。Gateway 保留事务至结果处理与提交结束，检查和消耗新鲜额度之间不会持有节点锁等待网络往返。提交确认丢失时保留可能分配状态，由已有启动器清理，不重放启动。

[迁移 138](deploy/postgres/migrations/138_runtime_resource_registration.sql) 通过 `BEGIN` 与 `COMMIT` 之间的一条 PostgreSQL 语句登记 Runtime。该语句在当前代次和节点租约检查、保留身份的登记及序号读取期间持续持有节点锁与实例锁。Gateway 在提交前校验节点中已持久化的策略；无效策略、已撤销代次和写入失败会回滚整个登记。重复登记保留活动预留和下一序号。Runtime 请求期限仍由 `HGW_RUNTIME_REQUEST_TIMEOUT_MS` 配置。

压力采样每次发布后等待配置的周期，再开始下一次采集。暂停采样后或心跳确认的服务窗口变化时，采样器重新统计 CPU 和事件循环。新窗口内经过一个完整周期后才能首次发布。发布时要求当前仍在这一窗口内提供服务，且写入纪元与启动时一致。等待连接池分配连接也会消耗采样有效期。控制行和节点行遵循同一资源锁超时规则。启动额度由资源压力和公平调度决定。

显式 Runtime ID 必须与启动选定的归属、电脑和代次指向同一运行环境。环境不匹配或不存在时，在修改分配状态和消耗共享额度之前拒绝。旧版归属选择器保留现有的代次查询行为。

macOS 压力命令具有采样期限，并等待进程实际关闭，包括客户端忽略普通终止的情况。测量失败不发布观测；现有额度仍会过期。关闭会等待所持有的传感器及已接收的发布。

个人启动在容量准入后解析当前符合条件的账号。策略准备或压力等待期间身份、主目录、角色发生变化时，以 `503 INSTANCE_UNAVAILABLE` 拒绝分配；新请求按当前权限重新准备。热策略刷新也使用当前符合条件的角色。已经运行的进程仍由现有失效通知和停止流程处理。Admin 准入错误保留可读的 `error` 文本并提供稳定 `code`，策略不可用或容量不足使用503，停止状态或资源代次冲突使用409。Linux 启动预检发现配置的 Unix 账号缺失时返回409 `RUNTIME_ACCOUNT_NOT_PROVISIONED`，查询不可用时返回503 `RUNTIME_ACCOUNT_VERIFICATION_UNAVAILABLE`，并提供账号准备指引。拒绝时不分配进程、凭据或单元。自定义适配器遵循[个人权限升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/personal-runtime-authority/guide.zh.md)。 Admin 客户端分别保留 Gateway 错误码与翻译后的显示文本，确认窗口和修订冲突恢复按原始错误码处理。

显式 Admin 启动、停止、重启在生命周期和准入等待期间保留服务端认证的发起管理员。撤权会在后续影响之前返回403；已经获准的停止或取消可能保持完成。停止之后撤权会使重启保持 Runtime 停止。数据库取连接容量不足返回 `503 DB_CHECKOUT_QUEUE_FULL`；决定是否重试之前先重新加载当前状态。项目设置链接也在被动启动和热复用期间保留同一发起管理员；手动停止的 Runtime 仍需显式启动。自定义适配器遵循[管理员控制指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/administrator-runtime-control/guide.zh.md)。

在提供 Runtime 目录的电脑上，项目页和账号页按管理员所见的 Runtime ID、电脑和代次提交停止或重启。代次变化时，服务端在停止进程前返回 HTTP 409。再次操作前需刷新实例信息。

插件管理从所选 Runtime 回读变更。桌面端点与审计记录独立加载，端点读取失败时暂停整表保存，直到重新加载成功。桌面资源详情在同一数据库快照内读取授权和队列。注销电脑时也会检查使用旧版组织与节点组合标识的桌面绑定。

终端和插件管理采用相同的[当前管理员响应规则](../.agents/notes/implemented/bug-fix/2026-10-29-administrator-runtime-control.zh.md)：撤权会阻止普通响应返回，并中断后续流式片段。重试已获准的修改前，先检查当前状态。

Gateway 初始化保留活跃分配及其容量预留。macOS/Linux 本地 Runtime 由独立监督进程持有，使用经过认证的回环控制，以及 `HGW_STATE_ROOT/local-runtime-supervisors` 下的私有记录。恢复绑定节点、所有者、代次、凭据指纹、内核启动标识与未被替换的锁 inode。确认属于不同的内核启动后，当前独占锁允许重新挂载后的设备号变化。同一次启动中的设备号变化和 inode 变化保留所有权。停止意图阻止延迟分配。已有所有者记录的分配在内核租约空闲且进程范围退出后释放容量。恢复不会向从磁盘读取的 PID 发送信号。Systemd 使用捕获的代次与凭据指纹重新挂接。查询失败时保留占用，除非 systemctl 报告单元未活跃或不存在。参见[本地监督决策](../.agents/notes/implemented/architecture/2026-10-25-local-runtime-supervisor.zh.md)。

本地所有者记录缺失时保留容量，直到持久化启动标识证明主机已重启，或 PostgreSQL 证明已进入 `stopping` 的启动代次从未获得分配准入。证据损坏时恢复流程保留容量。监督不可达时返回 `503 INSTANCE_UNAVAILABLE`。本地所有者记录缺失时，管理端停止和重启返回 `LOCAL_RUNTIME_OWNER_EVIDENCE_MISSING`，并依据已记录的启动标识提示重启主机或核实所有权证据。参见[本地 Runtime 重启恢复](../.agents/notes/implemented/bug-fix/2026-12-09-local-runtime-boot-id-recovery.zh.md)。

生产构建记录 CLI 与 Web 实际解析到的运行依赖，以及随包分发的代码和资源摘要。macOS 激活会检查[必需产物清单](deploy/required-release-files.txt)，其中包含本地 Runtime 监督程序，并重新核对待激活版本的依赖摘要。Runtime 启动把已验证摘要与命令、监督器、凭据及各角色策略输入一起纳入启动指纹。源码启动直接计算已安装依赖及源码输入的指纹。用 Node 启动时，入口脚本和预加载模块应使用绝对路径。Gateway 对这些文件的内容计算指纹，并按原文记录应用参数。应用在参数指定的路径下写入就绪文件不会改变启动指纹。

启动指纹不兼容时保留 Runtime 进程，新入口返回 `503 INSTANCE_UNAVAILABLE` 并提示等待安全升级。Gateway 重启可能因授权流中断而中断任务。管理员确认安全停止点后，再停止并重新启动 Runtime。在进程停止前保留其不可变发布文件。基础设施关闭和已确认故障保留 `desired_state='running'`，因此常驻与定时工作不依赖近期浏览器访问即可恢复；手动、空闲和撤权停止清除该意图。从未启动的分配保持停止。参见[升级保留策略](../.agents/notes/implemented/architecture/2026-11-11-runtime-survivor-retention.zh.md)和[期望状态恢复](../.agents/notes/implemented/architecture/2026-11-11-runtime-desired-state-reconcile.zh.md)。

热代理路由同时读取分配、状态、端口和代次，再检查该代次的监督进程与资源登记，不缓存就绪状态。HTTP 和 WebSocket 活动准入在一条数据库语句中检查当前分配资格并记录活动，然后才保留 Runtime 引用。明确的 Runtime 身份由这条语句验证；仅提供所有者时仍先解析无歧义的分配。准入继续与启动、停止和空闲回收保持顺序。已释放的引用不会因活动写入失败而恢复。空闲检查会按记录时所属的代次重试近期尚未写入的完成活动。托管节点重连后，周期协调可替换仍绑定旧连接的就绪代次。换代要求节点当前可用、Runtime 引用与资源占用已释放，并由原按需进程签发空闲证明。Gateway 先确认旧进程终止，再签发新代次。常驻进程和状态未确认的工作保留原占用，直到确认能安全停止。过期凭据仍然失效。目录读取和浏览器资源 GET/HEAD 请求不会启动恢复。Runtime 不可用时资源请求返回503；手动停止时仍返回409。重试资源请求前，先显式重新打开其工作台。参见[Runtime 原子准入](../.agents/notes/implemented/architecture/2026-11-01-atomic-runtime-activity-admission.zh.md)。

严格限定的带修订插件模块及哈希 Runtime 资源在普通浏览器认证后使用只读准入。一条新的治理语句检查登录、组织、账号、电脑／项目访问权、精确 Runtime 代次、资源登记、节点租约与入口拓扑。本地生命周期队列先检查已有监督进程，再执行该读取，保留代次但不写执行活跃时间。已连接的访问监控必须恰好应用查询返回的修订；撤权、监控断开或最早登录／节点期限会关闭响应。接收 Runtime 校验绑定精确 GET/HEAD 与 URL 的受限用途签名。远程传输仍使用已有有界节点通道。未版本化资源、事件和 API 保留普通路由。该路径绝不挂接、启动、停止或替换进程；未跟踪或不兼容的代次返回503，直到显式打开工作台。浏览器登录校验仍保留原有续期行为。参见[不可变资源准入](../.agents/notes/implemented/architecture/2026-11-17-runtime-immutable-resource-admission.zh.md)。

对显式选定且已监督的 Runtime，预备历史请求通过两条治理语句记录受保护的活动，并在活动锁释放后重新核对浏览器权限。Gateway 保留精确代次，在转发前应用返回的访问修订。撤权、监控断开或登录与节点期限到期会关闭响应。Runtime 继续核验会话权限。冷请求、预备回执及使用已发布本地内容库名称的项目沿用普通预备流程。参见[合并往返](../.agents/notes/implemented/architecture/2026-11-06-governance-round-trip-collapse.zh.md)。

本地启动在分配前读取当前内核启动身份。macOS 探测具有五秒强制终止期限、1024字节输出限制，并清除继承的凭据；启动取消会在报告失败前等待探测进程实际关闭。

原生 systemctl 客户端排除 Gateway 凭据，禁用密码提示与分页器。启动取消传入 daemon reload 和 restart；每个客户端使用 `HGW_SYSTEMD_COMMAND_TIMEOUT_MS`，命令完成会等待原生子进程关闭。取消会强制终止忽略 SIGTERM 的客户端，不会向未分配的进程句柄发送信号。备份和恢复命令采用相同的创建失败保护，并等待原生关闭。restart 失败保留代次清理句柄，停止与存活检查失败保留不确定的服务所有权。CLI 终止不证明服务终止。详见[控制命令所有权](../.agents/notes/implemented/bug-fix/2026-10-25-systemd-control-command-ownership.zh.md)。

替换 Gateway 和恢复应用数据时保留此节点本地控制目录，应用数据收集、清单接纳与迁移会拒绝与它或 `gateway-model-locks` 重叠的根目录，包括已获批准的自定义根目录。每个本地 Runtime 增加一个 Node 监督进程。本地模式要求 macOS/Linux 内核锁。Linux 用户级 systemd 管理器可用时，新分配会把 pipe、PTY 和 SDK 后代保留在一个私有 slice 中，并在监督进程失效后恢复清理。控制器在可写时使用该分配的 cgroup v2 kill 接口，请求管理器停止 slice，然后检查整个 slice 再归还容量。macOS 和 Linux 仅按进程组管理的分配，在原监督进程终止本组前会记录停机意图。同一次内核启动内，恢复需要该记录和进程组已消失的证据。租约空闲但缺少停机记录时，管理端停止操作返回 `503 LOCAL_RUNTIME_REBOOT_REQUIRED`。确认内核已重启后才释放占用。进程组监督的范围为原 POSIX 进程组成员。替换已部署的本地启动器时，遵循[原生所有权升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/local-runtime-native-ownership/guide.zh.md)。Runtime stdout 与 stderr 独立于 Gateway stdio，保留在有容量上限的 `DSH_HOME/logs/runtime.log` 轮换文件中；强制终止可能中断缓冲中的诊断写入。

本地 Runtime 与受管隧道的环境继承排除 `HGW_*` 部署设置、旧 `DSH_*` 状态、`PGPASSFILE`，以及名称包含 `KEY`、`PASSWORD`、`SECRET`、`TOKEN`、`CREDENTIAL` 或 `DATABASE_URL` 的变量，匹配不区分大小写。PATH、代理配置等主机工具设置继续可用。运维选择的默认 env 文件与运行时自有文件仍为显式配置输入。参见[环境决策](../.agents/notes/implemented/bug-fix/2026-10-25-gateway-runtime-environment.zh.md)。

`startRequest.admission` 确认有界队列已接纳请求、已立即预留槽位或可复用热运行时；`startRequest.completion` 才确认经鉴权的就绪状态。普通 HTTP 代理请求在准入后返回等待响应。队列满立即返回 HTTP 503、`INSTANCE_CAPACITY` 和 `Retry-After`。已获接纳的请求在后台继续启动，同时保留 HTML 200 等待页或 API 503 `INSTANCE_STARTING` 响应。等待页和手动停止页遵循浏览器的 `hgw_lang` 语言偏好。之后的排队超时与取消会计入快照并拒绝 completion，不能改写已经返回的 HTTP 响应。

冷启动在启动器返回进程句柄后，以进程单调时间计算 `HGW_READINESS_TIMEOUT_MS` 就绪期限。每次签名 HTTP 探测受剩余时间限制；资源登记与就绪发布等待后，会重新检查期限与取消状态，再决定 completion 能否成功。后端拒绝保留结构化错误。失败时保留进程所有权直到确认回滚；停止结果未知时继续保留常驻预留。 生成的 `gateway-runtime.requiredPlugins` 列表还要求模型治理、执行授权和配置的目录守卫均已激活。

PostgreSQL 连接池统一限制原生查询、直接取连接和事务辅助函数的待取连接数量。准入耗尽返回 HTTP 503 和 `DB_CHECKOUT_QUEUE_FULL`；用量接收端在认证及入库期间都保留这一可重试状态，避免把过载期间的有效账单当作无效输入丢弃。[连接池决策](../.agents/notes/implemented/architecture/2026-10-23-postgres-checkout-admission.zh.md)说明计数和恢复规则。

组织和项目的运行时 Provider 投影在每次查询结果内只规范化一次各 Provider 的 profile，并为配置的模型建立一次索引。重复的配置模型 ID 保留首项。复用随该结果结束，后续策略读取使用当前数据库行，不保留跨请求缓存。

构建 Gateway 后，在仓库根目录运行 `npm exec -- tsx gateway/tests/runtime-provider-projection.perf.ts`，可针对构建后的投影执行离线诊断。它报告两种作用域下 16、64 和 256 个合成模型的 profile 克隆调用次数及被克隆模型条目数。诊断不包含数据库解码、认证、网络、Runtime 就绪和浏览器渲染；这些计数不证明端到端延迟或容量。
Gateway 在 `/internal/runtime/resources/` 下协调持久化的节点准入。[Runtime 提供方](../packages/context/gateway-runtime/README.zh.md#resource-admission)在就绪前注册；实际 LLM 派发和子进程分配等待许可。排队许可重新检查捕获的权限。停止期间或账户权限撤销后，只有完成接口接受当前 Runtime bearer；确认进程范围终止后按其捕获的代次回收资源。绕过这些消费方直接分配 worker 的入口仍需接入；Runtime 常驻限制仍是独立控制项。

静止资源完成记账要求数据库已应用[迁移 149](deploy/postgres/migrations/149_quiescent_node_resource_completion.sql)。已存资源策略不满足条件时，Gateway 走普通记账；SQL 函数缺失不触发回退。发布清单将此迁移列为必需文件，macOS 激活前会拒绝缺件的发布包。

只有已停止的实例记录可以领取新代次。停止状态变更与凭据清除必须匹配捕获的代次。凭据指纹区分备份恢复后重复出现的代次编号。Linux 使用 `harness-<runtime-key>@<generation>-<credential-hash>.service`；终止会先把该代次的单元原子替换为空的屏蔽文件，再等待 `systemctl stop`。保留这些屏蔽文件，以阻止迟到的启动命令重新激活已经确认停止的代次。终止同时屏蔽并停止旧式按用户命名的单元。停止、启动和升级通过实例管理执行，让凭据、记账和监督状态一起推进。

Linux Runtime 单元使用 `Type=exec`，并保留其所有者私有的凭据源文件，直到精确的已屏蔽代次确认停止。这保证启动、自动重启及 Gateway 替换时 systemd 仍可加载凭据。停止未能确认时，凭据源文件继续保留。在 systemd 节点新建个人账号或分配个人 Runtime 时，用户名最长 23 个字符，加上 `harness-` 前缀后不超过服务账号的 31 个字符上限。本地启动器仍接受最长 31 个字符的用户名。

每个项目 Runtime 通过[已安装的 Linux 项目监督进程](deploy/README.zh.md#install)保留配置的 Unix 账号，并使用私有 PID 和 IPC 命名空间、`/proc` 及 `/dev/shm`。业务进程在 capabilities 清空后开始执行。监督进程转发停止信号并等待 PID 命名空间退出。项目启动指纹包含已安装的程序。已屏蔽代次以保留的检查点退出码结束时，进程 PID 和 cgroup 均为空即可证明进程已停止。Session 的持久性仍由签名回执验证。

生成的 systemd 单元保留目录路径内部的空格和字面百分号。含引号、反斜杠、尾随空格或控制字符的挂载路径会被拒绝。凭据源路径须避开空格和反斜杠，以便 systemd 255 将其完整传给执行器。

计划停机关闭新工作准入并等待 Host 验证最后的 Session 检查点。本地监督进程按确切的 Runtime 分配记录结果。systemd 确认整个进程范围退出后，Gateway 用该代次的启动凭据验证签名回执。项目停机期间，存储允许追加和回读现有 Session 的后缀，仍检查当前写入者权限、数据放置和部署写入代次。 Windows 本地的所有权记录和检查点回执通过原子改名发布时，已设置受保护的 DACL，仅允许文件所有者、LocalSystem 和 Administrators 访问。

Windows 本地监督进程先加入专用 Job Object，再启动 Runtime。Job 分配失败时，启动在创建任何 Runtime 进程前中止。只有分配租约释放，且该命名 Job 不存在或内核报告其中已无进程，恢复操作才会释放该代次的占用。缺少 Job 证据的 Windows 代次需要经过确认的系统重启。Windows Gateway 从操作系统的 `SystemRoot` 选择 PowerShell。工作区命令沿用子进程提供方对请求的可执行文件选择规则。

排空节点继续为管理员的精确 Runtime 停止请求同步撤权。停止仍检查所属电脑和指定代次。普通准入和执行就绪保持关闭，监听器观察到排空后关闭已有代理流。正在停止的项目可在排空期间为当前存储中的已有 Session 写入检查点。受管节点需要该代次的当前连接和租约。离线或隔离节点拒绝此类检查点。

Admin 的停止和重启响应携带 `X-Dsh-Runtime-Shutdown-Outcome`。精确 Runtime 控制也在 JSON 中返回 `shutdownOutcome`，重启时标明停止的代次。`confirmed` 表示已回读最终 Session 序号。`failed` 表示检查点或停机失败，`timeout` 表示宽限时间耗尽，`forced` 表示已明确升级至强制退出，`unconfirmed` 表示回执缺失或无效，旧 Runtime 停止也可能出现该结果。进程状态 `stopped` 表示进程范围已退出且资源已回收。Gateway 在关闭时按代次记录未完整确认的停机结果。[受管停机决策](../.agents/notes/implemented/architecture/2026-11-20-managed-runtime-session-shutdown.zh.md)

## 公网访问隧道

Gateway 子进程继承过滤后的宿主工具设置。调用方通过环境注入的 Git 命令配置留在调用方进程内。

部署页为每个节点持有一个受管隧道。临时与命名隧道子进程持续排空 stdout/stderr，并继承 Gateway 子进程环境过滤。选定的连接器令牌通过 `TUNNEL_TOKEN` 提供，不放入进程参数。`tunnel-stop-unconfirmed` 会保留清理句柄，在确认关闭前阻止替换；关闭会等待已接纳动作并拒绝新分配。命名配置在远端删除前校验域名，从选定区域取得所属账号，并在单独获取令牌前持久化每个已确认的隧道标识。重试继续未完成配置；即使当前选择临时模式，清除仍会移除保留的命名资源。参见[生命周期决策](../.agents/notes/implemented/bug-fix/2026-10-25-gateway-tunnel-lifecycle.zh.md)。

两种模式均保持 `starting`，直到 cloudflared 通过私有注册文件确认边缘连接；临时模式还要求取得 URL。停止／清除会立即以 `409 tunnel-start-cancelled` 取消此前接纳的启动；陈旧恢复读取不能覆盖较新的动作。启动取消、超时或清理失败时，继续持有进程，直到关闭得到确认。编程启动器立即返回 `TunnelProc`，通过 `ready` 单独等待就绪；`terminate()` 与 `exited` 还包含私有文件清理。上表时间设置通过部署环境提供。

管理区域在启动中和清理结果不确定时提供停止操作。读取失败显示重试入口，后台刷新保留动作错误与表单草稿。较长的连接器路径与公网链接在窄屏表单内换行。自动状态轮询不会与尚未完成的轮询重叠，使较慢电脑的响应能够完成首次读取。固定域名保存完成后，从密码输入框中清除提交的 API token。剪贴板拒绝写入时提示手动复制。

发现、版本探测和解压共用子进程环境过滤。停止会取消命名配置的准备请求和连接器注册，Gateway 关闭还会取消安装。下载失败会关闭响应与文件流；安装先在目标文件系统中验证可执行候选文件，再替换已有二进制。

## 专用验证机

设置 `HGW_VERIFICATION_HOSTS=on` 并重启网关和普通团队项目运行时，加载[验证工具](../packages/experimental/tool-verify-host/README.zh.md)。在「管理端 → 验证机」登记独立 Linux 机器、干净的 Git 基线仓库、已安装的 Node 和 SSH 辅助程序路径、辅助程序 SHA-256、带名称的命令参数数组及项目与账号授权对。将页面显示的 UUID 写入该机由 root 所有且不可改写的 `/etc/coharness/verification-id` 文件，再启用机器。将验证机编号和任务名提供给获准操作者。验证机应隔离生产凭据和敏感网络，完整文件沙箱无法限制所有读取或网络访问。

操作者须具备当前项目写权限、计算权限和独立授权，并使用人工审批模式。首次确认绑定会话、账号、主机配置版本和目录。每次运行另行确认具体传输清单和命令。编辑后机器停用并撤销现有授权。节点治理恢复包排除验证机配置与授权。现有 SSH 登记和会话头无需转换。

## 单窗口电脑操作试点

配置 `HGW_DESKTOP_ID` 后，根据[窗口操作](../packages/experimental/cua-window/README.zh.md)将 `HGW_CUA_WINDOW` 设为含 `helperPath`、`helperSha256` 和 `applications` 的 JSON 对象。选用此提供方前需清除 MCP 驱动覆盖项。`preview` 默认为 false。单独开启后，已确认的操作者可请求当前应用选定窗口的单帧预览。清除该变量后，下次启动时恢复既有桌面提供方。

## 管理端与项目授权

保存完整分享策略时需提交页面显示的更新时间，沿用默认策略时提交 null。旧表单会收到 HTTP 409。只改部分字段时，Gateway 在组织锁内合并变更。首次写入策略也会通知其他网关。批量撤销会核对操作开始时指定 Runtime 和会话的每条有效授权。只要有一条超出操作人权限，整批保留。选定这批授权后新建的分享单独生效。

普通改密在 `/account/password` 验证当前密码，并沿用登录限制。存储要求的首次改密使用当前有效登录。成功后保留该登录、撤销其他会话，且仅清理匹配已替换的初始管理员密码的引导文件。[浏览器改密升级说明](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/browser-password-confirmation/guide.zh.md)

退出登录旁的语言按钮以 **中** 或 **EN** 显示当前界面语言。紧凑屏幕把两个控件放在顶栏。组织模式下，点开标题右侧的当前电脑即可切换电脑或刷新目录。

在主入口的部署页使用[移除电脑](docs/deployment-topology/README.zh.md#transitions-and-recovery)，核验并移除不再使用的电脑登记。

管理端外壳包含默认的用户管理页。所属电脑拒绝读取项目元数据时，项目列表清除受影响项目的缓存名称和路径。点击「重试读取」可重新请求。用户列表渲染后，浏览器可在后台预加载组织模型目录的资源。实际模型数据在打开模型治理时读取。组织模型目录就绪并获得首次绘制机会后，后台任务可预加载「权限与计价」与「个人登记」共用的资源。打开页签即请求对应数据，脚本尚在加载时两者并行。其余页面在打开时下载各自的资源。页面资源加载失败时，可以重新加载当前地址。常规管理端导航仍可使用。

管理端生产构建为体积较大的 JavaScript 和 CSS 生成更小的 gzip 版本。客户端接受 gzip 时，Gateway 在原有资产地址提供对应版本。旧构建或要求原始编码的客户端使用原文件。私有缓存按编码区分响应。

资源资格与管家成员的管理读取会将当前活动组织管理员资格保留到数据库读取完成。准入前已撤销资格时返回403；并发撤销会等待已准入读取完成。服务读取器从 Admin 路由接收已认证账号 id。参见[资源读取升级说明](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/resource-policy-read-authority/guide.zh.md)。

Admin JSON 读取会在发送数据及专用响应头前复核当前账号资格。撤权返回403；查询不可用返回503 `admin-authorization-unavailable`。已提交变更结果保留所属服务的准入。自定义账号适配器和 Runtime 管理组装遵循[读取发送指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/administrator-read-publication/guide.zh.md)。

跨电脑更改运维、桌面、终端、SSH、插件或记忆权限时，所属 Gateway 返回保存后的权限和版本号。管理员为自己授权或撤销授权也会收到结果。旧版本仍返回 409。撤销账号或电脑访问权仍会中断转发。

Admin 表单在自己的浏览器页面中登记待保存编辑。切换电脑、跟随导航链接或使用浏览器前进后退时，可在新标签页打开目标，原表单保持挂载；刷新和关闭使用浏览器的未保存提示。模型页视图切换也会在 Provider、计价或辅助模型仍处于编辑状态时使用同一保护。表单值和凭证不会复制到浏览器共享存储。字段恢复到已保存值或编辑器卸载时，该编辑器的保护随之移除。

手动重新读取部署拓扑或节点配置，不会将无编辑的表单标记为未保存。较新的编辑、拓扑预检、保存或应用操作会取代同一表单尚未完成的重读；较早的响应不能覆盖草稿或较新操作的结果。重新加载 Runtime 分配配额时，只清除数值与服务端返回的已校验配额一致的字段编辑。其他编辑仍保留，供管理员复核。节点配置发布后若应用中断，下一次执行会先核对节点身份、写入代际和停写状态，再检查生效版本。上一版服务已健康时确认回滚。服务不健康时，使用保留的上一版配置重启。

`/admin` 托管从 `gateway/admin-ui` 构建到 `gateway/public/admin` 的 Vite SPA；外壳 `index.html` 携带 `cache-control: no-store`，使版本切换不会让被钉住的外壳继续引用已删除的哈希分块，`assets/*` 按内容哈希命名并携带 `private, max-age=31536000, immutable`。`/admin/api/*` 是网关 JSON API（非 `admin` 角色 403）。管理员发起项目有两种创建模式：**默认目录**只提交名称，并以 `0770` 权限创建或复用 `<HGW_PROJECTS_ROOT>/<name>`；**现有目录**提交名称以及从 Gateway 宿主机选择的目录。用户发起项目仍只提交名称，并在 `HGW_USER_PROJECTS_ROOT` 下分配目录。两种来源使用同一套工作空间、共享运行时、成员和对话模型。用户创建的项目把创建者设为 `rw` 所有者，并提供邀请生命周期操作；管理员可以在同一列表中查看两种来源并按来源筛选。

管理员项目创建和目录导入要求当前有效的组织管理员身份。延迟至撤权后的请求会在分配管理员目录或登记挂载前返回403。Gateway 从认证账户推导创建者。

Linux Runtime 启动与项目文档访问会重新检查保存的项目来源。用户发起项目可使用 `HGW_USER_PROJECTS_ROOT` 的子目录，管理员导入仍受保留根目录限制。启动从已分配所有者记录读取来源。符号链接替换、系统目录与配置根目录检查继续生效。

发布的策略包只包含代码、补丁和语言元数据。Gateway 在发布复制包前把目录设为0755、普通文件设为0644、可执行文件设为0755，使分配的 Unix 账号可以加载它们。外围 Runtime 主目录及私有策略、凭据文件保留现有权限与归属。

Linux 项目启动前，配置的执行账号必须已存在。Gateway 通过保留的目录描述符，将该项目固定的私有 Profile 目录、受管清单和 Gateway 生成的策略文件准备为对应 UID/GID，目录和文件分别保持 0700／0600。其他项目文件保留原有所有权和内容。账号查询、外部所有权、清单链接或目录替换失败时，不启动 Runtime 进程。

Linux 上的高权限配置准备通过目录描述符固定受管 home、策略包安装和清理使用的目录。生成的补丁、默认环境和策略投影均以私有文件权限原子发布。项目导入会排除独立配置的 Gateway 状态、备份、维护和凭据位置。Gateway 在确切配置的工作区为本节点创建并运行 Steward 项目。

<a id="project-directory-reservations"></a>

**项目保留目录。** 在 Gateway 启动环境中设置 `HGW_PROJECT_RESERVED_ROOTS`，例如 `["/srv/development/checkout"]`。目录浏览器隐藏每个保留目录及其子目录。导入时还会拒绝包含保留目录的上级目录。即使关闭管家，非空的 `HGW_STEWARD_SOURCE` 所指定的目录仍会受到保护。保留目录不会授予文件访问权限，也不会撤销本地 Runtime 已有的授权。

每个显式声明的目录必须存在、可读、可进入，且不能是文件系统根目录，也不能与管家或受管项目位置重叠。在 systemd 下可以保留子目录，但不能覆盖整个可用项目根目录。Gateway 在启动时解析目录别名，并在浏览、导入和 systemd 启动校验时复核。任一声明无法访问或指向别处时，相关检查会拒绝操作，直到目录恢复或配置修正。

项目删除要求在停止意图和目录移除前具备当前管理员权限。删除 Steward 返回409，不停止其 Runtime。停止意图前的撤权返回403且不改变 Runtime；之后的撤权可以保留已停止的项目。持久的 Gateway 所有操作在存储工作期间阻止替代进程启动及节点重分配，停机失败返回503。按[升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/project-deletion-lifecycle/guide.zh.md)应用迁移 078 并更新自定义组装；记账及部分失败恢复由[删除生命周期](../.agents/notes/implemented/bug-fix/2026-10-28-project-deletion-lifecycle.zh.md)说明。

`GET /admin/api/project-directories` 为现有目录浏览器提供数据。本地启动器模式从 `/` 开始，因此 macOS 外接磁盘显示在 `/Volumes` 下；systemd 模式显示只包含 `HGW_PROJECT_PATH_ROOTS` 的虚拟根，且配置根本身只能导航。每次响应包含一层排序后的目录，最多 1,000 条；隐藏目录带标记，并在 UI 中默认隐藏，直到管理员启用显示。离开 systemd 根的规范符号链接会被省略。浏览器绝不会读取管理员客户端的文件系统。最终创建项目时会再次解析和校验所选路径，并用稳定诊断拒绝非绝对路径、不存在、不是目录、不可访问、配置根外、Gateway 自有/保留、用户 home 和既有项目重叠的路径。受管名称会被修剪且必须恰好构成一个目录段，因此 `.`/`..`、分隔符、控制字符和经符号链接解析的逃逸都会被拒绝。重命名项目只改变目录中的名称，删除项目会保留宿主机文件。删除在获得写锁后捕获受影响的成员，因此并发提交的成员会纳入授权刷新；排队的成员插入拒绝已移除的项目。PostgreSQL 创建在节点事务锁内检查保留路径和重叠路径。用户项目创建失败时，只有不可能提交才会删除新分配目录；缺失提交确认和响应读取失败都会保留目录。项目成员变更复用事务连接；[项目创建事务说明](../.agents/notes/implemented/bug-fix/2026-10-23-project-creation-transactions.zh.md) 记录清理取舍。

同一 Gateway 实例管理器按用户串行应用目录授权变更，包括读取账号、写入授权文件和必要的重启。不同用户可以并行处理。

不使用 systemd 时，Gateway 先在同目录写入并同步授权临时文件，再替换生效文件。即使修订号不变，每次刷新模型策略也会核对已安装内容、摄取凭据和默认设置。Cloudflare 控制接口响应在解析 JSON 前受 1 MiB 上限约束。

备份登记记录源数据库实际应用的最新迁移版本。取消预览不会改变校验状态。校验失败会清空先前的校验时间，保留恢复时间。登记已更新时，旧校验结果不再生效。

`GET /admin/api/desktops/detail` 每页返回所有活动授权和排队请求，以及最多 100 条已释放授权和 100 条已结算请求。续页时将 `older.beforeFencing` 和 `older.beforePosition` 分别作为 `beforeFencing` 和 `beforePosition` 一起传回。两项均为不含端点的上界。零表示该项历史已读完。两项历史都结束后，响应省略 `older`。排队请求在截止时刻仍有资格获得授权。超过期限后，即使尚未执行定时清理，交接也会使该请求过期并考虑下一位。若排队者指定的 Runtime 分配已撤销，交接时该请求也会过期。管理员清理远端桌面时，按桌面所在计算机的 Runtime 目录核对分配。Runtime 一旦开始停机，即使仍保留原分配和代次，也会在交接时退出队列。桌面列表与详情对历史记录和当前记录返回一致的节点标识。

账户和管理员准入先对组织行申请键共享锁，等待独占变更完成。并发修改成员资格的事务仍能递增访问修订号。准入事务锁住账户和成员行后，再以共享锁核对组织是否启用。等待期间撤销的角色不能用于授权。

登录失败在多个 Gateway 间共享忽略用户名大小写的计数和事务锁。管理员成员覆盖操作在数据库事务内要求当前有效的管理员权限；仅有项目所有权不能执行这些覆盖操作。管理员权限拒绝返回403并记录失败尝试，保留项目数据且不刷新授权。显式修改项目成员身份时，同一事务会撤销该账户的待处理邀请；接受邀请不能覆盖已有成员权限。过期邀请不计入待处理数量，无需先尝试接受即可重新邀请。

项目变更与账户删除串行化，因此重叠写入不能恢复被删除账户的成员身份。目录授权更新可报告已确认的删除，不会重启该账户；未知账户仍作为错误处理。PostgreSQL 迁移 073–074 修复失效项目授权、模型授权和个人额度并保留历史。模型配置写入及启动分配恢复也会与账户删除串行化；具有执行记录证明的延迟用量仍可入账。参见[升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/project-account-deletion/guide.zh.md)。

接受邀请及认证用户发起的项目创建，要求账户和组织成员身份当前有效且组织可用；接受邀请还要求项目处于活跃状态。被拒绝的请求不能提交新的成员或项目。临时权限失效导致的拒绝不会消耗待处理邀请；账户删除沿用原有邀请清理。创建清理遵循[事务策略](../.agents/notes/implemented/bug-fix/2026-10-23-project-creation-transactions.zh.md)。

发出邀请要求当前所有者或管理员权限、收件人有效的组织成员身份，以及可用的组织和项目。PostgreSQL 还要求双方拥有项目固定所在电脑的使用权，并在接受邀请时复核收件人的电脑使用权；其他电脑的权限不能替代，也不要求在项目电脑上分配个人 Runtime。收件人不可用返回409；缺少电脑权限、发起者或作用域权限失效返回403。拒绝操作保留待处理邀请。SQLite 在同一个即时事务内检查资格并发布邀请。

`GET /account/api/activity` 对所选项目的可见成员消息和提问回答分页。可选的 `member` 公共 ID 在分页前筛选这两种动态。省略 `before` 的请求返回当前活跃的项目成员名单。保持筛选条件一致，将 `nextBefore` 原样传回 `before`。游标保留 Runtime 身份、微秒时间和单条回答标识。无效或不匹配的游标读取第一页。排序及历史回答规则见[动态记录决策](../.agents/notes/implemented/feature/2026-10-17-project-activity-feed.zh.md)。

成员为 `ro` 或 `rw`，普通用户的有效列表（私有 home 加成员身份，每条带 `label`）写入 `$DSH_HOME/directory-grants.json`。管理员在个人和项目 scope 都得到文件系统根目录的 `rw` 授权和 Full access 预设。该预设只改变 dsh 的应用内 sandbox 与审批旋钮；systemd 项目运行时仍受内核项目路径约束。角色变化会重写这份投影，并重启正在运行的个人实例。用户删除是逻辑删除：停止个人实例、释放其运行时端口分配、吊销会话、移除项目与模型访问、在登录和管理列表中隐藏账号，并保留审计、用量、对话和 home 历史；用户名保持占用。位于 `/admin/users/:id` 的用户详情页集中呈现单个账号的各项管理能力：资料、状态、运行时实例控制、SSH/终端/桌面/插件管理/记忆写入/维护空间资格、按模型的访问例外、显式项目成员身份，以及按用户的额度模式。

管理员页面的读取由已挂载页面拥有。模型编辑器让镜像与 Provider／模型读取者共享尚未完成的设置读取，每次显式刷新建立新一轮读取；设置和凭据写入使复用失效，同时保留修订号折叠与冲突恢复。插件、终端和 SSH 权限选择器复用其页面的项目列表与重试操作。用量页显示服务端选择的初始月份，不将该应答当作另一次月份请求。重新打开页面会创建新所有者，这些合并不保留跨页面或跨账户缓存。[管理端读取所有权决策](../.agents/notes/implemented/architecture/2026-10-23-admin-page-read-ownership.zh.md) 规定时效与取消行为。

账号管理在事务及密码哈希等待后重新检查发起管理员。创建、资料或资格变更、角色或状态更新、密码重置及删除，都会在账号副作用前拒绝失效权限；删除还会在停止个人 Runtime 前检查。当前管理员仍受既有的禁止自删和最后管理员保护约束。自定义服务适配器遵循[账号权限升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/user-administration-authority/guide.zh.md)。

管理端的用户、项目、模型、用量和审计页面共用一套视觉系统：克制的表面色、统一的页面与分区标题、状态徽标、共享指标卡、明确的加载/空状态/错误状态、键盘焦点环，以及用于变更操作的弹窗表单。项目详情包含成员、实例状态、生效的按路由模型授权（含全部开启与全部关闭）、项目默认跟随模式和单模型例外、自然月 token/成本/缺失用量汇总、回填已保存来源和上限的额度弹窗（包含明确的零额度与普通成员继承关系），以及额度来源、路径、发起方式、所有者、成员和生效模型的配置摘要。个人 Provider 与模型登记使用带可见标签、明确 `YYYY-MM-DD` 日期格式以及应用/重置操作的筛选器，编辑草稿时不会为每个字符发起请求，日期无效时不会发起请求。视口宽度大于 `840px` 时，侧栏导航独立滚动，品牌与账户控件保持可见，数据表便于横向比较；宽度不超过 `840px` 时，侧栏变为吸顶品牌栏加单行固定底部导航，其中包含五个主要入口和通往其他全部功能的“更多”菜单，表格行切换为易读的卡片，模型视图控件保持单行。宽度不超过 `560px` 时，表单网格改为单列、操作按钮填满可用宽度，弹窗接近全屏并让正文独立滚动。SSH、Webhook 和部署表格使用有界横向滚动区域，触控、指针及键盘均能到达各项操作。粗指针控件预留 `44px` 触控目标，同时遵循深色配色和减少动画偏好。修改界面后运行 `npm run build --prefix gateway/admin-ui` 重新生成静态资源；运行中的网关直接提供生成后的 `gateway/public/admin` 文件，不需要数据库迁移。用户、项目、SSH、远程桌面、文档、Webhook 和维护空间变更失败时，错误显示在当前弹窗内并保留草稿。用户、项目、文档、审计和个人登记的初次查询失败时显示错误，不宣称列表为空或数量为零。紧凑文档卡片提供具名详情按钮，身份验证字段在输入后仍保留可见标签。成员变更返回错误后，用户和项目详情页都会回读当前名单。若变更已经可见，提示仍会说明下游应用结果尚未确认。

模型单价显示六位小数，支持不带正负号的十进制数，也接受 `.5` 这样的简写。四项单价均按微元四舍五入。任一项为空、格式有误或舍入后超出安全整数范围时，编辑器会指出对应字段，保留草稿并停止提交。

组织模型目录就绪后预加载权限与计价、个人登记共用的分块。操作员打开详情页签时加载账号选项。个人登记会取消已被替换的请求，并显示当前应用的筛选结果。

管理端的共享表单字段将可见标签关联到控件，并将帮助文本作为独立的无障碍描述，同时保留显式控件 ID 和已有描述。悬停反馈仅适用于支持悬停的设备；紧凑操作按钮和分段控件在粗指针设备上保留至少 `44px` 的触控目标。多行文本框与其他表单控件共用排版和键盘焦点标识。月份选择框和紧凑选择框保留同样的触控目标，复选框标签扩大可选区域。手机端保留可见的月份标签，并为完整的本地化月份和年份预留空间。在高度不超过 `420px` 的桌面宽度屏幕上，整个侧栏可滚动，使导航保持可达。

管理端找不到页面时提供返回当前电脑用户管理的链接。键盘只留出一条狭窄区域时，弹窗滚动至正在编辑的字段。收起键盘后，弹窗保留草稿；可视高度足以容纳标题、正文与操作时，页脚回到可视区。

Admin 页面标题在浏览器标签页中标识当前页面。较长的账号、项目、文档与归档名称在窄屏卡片、弹窗标题和开关标签中换行；页面操作换行时不会挤压标题。可滚动数据表具有无障碍区域名称并可通过键盘聚焦；名称和所有者列将较长内容换行，同时为相邻指标与操作保留空间。审计筛选项按可用内容宽度换行，并为完整的日期和时间值预留空间。插件组合输入框保留可见标签。原生弹窗打开时使用视觉视口的高度和垂直偏移，使可滚动正文与底部操作适应屏幕键盘；视口很矮时，整个弹窗可滚动，标题和底部操作不会挤占字段的可达空间。个人登记筛选项在其最小宽度超出内容区前换行。用量、SSH 和部署读取失败时停止显示加载指示并保留错误。

项目详情的返回链接和电脑不可用时打开本机管理的操作，均使用触控尺寸。Gateway 登录与密码表单保留可见标签，将认证错误关联到字段，并在提交前校验密码长度范围。入口页对较长的环境名称换行，提供适合触控的控件和可见键盘焦点，并在请求减少动画时保持启动指示静止。浏览器验收命令及设备证据见 [Web 测试参考](../apps/web/tests/README.zh.md)。

项目重命名错误保留在打开的表单内，提交草稿不被清空。文档所有权转移仅适用于活动项目文档。审计行在请求结果旁展示安全的对象标识、配置代次、操作者姓名和执行状态，不返回原始详情或秘密。成功的 `/api/*` 代理流量是传输噪音，不再写入审计——只有失败（HTTP `>= 400`）保留——steward SQL 尝试则以不含语句原文的有界摘要（`steward.query`）镜像进审计日志。审计页按类别页签（管理操作、认证、模型拒绝、维护通道、失败请求、全部）组织事件，支持操作者/操作/结果/时间筛选、钳制分页和 `x-total-count` 总数头。

审计筛选、分页总数和延迟响应遵循[审计查询指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/audit-query/guide.zh.md)。只有最新选择的查询能够更新显示分页及其加载或错误状态。

构建后的审计浏览器检查需要临时 `HGW_TEST_DATABASE_URL`、调用方提供的 Playwright 模块文件及浏览器可执行文件。构建 Gateway 和 Admin 后，在 Gateway 目录运行 `node tests/run-built-audit-ui.mjs <gateway-lib> <admin-build> <playwright-module-file> <browser-executable>`。它在两个存储、桌面和窄屏下比较维护的无密钥记录；可选 `DSH_AUDIT_BROWSER_SCREENSHOTS` 保留渲染截图。

项目逻辑设置与服务器资源使用不同的所有权路径。`/account/api/preferences` 按账户保存语言、外观、六项字体字段、代码工作视图和会话展示偏好，即使当前处于项目作用域也仍然属于个人。偏好事务会保留当前账号、成员及组织资格；资格撤销的请求返回403。无法读取旧设置时返回503，不提交默认值，因此存储修复后可以重试迁移。账号偏好不要求电脑执行授权，参见[升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/account-preferences/guide.zh.md)。`/account/api/projects/:id/configuration` 返回项目主题策略和能力标记；项目 owner 与组织管理员可以更新它。`/account/api/projects/:id/model-settings` 及其凭据/发现子路径通过加密 PostgreSQL 行和 revision 栅栏管理项目 Provider。其他成员看到的项目设置面板保持只读，但仍会解释每项所有权边界。`/admin` 只汇总这些设置并链接到选定的项目作用域；目录路径、挂载、生命周期、额度和组织模型授权仍由管理员操作。

项目目录、详情、配置与项目邀请在准备完成后再次核验浏览器资格。成员资格或电脑授权撤回时不发布已准备的项目数据；所有者、主题与 `canManage` 采用当前权限，包括角色或所有权变化的情况。项目所属电脑变化后需要重新读取。配置能力采用当前权限，保留的 Steward 空间不声明成员管理能力。项目邀请列表在管理权失效后不再返回其他账号之间的邀请；仍有资格的成员保留本人收发邀请的历史。自定义协作适配器遵循[项目权限指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/project-manager-authority/guide.zh.md)。

账号邀请历史与待处理数量在准备完成后核验当前浏览器会话。注销、过期和要求改密时不返回响应数据。账号保留本人收发邀请的历史，不要求项目成员资格或电脑使用权；其他账号之间的邀请要求当前项目管理权限。读取保留邀请记录。

用量汇总保留所选个人或项目的计费归属，并在准备完成后再次核验浏览器资格。项目汇总要求当前项目和精确电脑权限；个人汇总仍归属账号。被拒绝的项目读取不会回退为个人总数。月份校验与自定义适配器遵循[用量读取指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/account-usage-publication/guide.zh.md)。

发现模型时，协议不受支持或列表请求遭拒均返回 HTTP 400 和 `model-discovery-failed`。密钥格式不可用时返回 `invalid-model-credential`。项目接口会根据底层错误识别被拦截的地址。网关仅返回固定错误码，不公开上游地址、响应正文和凭据。超时仍单独返回 504。目标账户或项目不存在、摘要模型不可用时返回 400。

项目模型设置、凭据状态及发现结果在返回前重新检查当前账户、成员资格、项目和目标电脑访问权限。当前所有权决定可编辑控件；转移所有权后，仍有成员资格的用户保留只读访问。已发出的目录请求可以完成，但已撤权的读取返回403且不包含元数据。非 Gateway 管理员账号发起的项目模型发现只连接公网单播地址：每次请求及同源重定向都检查连接时解析出的地址，拒绝回环、私有、链路本地和保留网段；失败时返回400 `model-discovery-target-not-public` 或 `model-discovery-failed`，不包含上游 URL、状态或响应正文。参见[项目权限升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/project-manager-authority/guide.zh.md)。

项目管理变更在所属数据库事务内重新核验认证参与者。账户及组织成员行的锁先于项目锁获取，并保留到提交；所有权及维护空间资格按当前记录检查。旧所有者及已撤权参与者会在变更或凭据准备前收到403。模型发现会在访问配置的目录端点前释放准备事务。浏览器提供的参与者字段不能授予权限；服务调用省略参与者仅用于受信任的内部维护。

项目路由和代理复核在同一条 PostgreSQL 语句中读取成员资格、当前管理权限及主题策略。Runtime 请求不读取完整项目成员目录。每次复核均读取当前授权，不在请求之间缓存权限结果。

Admin 的**归档**频道从 Gateway 归档索引列出组织级根对话，包括已回收空白草稿的维护记录。已归档、回收站和已彻底删除的记录分别位于三个文件夹式页签下；关键词、用户和项目筛选作用于当前页签。每行携带上下文操作——已归档页签下为恢复与删除，回收站页签下为恢复与彻底删除——并提供以聊天方式展示、把完整事件收进可折叠技术详情的分页阅读器和 JSON 导出。批量操作经确认弹窗后作用于同一范围；对所属运行时无法再确认的队列记录提供结束等待收尾。个人正文仍由所属运行时保存并按需读取；项目正文使用 PostgreSQL。归档引用删除只会将可空的项目／用户列置为 NULL，组织身份与复合外键检查保持不变（[引用删除决策](../.agents/notes/implemented/bug-fix/2026-10-04-archive-nullable-reference-deletion.zh.md)）。正文查看、导出和变更会写入审计，状态轮询不重复记录查看；审计行不复制消息正文。运行时归档快照携带 revision，Admin 离线变更会在运行时恢复后对账。同页维护对话框清理空白草稿：预览返回评估出的截止时间与候选根会话，管理员确认后清理请求携带该截止时间提交；清理在每个根会话的事务锁内重新校验空树、新鲜度、归档状态与存活草稿预约，不再合格的根会被跳过而不是让整批失败。草稿重试会校验已预留的规范 Session，即使浏览器提议了另一个编号。根会话锁先于预留行锁及其变更；并发释放预留时需要明确重试。未恢复的归档根会话不能获得预留。清理排除已归档、回收站及已清除的根会话，恢复后也需要满足截止时间。 首次草稿预留会在 Session 行存在前按组织、scope 和草稿身份串行化，因此重叠请求会返回相同的规范 Session id。

归档记录使用稳定的 `archiveId`，独立于 Runtime 内的 Host Session ID。元数据、搜索、运行时命令、详情缓存和文件清理都保留该身份；正文读取与删除还要求匹配已记录的 Runtime。不同 Runtime 的同名 Host ID 独立保留，未分配的历史数据不授予新 Runtime 归属。Admin 表格标明所属 Runtime；选择、轮询和操作使用归档 ID。草稿预留接收已认证的 Runtime UUID，因此兄弟 Runtime 的清理标记不能阻止新建本地草稿。参见[归档身份升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/archive-administration-authority/guide.zh.md)。

归档创建者筛选在共享存储和电脑内容卷中均包含保留的停用及逻辑删除账号。操作者仍须满足当前管理员资格；创建者的登录资格不决定历史记录是否可见。

直接删除项目会话时，所属内容库在删除会话树的同一事务中将附件登记到归档清理队列。归档仍生效或恢复尚未完成时，附件不会移交清理。清理任务删除文件前会再次核对文件身份和剩余引用。

计算大附件摘要期间，清理任务会检查内容库事务和持有的控制库事务是否仍然连接。检查失败会停止删除并保留任务，供后续重试。

归档清理分页跳过已有待执行清理命令的记录。共享历史包含最后一个可见事件，并按事件序号排列用户消息。Gateway 拒绝打开版本过新的 SQLite 数据库，并在审计详情中保留显式 JSON null。

会话归档的 `fromSeq` 指定每个 Session 各自的最低序号。使用同一归档与相同的 `fromSeq`，传回 `nextCursor` 即可按时间续读。同一毫秒内的事件按 Session ID 的 UTF-8 字节顺序排列，再按各 Session 内的序号排列。归档阅读器从项目事件封套中提取消息和工具结果。技术详情保留完整记录。

已提交的清理任务会留在队列中，直到 Gateway 确认暂存回执。移除暂存文件前，Gateway 会在阻止并发写入的情况下再次核对引用。若已有写入事务，清理任务稍后重试。回执格式损坏或暂存前源文件发生变化时，需要人工核查。

永久清理会隔离存储摘要或长度存在冲突的附件路径。所属数据库的清理队列保留归档 ID、路径和每组不同的摘要与长度，供人工核查。请在文件所属电脑上检查 `conversation_archive_file_cleanup` 中的 `last_error`，并在删除前用可信证据核实文件。

归档恢复、移入回收站、永久清理、结束等待和空白草稿清理将当前活跃组织、管理员账号及成员资格保留到事务提交，幂等重试也需要当前权限。使用同一幂等键的命令在读取命令记录前串行执行。定时清理在持有行锁时再次检查会话是否仍在回收站且已到期。准入前资格被撤销时拒绝操作，不改动归档或命令账本。批量端点继续逐项返回结果；空白草稿清理返回403。服务调用中省略永久清理或结束等待的操作者只用于可信维护。参见[归档管理权限升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/archive-administration-authority/guide.zh.md)。

归档详情与导出的 Runtime 响应使用 `HGW_UPSTREAM_TIMEOUT_MS` 限时，包含正文读取。未指定管理员的请求只读取已保存的索引。

归档列表、状态与空白草稿预览将当前管理员资格保留到数据库读取完成。正文与导出在访问个人 Runtime 前释放数据库连接，将已认证管理员带入排队启动和归档读取 principal，并在返回 Runtime 数据或索引回退数据前重新核验资格。运行时操作租约将精确的就绪 generation 保留到响应消费和清理完成。服务调用省略操作者只用于可信内部读取。

共享库与电脑独立内容库的混合归档分页、空白草稿批次复用同一个治理事务，因此有界连接池不会让请求等待自己已持有的连接。

归档永久清理先排队，所属运行时确认空闲资源释放后才执行。有活跃轮次、子任务、终端或待处理输入时拒绝，不删除历史。先清理 Review 数据，再按子级到祖先删除个人日志；项目数据在回执事务内删除。Admin 显示等待状态或保留失败原因，确认后才更新结果；状态轮询只读元数据，不重载正文。离线实例保留队列，后台不会启动它。实例长时间不可达时，管理员可对其队列强制完成：待清理请求立即删除服务端数据并收尾，待恢复或回收站请求标记为实例未确认。运行时若日后再上报已清理的根会话，会收到新的清理命令，本地残留仍会被移除。

已完成的文件清理任务只在所属组织和电脑内移除，包括路径已不存在或文件因存活引用而保留的情况。不安全的路径保留无租约任务，并在退避后重试。

SSH 目标元数据在 `/admin/ssh` 管理。可选的 `passwordRef` 是连接运行时解析的凭据名称，不是密码值。编辑器保留并显示该引用；明确清空字段表示不使用此引用，改用 OpenSSH 配置。API 更新省略 `passwordRef` 时保留已有值，明确传入 `null` 才移除它。两种操作都受目标 revision 保护。目标管理在数据库事务内重新核验认证管理员，包括读取和共享；被撤权管理员不能通过项目所有权保留管理端访问。项目所有者仍可在组织和账号活跃时自助读取 SSH 目录并管理共享，当前所有权在锁定的活跃项目上校验。

解析目标时，配置事务会锁定当前账号、电脑使用许可、路由对应的项目 Runtime 分配、SSH 资格和目标共享。Steward Runtime 还要求当前管理员角色和该电脑的 Steward 许可。

远程桌面端点、授权及审计查看在每次文件操作中使用已认证的当前组织管理员。并发 Gateway 与运行时授权写入保留已提交的撤销及其他主体记录。意外状态文件读取失败返回503，不重置配置；保存失败后应先读取当前状态再重试。[管理决策](../.agents/notes/implemented/architecture/2026-10-20-remote-desktop-admin-surface-boundary.zh.md)定义权限保留与发布规则。

端点配置了 `passwordRef` 时，在节点 Gateway 服务账号的凭据库中配置该引用。默认文件为 `~/.dsh/.credentials.yaml`，Gateway 进程的 `DSH_HOME` 可指定其他目录。见[凭据迁移指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/remote-desktop-gateway-credentials/guide.zh.md)。

隧道变更在排队工作开始时核对当前管理员。停止或清除隧道会在取消先前的启动前核对管理员。桌面协调器在持有资源锁时核对管理员。

<a id="project-progress"></a>

<a id="project-handoff"></a>
### 项目进展

成员可以从手动停机的标准共享项目进入**项目交接**，阅读当前纪要和自己可见的根会话中的问题。聊天和交接页通过同一个 Gateway 提交。查看和提交期间 Runtime 保持停止。项目存好答复后显示**已收到**，原会话记入答复后显示**已采纳**。项目纪要只把已采纳的答复计入素材。聊天和交接页都会标出需要复核的事项，包括尚未回答的问题。记录答复或撤回后，仍需复核。

聊天通过 `/account/project-handoff` 的 `dshLang` 参数传递工作台语言。单个 `en` 或 `zh` 值决定页面、账号变更提示和事项操作控件所用的语言。聊天中的提问卡沿用工作台语言，直接向项目 API 提交答复。参数缺失、重复或无法识别时沿用账号页语言。该参数不会修改已保存的偏好，也不会改变成员能访问的事项。

`GET /account/api/project-decisions` 按选定项目分配和可选的 `sessionId` 列出决定。`/account/api/project-decisions/:id/{answer,withdraw,void}` 接收原会话、成员看到的版本和客户端操作标识。第一个有权且提交成功的操作生效。答复者仍有写权限时可撤回已收到的版本。答复者被撤权后，根会话管理者可以填写原因并重新开放问题。已采纳的决定可用后续会话消息更正。若关联轮次因执行权限撤销或无法核实而终止，Gateway 会把答复标为 `needs-review`，并将它排除在自动重试之外。见[恢复与署名决策](../.agents/notes/implemented/architecture/2026-11-29-project-question-decisions.zh.md)。

`GET /account/api/progress` 读取共享项目的当前与每周摘要。`POST /account/api/progress/generate` 要求写权限。生成使用共享来源会话及项目获准使用的服务模型路由。每台电脑只扫描固定在本机的项目。获取租约和发送模型请求时会复核归属。Gateway 自有推理共用节点准入，等待后复查权限，并参与维护和关闭等待。来源可见性变化会使综合条目失效。后续生成从可见素材窗口重建。每周发布和历史保留规则见[纪要决策](../.agents/notes/implemented/feature/2026-10-21-project-progress-journal.zh.md)。即使最近一条普通消息已超出扫描窗口，自动扫描仍纳入可见共享根会话下新采纳的决策。

管理员通过 `GET`/`POST /admin/api/progress/digest-model` 读取、固定和清除组织纪要模型。这些操作保留当前管理员资格。选择器只提供组织自有且已启用的 completion 路由，并接受精确模型标识。并行保存会序列化；准入前已停用的模型或 Provider 不能被固定。响应反映已接受的事务结果（[权限规则](../.agents/notes/implemented/bug-fix/2026-10-29-model-administration-authority.zh.md)）。

每次素材前缀成功发布时，会在同一事务提交逐条消息/回答的消费记录。延迟到达的旧来源仍待处理；共用时间戳或消息锚点的来源保持独立。发布失败不会消费其中任何来源。展示水位记录已处理的最远位置，不用于选择待处理素材。

项目或发起账户的权限失效通过共享权限监视器取消排队和运行中的进展请求。组织失效或监视器丢失会取消本地全部处理。取消状态持续到发布结束；HTTP 清理完成后才结束资源占用。项目永久删除会随其他项目数据删除进展证据；归档仍保留证据。

每次提供商尝试在 `project_journal_requests` 保留不含凭据的完整请求正文、不可变的 Session 格式输入快照、受限响应、排队发起者和可重放的项目基础设施用量。快照通过普通 Session 读取器重建模型输入，独立于成员会话。缓存提示词 token 与未缓存输入分开计数。中断尝试持续占用，直至完成或通过匹配内核锁恢复；无法取得计数时报告用量缺失。项目归档保留记账。模型用量总计不会因一次手动按钮点击而虚构参与者。详见[进展纪要决策](../.agents/notes/implemented/feature/2026-10-21-project-progress-journal.zh.md)。定时投递保留失败回执以便重试，其他回执和项目摘要继续处理。整批达到上限且有失败时，下轮从本批最后一项之后继续扫描。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HGW_PROGRESS` | on | `off` 阻止新推理；已结束的用量仍会重放 |
| `HGW_PROGRESS_MODEL` | 未设置 | 优先 `provider/model`；组织设置优先 |
| `HGW_PROGRESS_MIN_ACTIVITY` | `8` | 无决策时要求的新成员行数 |
| `HGW_PROGRESS_IDLE_MS` | `1800000` | 自动生成前静默间隔 |
| `HGW_PROGRESS_INTERVAL_MS` | `14400000` | 自动处理间隔 |
| `HGW_PROGRESS_MATERIAL_WINDOW_DAYS` | `35` | 来源回看窗口 |
| `HGW_PROGRESS_MAX_MATERIAL_ROWS` | `200` | 成员/决策素材上限 |
| `HGW_PROGRESS_MAX_ASSISTANT_ROWS` | `60` | 代理上下文上限 |
| `HGW_PROGRESS_MAX_ITEMS` | `8` | 每个输出分节的条目数 |
| `HGW_PROGRESS_MAX_OUTPUT_TOKENS` | `4096` | 提供商输出 token 上限 |
| `HGW_PROGRESS_TIMEOUT_MS` | `120000` | 准入后的 HTTP 请求与响应期限 |
| `HGW_PROGRESS_RESPONSE_LIMIT_BYTES` | `1048576` | 保留的响应字节上限 |
| `HGW_PROGRESS_USAGE_REPLAY_BATCH` | `64` | 每次扫描重放的用量记录数 |
| `HGW_PROGRESS_LEASE_MS` | `600000` | 纪要生成恢复间隔 |
| `HGW_PROGRESS_SWEEP_MAX` | `4` | 每次扫描生成的项目数 |
| `HGW_PROGRESS_SWEEP_MS` | `60000` | 扫描间隔 |

<a id="plugin-management"></a>
## 插件管理

`HGW_PLUGIN_INSTALL_SOURCES` 接收逗号分隔的软件包形式及可选的主机规则。默认允许从 npm 或已配置的镜像取得注册表软件包。用 `registry:host[:port]` 限定注册表主机。Git 和 tarball 主机规则要求远程主机匹配。单独配置 `tarball` 也允许本地压缩包。Gateway 将该策略交给后续启动的 Runtime。

`/admin/plugins` 首先展示所选计算机上所有个人与项目空间的跨空间清单（含 steward）：每个空间可展开为组合包卡片，含本地化标题、版本、registry/git/本地路径/归档包来源徽标，以及运行时最近一次上报的活条目阶段；从未上报的空间回退展示已保存的组合。名称筛选回答"谁装了 X"，点选空间即绑定下方管理目标而不会启动其实例。其下，页面选择用户或项目管理对象，绑定其在当前节点上的运行实例，适配上游管理流程，支持包检查、安装、脚本批准、取消、启停和移除。节点或代次不匹配时必须重新读取选择。页面不会启动已停止的实例。一个融合矩阵直接读写 PostgreSQL 中保存的运行时插件组合：「当前」列展示运行实例的插件清单，实例停止时展示 profile 文件最近观测到的状态，其中开关通过运行实例立即生效；「启动时」列以乐观 `revision` 起草受管理的 patch 行和组合包选择，冲突时重新读取最新已保存状态而不是覆盖，下一次启动把已保存的组合投影进 profile 文件。运行中的实例发布时若遇到并发保存，会核对新修订。已保存的组合尚未投影时，后续现场开关可能被拒绝，请先刷新并核对。所选对象的插件管理资格可在页面内就地编辑；项目授权保留在独立区块。安装输出仅留在管理员请求中；传输丢失意味着结果未确认，不会自动重试。已注册的非账户设置以配置卡片呈现，继续使用现有设置所有者。表单显示解析值、继承值、归属和重启要求，只携带当前版本提交已编辑路径。秘密需明确选择保留、替换或移除本层值，绝不读回原值。发生冲突时保留草稿，管理员放弃后才能采用当前值。账户偏好仍在账户设置中管理。明确失去权限会清除私有操作流程及日志；旧目标迟到的响应不能使新目标失效。中心存储清除插件配置时，实例保留已分配的修订号。再次保存的修订号高于待应用和已应用的修订号。

所选 Web 运行时通过一次 `pluginManager/catalog` 读取共同提供包页面和高级组成矩阵，结果由生成的校验器验证，并执行与现有管理端点相同的 Admin 断言检查。活动控制器把已接纳的 catalog 值发布给其绑定的组成；矩阵不再单独请求活动列表。持久启动状态仍独立读取，在真实管理写入完成后刷新，而不是因初始空闲状态刷新。重叠的启动状态读取只发布最新读取，已确认的保存会淘汰更早的读取。配置保留独立的 `settings.describe` 读取。切换目标会取消所拥有的读取，晚到的 catalog、状态和写入回复不能发布到替代代次。窗口重新聚焦和显式刷新保留控制器现有的新鲜读取与排队重读行为。首次编辑启动配置时固定草稿的保存版本。后台刷新不会替换这个版本。折叠或筛选会关闭编辑中的设置表单时，须先确认丢弃更改。只有 Host 确认即时变更已应用，矩阵才会清除启动草稿。插件包和条目详情按所选条目加载设置。原始配置读取失败时可重试，读到值或明确的空结果后才能保存。刷新失败时会标明当前显示的是上次读取的插件列表，下次读取成功后清除提示。

干净的 Admin 检出需要根目录和 Admin 的锁定依赖。独立测试或构建前执行 `npm run prepare:remotes --prefix gateway/admin-ui`；完整根构建已经生成这两个 codec。浏览器门禁在共享运行时构建后构建 Admin 产物，并通过真实 Gateway 路由比较[安装区域快照](../apps/web/tests/plugin-administration.e2e.ts)。

## 维护中枢空间

每台电脑的日常运维与故障救援共用一个[独立维护服务](../docs/user/guide/steward-rescue.zh.md)。操作系统托管固定版本的 Web 安装。Gateway 或数据库故障时，使用直连 HTTPS 地址与独立凭据。终端、模型连接和对话记录都由这个独立安装管理。

[救援目录](deploy/rescue.Caddyfile)可以独立于[主站代理](deploy/gateway-edge.Caddyfile)运行。主站代理在浏览器打开页面失败时提供手动救援链接。按[部署指南](../docs/user/guide/steward-rescue.zh.md#advertise-the-entry)生成两个页面，并离线保存直连地址清单。

独立部署配置 `managementUrl` 后，运维人员可通过另行登录的 Gateway 窗口请求诊断摘要。`POST /admin/api/steward/diagnostics` 在读取清单前后核验节点资格，并记录 `admin.steward.diagnostics` 审计。仅向登记的来源返回时间、节点、汇总数量和首个异常 Runtime 编号。草稿由运维人员发送。

所选 Gateway 按同一权限检查入口查询和 `POST /admin/api/steward/credentials`，审计目录下载与密钥操作的审批结果。查看和重新生成都要验证密码并复核权限。签名审批绑定操作人、操作类型、救援主地址的源和本机一次性随机值，最长有效 30 秒。浏览器直接向[已启用在线管理的电脑](../docs/user/guide/steward-rescue.zh.md#configure-independent-access)提交审批。Gateway 不接收救援密钥。

[管理端清单](docs/admin/README.zh.md#steward)提供详细报告。旧报告无法判定之后启动失败的原因。[受管插件启动保护](../.agents/notes/implemented/architecture/2026-12-28-plugin-start-guard.zh.md)在确认启动失败后暂停该组合。运维对话只能查看状态。空间停止且文件与已保存组合一致时，管理员可放行下一次启动，原停机意图不变。

`HGW_STEWARD=on` 为在线授权与审计登记保留项目（`kind=steward`）。Gateway 准备工作目录并保存元数据。`HGW_STEWARD_RESCUE_URLS` 中有对应地址时才展示入口。账号选择 Runtime 时排除此项目。即使知道编号也不能启动、接管、停止或重启它。旧受管历史保留在原处。

Git 工作区准备异步执行，并使用 Gateway 工具环境过滤。`HGW_STEWARD_PREPARE_TIMEOUT_MS` 限制准备时间，Gateway 退出会在项目播种或 Runtime 分配前取消准备。取消通过本地子进程提供者等待 Git 与普通检出钩子结束；`HGW_STEWARD_PREPARE_KILL_GRACE_MS` 控制终止升级。已有供给分支保留其提交，重建的工作区从源 `HEAD` 分离检出。其他 Git 失败会直接报告，不再尝试分离检出来恢复；部分检出文件保留供检查。参见[准备流程升级说明](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/steward-worktree-preparation/guide.zh.md)。

在线访问要求活跃组织管理员身份、电脑使用权和有效的 `steward_access_policies` 授权。在 `/admin/steward` 或用户详情页管理该授权。保留项目禁用普通成员与邀请机制。撤销授权后无法继续请求诊断。独立凭据在对应电脑上另行发放和撤销。主站管理沿用原有权限和审计。

旧受管会话保留原有资源和[运维工具](../plugins/dsh-steward-tools/README.zh.md#diagnostics)检查。独立登录不会获得 Gateway 执行身份、SQL 操作权限或已保存的审批。

以下限制仅适用于这些受管会话。工具 `steward_query` 会校验活跃的维护中枢 Runtime，每次调用执行一条带审计的 PostgreSQL 语句。读取与 `dry_run` 预览使用独立的数据库登录，仅可读取本组织的运维数据。Gateway 筛除可能改变状态、阻塞其他工作或解释嵌套 SQL 的函数，并在收集结果后回滚只读事务。查询保留 64 KiB 语句、5,000 行、256 KiB 响应和 15 秒执行上限。写入需要仍具资格的管理员在同一维护中枢会话中给予 `allowed-once` 批准。批准在 15 分钟内对应已记录的工具、执行模式与 SQL 原文。写入和审计共同提交。按[维护中枢 SQL 升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/steward-reader-role/guide.zh.md)配置读取角色。

查询行和 dry-run 计划行按顺序保留前缀，同时满足请求行数上限与完整响应的 256 KiB UTF-8 字节预算。前缀之外的行会继续读取，但不会再积存第二份结果数组，写语句的 `RETURNING` 输出也遵循此规则；`rowCount` 报告完整命令计数，`truncated` 标明读取行或计划行是否有省略。驱动仍会先解码每个单独的行，再应用保留上限。

## 用户终端

`/admin` 的**终端**页管理带版本的项目资格；按用户的授权在用户详情页编辑。个人终端需要用户资格；普通项目终端还需要项目授权及可写成员身份，管理员同样适用。维护中枢终端改为要求当前管理员身份、节点绑定的 Steward 资格与用户终端资格；Steward 策略版本用于约束其许可。项目私有 Session 仅向创建者授权。资格撤销会停止保留进程并等待清理；Agent 权限选择和 Auto 资格不会授予终端访问权。

选择用户或项目后，可以列出当前节点上的终端身份、Session、创建者和进程状态。读取清单不会启动空闲 runtime。管理员可以明确关闭已经审阅的条目，但不能读取输出或发送输入。关闭绑定节点和 runtime 代次；重启后必须重新读取清单。清理失败保持可见，可以刷新和重试。[终端控制器](../packages/api/terminal-controller/README.zh.md)负责进程生命周期和浏览器恢复。

## Android 薄壳与完成通知

`apps/android-shell` 是通过 `DSH_ANDROID_WEB_URL` 加载已部署 Web UI 的 Capacitor 薄壳。普通 Web UI 修改直接发布到 Gateway，不需要重建 APK。只有原生工程、权限、包名、图标或通知处理逻辑变化时，才重新执行 `pnpm --dir apps/android-shell run cap:sync` 并构建。应用包名固定为 `com.coharness`。

薄壳可以独立注册 FCM 和 JPush。FCM 需要把 Firebase 客户端文件放到 `apps/android-shell/android/app/google-services.json`；Gateway 需要设置 `HGW_FCM_PROJECT_ID` 和主机上仅所有者可读的 `HGW_FCM_SERVICE_ACCOUNT_FILE`。JPush 使用通过 `JPUSH_APPKEY`（Gradle 属性或环境变量）提供的 Android JPush AppKey，Gateway 使用成对的 `HGW_JPUSH_APP_KEY` / `HGW_JPUSH_MASTER_SECRET`。JPush RegistrationID 以 `jpush` provider 保存；没有 provider 的旧客户端仍按 `fcm` 处理。华为及其他国内厂商通道是可选的 Gradle 集成；华为还需要 `agconnect-services.json` 和 `JPUSH_ENABLE_HUAWEI=true`。任何 AppKey、Secret、Firebase service-account JSON 或厂商配置文件都不得提交仓库。

Gateway 使用认证账户当前有效的企业和成员资格注册、删除 Android Token。持久化 completed turn 后，投递会检查创建者的当前账户资格、继承的会话可见性和设备归属。共享项目还要求当前电脑权限和项目读取权限。个人根会话和子会话只对所有者开放，并在领取提交前保留其精确 Runtime 分配与所属电脑使用授权；另一台获准电脑不能授权此次投递。缺失或已移除的运行时分配跳过。设备注册与账户偏好仍属于整个账户。通知只携带会话 id，并打开现有 Web UI，不暴露回复文本。PostgreSQL migration 010 增加按 provider 区分的 Token 唯一性；正常启动 Gateway 会自动应用它。

每台设备对每个完成事件只有一个投递领取记录。尚未过期的 pending 和 sent 记录跳过；failed 记录与超过 `HGW_PUSH_DELIVERY_LEASE_MS` 的 pending 记录可以重试。提供方准备和 HTTP 共用 `HGW_PUSH_DELIVERY_TIMEOUT_MS`，期间不占用数据库连接。只有当前尝试能结算或删除精确匹配的无效注册；设备转属后保留新账户的设备。远端提供方可能在网络超时前已经接受请求，因此重试可能产生远端重复通知。凭据初始化失败可在修复后重试。追加后的投递仍为异步方式，不增加后台 outbox worker（[决策](../.agents/notes/implemented/bug-fix/2026-10-29-push-delivery-authority.zh.md)）。

Android 使用已有令牌切换账号时，必须用 `previousRegistrationId` 带上原登记 ID。设备数超过上限或缺少换绑凭据会返回 409。超额账号仍可续期或移除已有登记。

`HGW_UP_ENDPOINT_ALLOWLIST` 接受以逗号分隔的 UnifiedPush 主机名。发送使用允许主机的 HTTPS 地址。账号的投递历史按原收件人显示。回执匹配 Runtime、Session、事件和设备。旧客户端可在仅匹配一条投递时省略 Runtime。

推送提供方的错误 body 会先按 64 KiB 上限读取，再进行 Token 错误分类，因此提供方异常不会让 Gateway 保留无界诊断响应。

未配置的推送提供方会记录投递失败，并保留设备注册。只有 FCM 明确返回 `UNREGISTERED` 时才注销设备，通用 HTTP 404 保留注册。重复提交数据库追加或修复批次时，只重试已有认领记录的投递。草稿转为正式会话后，仍带原草稿标记的重试必须匹配已记录的批次和其余元数据。个人 Runtime 通过认证后，在会话刷新成功时报告本地完成回合。Gateway 根据 Runtime 分配确定所有者，在认领设备时复查计算机使用许可。

## 项目协作对话

跨对话通信插件使用 `POST /internal/runtime/thread-messages`。浏览器通过签名身份读取和修改[账户权限](deploy/postgres/README.zh.md)。查找和投递需要智能体的 `scopeId`，来源根对话的执行作用域内必须只有一名已验证的执行者。两端都必须是本节点上可写且未关闭的根对话。每次更新只原子修改一项权限。同一 Runtime 内，本人创建的对话之间能否跨工作区通信由跨工作区开关决定。关闭时，个人对话须在同一本地或 SSH 主机上，且同属唯一的工作区，或都未归入工作区且工作目录明确相同。个人目录按所有者和会话 ID 索引工作区归属。关闭此开关时，同一项目中的本人对话须同属唯一的工作区，或都未归入工作区。不同 Runtime 之间的投递要求两端创建者相同，且两端都已开启跨项目发送。协作者必须位于同一项目中且双方均已开启协作。范围排除其他创建者的私有根对话和 Steward 空间。匹配超过 50 条时，Gateway 从各空间轮流选取有权联系的对话，直到填满这一页。浏览器可用 `peerTitle` 查询已知跨空间协作对象的名称。Gateway 按当前目录权限核验签名身份和两端对话，只在设置之外返回获准查看的标题。查询不会唤醒对方。

只有发起账号自己的两个对话之间明确点名或确认的修改任务，才能获得工作区写入签名。Gateway 在启动后重新检查两边的创建者。只读咨询、普通回信或单独批准增加轮次都无法获得写入签名。归档同步在判断哪些主对话需要归档时，忽略私有咨询分支的自动归档。

只读咨询保留双方主对话地址，回信凭证同时绑定私有分支 ID。Gateway 在回信时核验分支的执行身份，每次投递都复查双方原对话的访问权限。只有发起方 Host 经用户确认后才可将后续任务交给主对话，沿用已签名的轮次。

[设置页](../packages/client/ui-thread-messaging/README.zh.md)显示账号默认值、当前 Runtime 的个人覆盖和项目管理者设置的限制。Gateway 在投递前和冷启动后检查两端权限。回报和补充信息的追问沿用签名绑定的 Runtime ID 和会话 ID，双方改名不影响寻址。签名中到限停止的决定对本次任务持续生效。申请不限轮次前，宿主只能登记一次最终回执。只有原代次能提交获批的同一追问。设备协调使用独立鉴权的 `/internal/runtime/shared-resources` 接口，不授予对话访问权。

构建工作区后，将 `HGW_TEST_DATABASE_URL` 指向可丢弃的 PostgreSQL 测试库，运行 `npm run test:built-thread-web-assembly`。测试新建独立数据库，启动两个项目各自的托管 Runtime，通过两名成员的对话历史核对投递、回复、跨项目许可和权限变更。本地 HTTP 服务按脚本提供模型响应。每次交接前，测试向网关调度器提交正常负载样本，避免其他构建任务阻塞消息投递。

满足相同前提后，`npm run test:live-thread-web-assembly` 从环境变量或仓库 `.env` 读取 `DEEPSEEK_API_KEY`。该命令使用三个测试账号和两个项目，实际调用 DeepSeek 并产生费用，验证并发派单、重复提交、标题变更、取消和跨项目隔离。

查找时读取会话日志中最新的本地标题，无需启动 Runtime。查询最多 1,024 个 UTF-16 代码单元，可匹配标题、会话 ID 或目标标识。每次查找从各目标 Runtime 读取一页有上限的目录数据，跨项目查找最多读取一页本机可用的 Runtime 分配记录。结果最多包含 50 个标题及对应的项目名称和目标标识。`truncated` 为真时可缩小查询范围。会话 ID 最多占 256 个 UTF-8 字节。Gateway 只启动选定目标，复核两端权限后，受理去掉首尾空白后最多 8,000 个 UTF-16 代码单元的正文。每条任务和追问独立开一轮，回报可唤醒等待中的发起人。回信交换收发双方，校验原执行人、回执、步骤和正文摘要。相同请求 ID（最多 128 个字符）复用持久化入队标识。成功响应只确认已受理，不返回对话记录。

`wait` 按原任务回执等待，执行权限与投递相同。Gateway 只访问已运行的目标，在申请实例租约前拒绝重复等待和循环等待，并在返回状态前复核权限。连接断开时释放租约并清除等待关系。等待不会传递消息正文、工具输出、审批内容或其他参与人数据。

内部 `stopAll()` 辅助方法保留 systemd 单元。停止本地 Runtime 时，worker 在单个目标失败后继续处理，全部结算后按 worker 顺序报告第一个失败 worker 的首个错误。外部截止时间中断清理时，仍可恢复独立的本地所有者。参见 [worker 失败决定](../.agents/notes/implemented/bug-fix/2026-09-17-stop-all-worker-failures.zh.md)。

账户运行在个人 scope 或一个可访问项目 scope 中。个人 scope 保留每用户运行时及其持久化；每个项目使用一个覆盖项目路径的共享运行时。scope 选择端点先启动并等待目标运行时就绪。仅按所有者选择时，成功后写入 scope Cookie；显式 Runtime 选择保留各标签页自己的 URL，不改写该 Cookie。启动失败保留当前 scope。代理重试响应禁止缓存并声明两秒后重试，HTML 等待页把自动刷新元数据放在文档 head 中。Gateway 为所选运行时签发短期请求 principal，并在每次代理的 HTTP/WebSocket 操作中转发。长时间 HTTP/WebSocket 工作会持有串行 runtime lease；idle 回收会重新检查 lease 准入，若停止操作赢得竞态则使用新 generation 重试，而不会转发过期端口。运行时会在 Host 代码观察请求前验证组织、用户、scope、运行时 id 和 generation。私有运行时凭据与协作端点只允许 loopback 访问。完整决策见[项目协作对话](../.agents/notes/implemented/feature/2026-08-15-project-collaborative-conversations.zh.md)。

未指定目标的普通登录直接进入原有 Harness 工作台。个人分配不唯一时，浏览器入口按入口电脑、保留的原个人存储、分配时间和 UUID 选择有权限的默认个人环境，不根据连接状态选择，也不启动其他 Runtime。显式 Runtime／所有者链接仍严格解析，每个标签页保留已捕获的目标。

`POST /account/runtime/start` 失败时返回本地化、禁止缓存的 HTML。可重试的失败通过手动重试表单保留原 Runtime／项目；无效或被拒绝的目标提供环境选择。JSON scope API 保持机器可读。两种失败路径均不改写 scope Cookie，也不切换到其他环境。
账户上下文响应复用当前 HTTP 请求已经验证的作用域。PostgreSQL 用一次目录查询读取项目成员关系、管理权限、所有者、来源和主题。节点私有的项目名称和路径从所属电脑读取。项目权限读取同时返回管理权限和主题元数据；代理准入和事件流续租分别重新检查当前权限。成员关系和管理标记遵循[上下文读取规则](../.agents/notes/implemented/bug-fix/2026-08-26-project-scope-switch-performance.zh.md)。

活动的 `/api/events.mux` 与 `/api/events.host` socket 将原登录会话、nonce、身份/权限快照、scope 和 Runtime generation 保留在 Gateway 所有的登记表中。携带私有运行时 bearer 的请求只有在同步访问监控并只读检查登录资格及成员身份后，才能续租这些仍活动的登记。续租不更新登录活动，也不延长任何登录期限；权限变化、监控中断、socket 关闭或 generation 替换都会终止连接。每份替代签名的有效期仍不超过 30 秒。普通 HTTP 断言保持固定到期。续租暂时不可用时，Runtime 可在最近一次验证的期限内重试。该到期计时器保持生效，直到收到有效的替代签名。设置通过下一次私有启动凭据交付给 Runtime。见[事件 principal 决策](../.agents/notes/implemented/architecture/2026-10-23-event-stream-principal-renewal.zh.md)。

`GET /account/api/workbench/context` 从中心治理数据返回认证账号、已授权项目成员关系与已验证 Runtime 身份。它要求明确的 `dshRuntime` 和 `dshTarget`，检查可选的 `dshNode` 及入口允许的节点范围，不向该 Runtime 转发，也不启动它。节点所属项目内容在此响应中仍以管理标识表示。

所选 Runtime 的所属 Gateway 提供 `GET /account/api/workbench/rows`。个人工作区请求可使用 `kind=workspaces&include=conversations` 同时获取首屏会话，两页合计须符合响应字节上限。个人目录迁至节点存储前，每页通过一次治理库查询核对存储位置、当前权限并读取限定数量的目录条目。迁移后，所属节点在返回本地条目前再次核对位置和权限。

每次写入个人目录时，Gateway 都核对分配的计算机、账户和 Runtime 代次。接收方确认提交后，下一修订可只发送差量。迁移前，PostgreSQL 用一条语句检查权限并把差量合并到有序的 JSONB 目录。语句提交时，PostgreSQL 释放所持的锁。迁移后，计算机仅更新 SQLite 中变化的行和工作区成员关系。存储迁移或回执不匹配都需要重新发送完整目录。参见[个人目录发布决策](../.agents/notes/implemented/architecture/2026-11-29-personal-directory-publication.zh.md)。

账户工作台额外提供 `/account/api/workbench/catalog`，只返回个人空间和成员可访问项目的对话元数据，不包含 transcript 内容。只有个人会话目录和归档目录都读取完成，`personalComplete` 字段才为 true。个人 runtime 不可用时仍可返回经过 ACL 过滤的项目记录，但不完整的个人目录不能证明会话已删除，也不能移除已保存的个人窗格。浏览器 API 与 WebSocket 请求可以携带 `dshTarget` 选择器；Gateway 会在解析目标运行时和签发 principal 前，根据当前认证成员关系重新校验该选择器。这样并行面板可以保持独立运行时连接，同时继续使用同一套 ACL、sandbox 和 approval 检查。

项目成员分为 `ro` 和 `rw`。组织管理员无需项目成员记录，就对每个活动项目及其全部对话（包括私密根对话）拥有隐式 `rw` 权限。管理员专用的 `danger-full-access` 预设在个人或项目 scope 中都会在验证请求身份后提供；普通用户不能通过 `/permission` 或新会话默认设置选择它。在共享项目会话中，权限事件属于整个会话，因此管理员切换预设后，所有参与者看到的应用内预设都会改变，直到下一次获得授权的选择；systemd 项目单元仍把宿主访问限制在项目路径内。对普通成员而言，根对话选择项目公开或仅创建者可见，后代继承根 ACL。Host 操作会授权读取、写入、管理、fork、stream、审批和问题；PostgreSQL 只接受每项共享审批/问题的一份响应。项目运行时通过 Gateway PostgreSQL 提供方保存 Session header 和完整事件；其写入和读取解码器会在数据进入活动 Session 前要求精确的事件 envelope 字段与 surface 元数据。持久参与者元数据使模型与 transcript 能区分贡献者。Web 插件展示 scope、可见性、创建者、参与者和贡献次数，并为 `ro` 成员替换完整 composer；浏览器不是授权边界。

Auto 审查资格是每个用户独立的管理员授权（`autoReviewEligible`），普通用户与管理员的初始值均为 false。用户列表和编辑对话框在桌面与手机布局中展示该资格。只有管理员可以通过 `/admin/api/users/:id` PATCH 修改它，且要求严格的布尔值、审计记录和跨 Gateway 访问失效通知。授予资格不会启用 Auto，不会改变当前 Session，也不会改变新会话的默认权限；项目访问继续使用既有成员权限与对话 ACL。详见[管理员所有的资格记录](../.agents/notes/implemented/bug-fix/2026-09-22-admin-auto-review-eligibility.zh.md)。

桌面资格独立于 Auto 和模型权限。桌面协调页通过 `/admin/api/desktops/permissions` 编辑项目授权；按用户的授权在用户详情页编辑，未配置时默认拒绝。保存携带版本并拒绝并发覆盖。执行侧 `desktop` 能力要求每位已核验参与者具备资格；项目中还要求项目授权及可写成员身份，管理员也不能绕过。修改通过访问失效 outbox 发布。运行时仅当节点通过 `HGW_DESKTOP_ID` 声明交互桌面时才携带桌面驱动：启动组合随之挂载 computer-use 服务与已配置的 Cua Driver MCP 提供者，已配置的[执行提供者](../packages/context/gateway-execution/README.zh.md) 发布负责驱动准入的托管策略。资格本身既不提供根会话确认，也不提供桌面租约。

每个受管 Runtime 还加载[桌面可用性观察器](../packages/context/gateway-execution/README.zh.md)。未配置驱动的电脑在 Host 摘要和桌面状态中报告已知限制；观察此状态不会启动驱动，也不会修改用户资格。

Admin 的 `GET /admin/api/desktop-environment` 读取当前所选 Gateway 电脑的桌面会话信息，不启动 Runtime。部署配置、桌面权限与远程桌面配置会说明 GUI 缺失或尚未核验的情况。新主机未检测到图形会话时，不预建本机 VNC 端点；已明确配置的外部端点保持不变。桌面服务与系统权限仍需分别准备。

记忆写入资格同样独立于 Auto 和模型权限。按用户的授权在用户详情页编辑；项目授权经 `/admin/api/memory/permissions` 在项目详情页编辑，保存携带版本并经访问失效 outbox 发布。执行侧 `memory` 能力要求每位已核验参与者具备资格且项目已授权并持有可写成员身份，仅适用于项目运行时，在私有对话中始终拒绝。

桌面确认按实际活动根会话单独记录，并绑定已认证用户、当前节点、运行时代次及精确桌面。迁移 033 将其绑定到当前用户和项目资格版本。撤销确认会发布访问失效通知；撤销资格后重新授予仍需再次确认。私有执行 API 拒绝调用者提供参与者和节点。桌面租约归属绑定已认证运行时代次和实际活动根；经过验证的子会话共享该根，其他根不能续租、释放或确认其租约已停止。协调端从服务器取得节点和参与者，不复用浏览器断言。撤权后精确持有者仍可清理；获取、状态查询及续租则要求当前资格和确认。

执行授权记录已认证消息输入与问题回答的精确事实。来源记录 ID 只证明来源，不授予权限；参与者元数据与调用方提交的角色都不能赋权。会话谱系、输入、转发、执行范围与桌面确认属于精确的持久 Runtime，因此独立 Runtime 可以保留相同的原始 Host Session ID。资源准入只在同一 Runtime 与 Session 已有范围记录后要求不可变范围；另一 Runtime 的同名 Session 不会改变旧版累积授权的准入，同一已启用范围的 Session 缺少范围或使用其他 Runtime 的范围时仍拒绝。编辑保留此前的参与人。每次授权按当前账户与 Session 写权限检查已捕获执行中的每位参与人；插件管理要求每位参与人都是管理员，Auto 要求每位参与人都具备资格。当前输入来源未知时拒绝特权能力；新的已验证范围可独立于无关历史参与人执行。Session 累积参与人集合仍供审计使用。个人正文保留在 JSONL 中；登记谱系不会赋权。

私有执行 API 随精简的来源记录 ID 集合和主发起人返回单调递增的十进制 `revision`。其 `capture` 操作可在撤权后读取这些事实，但不授予执行权限。空的历史继承必须显式声明未知历史，且发送方集合确实为空；不能遗漏已记录的发起人。重放已消费输入、初始继承或接收消息不会重设后续归因。父子传递会验证捕获的主发起人属于所选来源记录，并保留该归因；发送方的后续输入不会改变它。

运行时监视连接接收 `ready`、失效提示和按配置发送的心跳帧；连接关闭或背压会释放订阅与计时器。数据库监听连接丢失会关闭这些流；在监控器重连、补读并完成待处理的本机取消前，新监视请求返回 `503`。监视通知不证明远端任务已经停止；运行时负责取消与重新授权。

Session ACL 检查会在每次操作中查询当前成员身份。会话创建及带参与者归属的消息持久化会在数据库锁等待后复核写入权限；撤权会使整次写入以 HTTP 403 被拒绝。维护空间的交互应答抢占也会在等待后复核管理员身份与资格。只依赖 scope 的 Host 操作最多在 `HGW_PRINCIPAL_ASSERTION_TTL_MS` 内使用已签名模式（默认 30 秒），长连接 stream 会在 principal 过期时断开。删除项目时，Gateway 会在该运行时的串行操作槽内停止共享运行时，再由 PostgreSQL 级联删除项目所属的运行时与协作记录；项目目录仍保留在磁盘上。

注销、密码或账户权限、项目成员关系、会话可见性或项目删除提交后，处理该变更的 Gateway 会关闭匹配的在途通用代理响应与 WebSocket，其他目标保持连接。该 registry 属于单个 Gateway 进程；其他 Gateway 进程或直接数据库写入产生的变化，通过操作授权与 principal 续期重新检查，不由此 registry 广播。

文档 broker 使用同一套运行时身份和成员授权执行跨作用域复制。它在个人与项目运行时 HTTP 端点之间流式传输源文档，绝不经过浏览器，沿用目标冲突命名策略，返回安全的逐文件结果，并把来源身份写入持久审计日志。项目到项目复制要求源作用域可读、目标作用域可写，复制不提供实时同步。复制规划在每个选中 ID 的父目录查找源元数据，保留选择顺序并共享整个规划的分页预算；请求中的目标目录只用于目标。运行时 JSON 响应与流式 body 受 `HGW_UPSTREAM_RESPONSE_LIMIT_BYTES` 限制，代理操作和文档元数据／生命周期请求受 `HGW_UPSTREAM_TIMEOUT_MS` 限制。文档请求停滞时会返回 HTTP 504 和 `DOCUMENT_SCOPE_TIMEOUT`，并释放 runtime lease；成功的内容流会持有 lease 直到 EOF 或取消，不受元数据截止时间截断。仅元数据的 transfer plan 五分钟后过期，并受进程（10,000 个计划／128 MiB）、企业（2,000 个计划／32 MiB）和操作者（100 个计划／8 MiB）三层的数量及序列化字节额度限制；计划被消费或过期时会释放全部三层计数。

其他操作者或企业提交计划被拒绝时，原所有者的有效复制计划会保留。每次源文件读取、上传请求和验证轮询都会复核发起账号及两侧作用域，再签发新的运行时 principal；管理员多目标分发也会复核当前角色。失败复制的取消请求使用配置的上游截止时间。参见[复制授权决策](../.agents/notes/implemented/feature/2026-08-24-cross-scope-document-workbench.zh.md)。

本地文档 broker 直接从各授权作用域的文档根目录服务 `/api/documents/scope/*`、transfer 列表、上传会话、目录元数据和管理员生命周期请求——个人作用域解析为所有者的 `documents/` 目录，项目作用域解析为项目根目录下的 `documents/` 树，并经过与运行时启动相同的项目路径校验。broker 在每个文档根上运行运行时自己的请求处理器和文件系统引擎，因此授权、命名、可续传上传、回收站和目录同步行为在两条路径上完全一致；目录所有权检查使用带签名的 principal，在运行时存活时携带其实时实例代次。文档是普通文件，运行中的运行时在下一次目录扫描时即可看到 Gateway 发布的文档。内容下载带着运行时的 attachment 与 nosniff 响应头直接流式写入客户端响应，JSON 操作则在内存中捕获、脱敏路径后经普通发送器返回。broker 为每个文档根保留一个引擎。作用域移除或根目录变更会等待已接收的 HTTP／目录索引工作结束，并在权限确认前关闭引擎；重新打开前会核对当前根目录归属。查询不可用时关闭缓存存储，并在恢复前拒绝新开存储。Gateway 退出时关闭其余引擎。未配置 broker 时，上述路由全部回退到运行时转发。

Gateway 退出先关闭 Runtime 启动准入并取消待完成的容量和压力额度等待，再排空已接受的写入。默认保留现有进程供后续重新接管。启用 Runtime 排空后，Gateway 等待待完成的启动结算，随后停止已追踪和分配给本节点的确切代次，最多同时执行八个停止操作。排空期间保留内部 Session 检查点路由和数据库。节点排空期间，Gateway 拒绝新的 Runtime 流量，并接受管理员对指定 Runtime 的停止请求。仍持有当前写入位置的停止中代次可以写入并读回已有 Session 的检查点。受管节点上的代次还须持有有效连接租约。Session 写入继续遵守代次、授权、维护和数据纪元检查。

Gateway 为每次启用的排空记录一份 `[gateway] Runtime drain` JSON 报告。报告单独记录清单是否完成和节点截止时间，并逐代记录停止状态及已取得的 `shutdownOutcome`。所有选中的进程停止与 Session 检查点均已确认，且 Gateway 其余清理成功时，进程才以成功状态退出。达到截止时间时，Gateway 记录已有结果和仍在排队或停止中的代次，再以非零状态退出。为服务管理器配置停止时限时，在 `HGW_RUNTIME_DRAIN_TIMEOUT_MS` 基础上至少为 Gateway 清理和报告留出 20 秒。

文档服务关闭时先停止 broker 准入，再等待已接收的授权与 HTTP 工作。每个根目录都会保留其 HTTP 作用域、延后的目录队列和文件系统引擎，直到这些 Consumer 结束；所有作用域均尝试清理后，关闭会报告引擎清理失败。浏览器与 Runtime 的目录索引投递在每个根内共用一个队列，覆盖接收游标查询、日志读取、提交及确认；各调用保留自己的授权与失败，其他根可独立进行。一个关闭阶段失败时会保留其原因，后续阶段仍会尝试清理；任一阶段失败都会使最终状态为失败。强制退出定时器会保持进程运行，直到清理结束或截止时间触发。

本地与运行时转发的内容都保留[文档 HTTP 所有者按类型区分的内联预览策略](../packages/host/userdoc-http/README.zh.md#known-limitations-and-deferred-work)，包括同源的原生 PDF 嵌入。作用域和账户授权仍先于内容读取，普通下载保留 attachment disposition。

浏览器使用的 `POST /api/documents/transfer/list` 由 Gateway 自己负责，而不再交给通用运行时代理。Gateway 先完成作用域检查，再从选定作用域的文档根直接应答，文档浏览不依赖目标运行时启动。就绪检查使用一次性 nonce，以及由运行时 bearer token 和身份派生的 HMAC 证明，而不是接受端口上的任意 HTTP 响应；运行时启动失败会返回经过认证的 JSON 错误，绝不会把浏览器重定向到回环运行时端口。作为最后一道代理保护，其他上游响应中的回环 `Location` 也会在返回公网响应前转换为同源路径。

Gateway 还负责 `/api/documents/transfer/uploads` 下的目标作用域可续传上传路由。浏览器在每个会话、分片、状态、完成和取消请求中携带紧凑的个人或项目作用域键。Gateway 每次请求都会重新授权，本地 broker 把分片流式写入目标作用域的文档根，不暴露其文件系统路径。临时会话属于已认证的发起者；项目写权限不允许操作其他成员的会话。[文档后端](../packages/attachment/userdoc-local/README.zh.md#resumable-uploads)负责持久化身份绑定、恢复和名称预留。

## 模型治理与用量核算

按 Runtime 签发的模型上报凭据，会把所提交的执行输入凭据绑定到 Session 所属的精确持久 Runtime；同一账号在一台或多台电脑拥有多个运行时时也不例外。账务仍按账号/项目汇总。撤销资格不会抹除该 Runtime 的有效延迟费用；其他 Runtime 不能借用这些输入凭据，也不能在事件正文中替换其上报身份。

组织和项目模型设置在同一快照内读取修订、提供方配置、模型目录和凭据状态。策略文件刷新失败时，已保存的成员或项目分配仍然生效。网关记录成功并安排有限次重试。模型登记报告按用户和提供方去重，同一提供方的多个模型只计一次。

管理 SPA 提供”模型”和”用量”页面。模型以精确 `(provider, model)` 路由标识。治理目录是包括管理员在内的每个角色的唯一授权来源。按路由角色默认（`admin` / `member`）、按用户 `允许` / `拒绝` / `继承` 例外和全局启用开关共同决定目录内路由的有效策略。新建项目使用项目级默认规则，自动授权当前全部可用的组织模型；新增目录模型会继续跟随该规则，直到管理员关闭项目默认授权或写入单模型拒绝。既有项目保留数据库中的默认规则。目录外的路由对所有角色拒绝；在个人运行时中，用户在设置 user 层声明的路由（BYOK，自带密钥）同时获得授权，用量归个人成本、目录无价则按 0 记，项目共享运行时不开 BYOK。策略投影还会把第一条获授权且已启用的组织路由写入运行时 home patch 作为组合默认值；user 层的 `agent-default-model` 选择仍然拥有更高优先级。策略变化会原子重写 `$DSH_HOME/model-governance.json`（权限 `0600`）；运行中的实例会监视该文件，验证通过后无需重启即可应用策略，无效的运行中文档会对新的模型请求 fail-closed。实例插件提供 `ctx.modelAccess`；`apiproxy` 过滤目录并拒绝选择/发送 RPC，而 `llm/stream` 中间件是聊天、标题、压缩和直接调用进入适配器前的最终强制点。

用户详情页展示的有效模型访问来自目标账号的服务端策略，包含其角色、Provider/模型启用状态和按用户的覆盖项。角色默认与用户覆盖只描述配置来源，均不能替代有效授权结果。

模型、Provider、凭据、访问及额度管理写入会保留当前管理员，直到提交。账号与项目覆盖还会保留未删除的目标账号或活跃目标项目。模型发现在准备已存或草稿凭据前检查当前管理员权限，再释放数据库连接并发出 HTTP 探测。浏览器 actor 字段不授予权限。准备前撤权返回403，不改变配置，也不产生发现请求；已获准探测期间撤权，则在发布模型元数据前返回403。参见[模型管理指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/model-administration-authority/guide.zh.md)。 共享管理员及项目管理准入也会在权限等待后检查当前强制改密资格；在准入前完成的密码重置会拒绝排队的管理操作。已经获准的变更保留其完成结果。管理页保存模型时带上编辑前的记录。SQLite 和 PostgreSQL 在写事务中比对，记录变化时在新增价格前返回 409。账号例外只显示所选账号的结果。额度编辑要求读取成功，保存后也须重新读取。

Gateway 通过启动检查并绑定 HTTP 监听器后，在后台校准模型策略。任务以有限并发处理目录查询返回的活跃用户和项目。单个 Runtime 的投影失败时，会单独重查其存储和当前策略，其他投影可以独立完成。重试耗尽后，日志记录受影响的所有者或 Runtime 及错误码。新的触发会合并为一轮后续扫描。维护期间暂停新的投影写入，恢复写入后启动一轮新扫描。关闭时取消待执行的重试，等待正在运行的校准完成。

仅管理员可访问的 `GET /admin/api/performance` 提供服务节点的 `modelPolicyProjection`、`databasePool`、`nodeForwarding` 与 `runtimeAssets`，`GET /admin/api/deployment/overview` 在一次压缩读取中聚合部署页初始分区。`modelPolicyProjection.status` 包括 `idle`（空闲）、`in-progress`（执行中）、`complete`（已完成）、`paused`（暂停）和 `stopped`（已停止）。一轮尝试结束后，`issueCount` 表示该轮问题总数，`issues` 最多列出 32 条，包含目录、所有者或 Runtime 标识及已识别的错误码。`complete` 表示扫描和重试都已结束，仍可能含有 `failed` 条目。接口直接读取内存快照。

PostgreSQL 取得目录版本锁后，在同一条语句中读取模型准入结果和已启用的供应商配置。个人 Runtime 同时持有当前账户权限。组织和项目路由保留各自的作用域与凭据，冷启动和策略对账使用同一套投影。

Runtime 准备及请求转发仍要求取得目标 Runtime 的当前策略。个人策略在准入后读取当前账号及成员权限。主动与惰性刷新同时比较有效内容和目录版本，因为账号角色变化不会推进该版本。凭据存储故障会保留现有策略和 intake Bearer。参见[模型策略权限指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/model-policy-authority/guide.zh.md)。

查看停用账号时显示无有效模型访问权，同时保留已配置的覆盖项。策略刷新跳过停用账号；角色与状态组合变更会停止其个人 Runtime，不再尝试重启。重新启用后遵循当前启动授权。

home patch 投影按 YAML 序列编辑，保留用户条目、注释和未经求值的 `!!js` 表达式。空文档、行内序列及显式文档标记在默认模型变更和移除后仍可加载。无效 patch 会在替换前失败；序列化可能规范化 YAML 格式。

审批回执丢失后，同一成员在仍有权限时可以重发相同答复。Runtime、根对话、审批和工具调用都必须一致。共享库与节点内容库均确认原决定，不重复写入。

管理端文档列表与统计独立加载。批次部分成功后只保留仍在列表中的失败项。文档恢复已提交但目录尚未同步时，响应包含 `catalogSyncPending: true`。文档位置游标仅接受 PostgreSQL `bigint` 范围内的正整数，越界时返回 HTTP 400。

文档目录 reconcile 会在写入前校验完整的元数据请求；PostgreSQL 批量方法可用时，删除列表会在同一作用域事务中一次应用，兼容提供方则保留逐文档回退。个人文档目录历史仅所有者可读。普通项目目录读取放行当前成员与组织管理员，写入要求 `rw` 成员身份或管理员权限。Steward 文档还要求当前管理员成员身份及已启用的 Steward 资格。用户总览的列表、总数与统计均排除已归档项目。只读成员已获准的文件系统列表，在尽力而为的目录同步被拒绝后仍然可用。

浏览器文档多目标复制会在每次源文件读取、上传请求及后续目标前，重新检查有效管理员角色。账号降权后，即使保留项目写成员资格，剩余请求仍会停止；成员获准的单目标复制继续可用。参见[多目标复制授权指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/browser-document-fanout-authority/guide.zh.md)。

文档投递发现目录游标早于本地已确认的日志前缀时，Gateway 返回 HTTP 409 和 `DOCUMENT_CATALOG_RECOVERY_REQUIRED`。Gateway 在运维日志记录准确的身份根与游标位置，并拒绝受影响范围的新上传。已有上传会话和获准文件下载仍可访问。恢复匹配的目录记录和历史后，重试确认已有上传。投递验证成功后解除限制。参见[文档目录恢复决策](../.agents/notes/implemented/bug-fix/2026-11-21-document-catalog-recovery-gap.zh.md)。

目录转换保留永久清理状态，在等待行锁后检查当前状态和保留截止时间。成员修改在提交前重新检查企业、账号、成员身份的活跃状态及项目写权限，所有权转移还会重新检查接收方资格。管理员生命周期操作会重新检查当前管理员权限。拒绝会回滚目录变更和历史，但无法撤销目录回调之前已完成的文件系统操作。详见[文档生命周期决策](../.agents/notes/implemented/architecture/2026-08-27-document-index-pagination-and-trash-lifecycle.zh.md)。

策略投影版本缓存最多保留最近 10,000 个主体/路径条目；淘汰只会让后续安全地重新写入文件。

## PostgreSQL 控制面

目录替换和批量移除先锁定初始文档行，再执行失效更新，并保留该快照等待期间提交的登记。会话仓库文本搜索让转义的字面包含匹配优先于模糊候选，包括中文与长事件中的短查询；空白查询不匹配记录。这些变更无需数据库迁移。参见[目录生命周期](../.agents/notes/implemented/architecture/2026-08-27-document-index-pagination-and-trash-lifecycle.zh.md)与[字面搜索](../.agents/notes/implemented/bug-fix/2026-10-25-gateway-literal-conversation-search.zh.md)。

管理员通过管理端或 `/admin/api/webhook-endpoints`（`POST`、`POST …/update`、`POST …/mutate`，支持 `enable`/`disable`/`remove`）注册 Webhook 端点。新端点处于停用状态、对受理请求返回 404，需管理员显式启用后才接收投递。每个端点绑定 Provider（`github`）、以 `HGW_WEBHOOK_SECRET_KEY_FILE` 加密的只写签名密钥、执行账号、个人或项目运行时目标、事件与动作筛选、按 `owner/repo` 完整名与载荷 `repository.full_name` 做大小写不敏感匹配的结构化仓库筛选、`{{path}}` 标题与提示词模板以及接收限值。Provider 向公开的 `POST /webhook/<端点号>` 路由投递；网关先按存储密钥验证签名，再做持久去重，通过的投递被派发到目标运行时的受管 `webhook-dispatch` 路由，每次投递受理一个会话。管理员可查询 `/admin/api/webhook-deliveries?endpointId=<uuid>`，并使用可选的 `cursor` 与 `limit`（1–100，默认 50）。响应提供有界的投递回执，不包含事件载荷或秘密。`submitted` 表示提示词已接收，不表示 Agent 成功；`ignored` 表示配置的事件、动作或仓库筛选排除了该投递，回执的错误代码指明未命中的规则；`unknown` 阻止自动重新派发。已落定的回执可由管理员通过 `POST /admin/api/webhook-deliveries/redispatch` 重跑，按端点当前配置生成一条有审计的新回执。预留服务分别接收受理限流窗口和正文防重放窗口。窗口内的相同正文在跨节点间共用一个回执，所有已见投递 ID 在窗口过期后仍绑定该回执。派发中或结果未知时，窗口之外的自动重复请求也会被阻止。

Webhook 管理、端点与回执诊断以及手动重新派发在数据库准入期间保留当前有效管理员。提供方预留保留有效企业和验证时使用的精确启用端点版本：端点不可用返回404，配置变化返回409，且不消耗接收额度。管理员显式重放可以使用已停用端点的当前配置。解析后的提供方载荷必须能无损 JSON 序列化，否则接收在分配回执前返回400。自定义服务传入认证管理员 id（[决策](../.agents/notes/implemented/bug-fix/2026-10-29-webhook-admission-authority.zh.md)）。

项目 Webhook 根会话默认项目可见；每个端点可选择执行账号私有。派发前和持久化前都要求当前项目写入资格；个人目标必须归属该执行账号。

Webhook 仅能在重新核验账号、项目写入权限和 Auto 资格后唤醒空闲回收的运行时。人工停止状态在 Gateway 重启和后台权限刷新后保持有效。有使用权的用户可以主动启动并打开；表单与重定向保留选中的 `dshRuntime`，不受其他标签页影响。被动重连不能启动。账号停用或维护期间拒绝启动。主体停用或删除、成员资格停用或运行时分配缺失时返回 `INSTANCE_UNAVAILABLE`，显式启动不能绕过。只有仍具备资格、但被停止策略阻止的运行时才返回 `INSTANCE_STOPPED`。无法确定历史停止原因的旧记录需要先显式启动一次。

钉死版本的 PostgreSQL 17 部署位于 [`deploy/postgres/`](deploy/postgres/README.zh.md)。Gateway 入口会应用其不可变 migration，并在配置的活跃企业与计算节点无法解析时拒绝监听。认证、用户、账户偏好、项目、个人/项目实例、共享项目对话、协作抢占、审计、模型治理、项目 Provider 配置与加密凭据、额度和用量都由 PostgreSQL 支撑。内部 UUID 保留企业外键，数字公共 ID 保持现有 HTTP API 稳定。SQLite 只保留为停止写入后的最终导入源和回滚备份；运行中的 Gateway 不会打开它。

PostgreSQL 会话存储通过 `PostgresConversationStore.forRuntime()` 绑定已认证的组织和 Runtime。原始 Host 标识仍属于各自运行时：正文、追加重试、继承、迁移前代、搜索、参与记录、交互响应、文件引用、推送和进度收据保留相同命名空间。未知历史独立保留为旧数据，不能由新分配认领。空白草稿维护保留每个已审核的 Runtime/Host 配对。参见[会话身份升级指南](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/postgres-session-runtime-namespace/guide.zh.md)。

消息文本、字面搜索和有界预览通过[无损文本迁移](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/conversation-nul-text/guide.zh.md)保留 NUL。共享活动与进展使用版本化事件查询字段；原始事件 JSON 和 Runtime 归属保持完整。

归档彻底删除后，Gateway 将经核对的附件移入 `HGW_STATE_ROOT` 下的 `archive-file-staging`。该目录必须归 Gateway 私有，且与附件位于可原子改名的同一文件系统。重新发现的引用只有在原文件名空闲时才会恢复暂存内容。原名已被占用时保留暂存附件，并让清理项等待处理。彻底删除前继续按历史路径读取附件。见[归档暂存决策](../.agents/notes/implemented/architecture/2026-12-01-archive-attachment-staging.zh.md)。

每次调用都会先以 UUID 写入运行时本地的崩溃安全 outbox。仅回环的 intake 在 PostgreSQL 中按 UUID 去重，按调用时间选择生效价格版本，并根据非秘密凭据来源标签归属公司成本（`file`/`project-env`/`request` 为个人，启动环境来源为公司，未知来源按公司成本保守计入）。账本不写 API Key、提示词或回复内容。自然月使用 `HGW_USAGE_TIME_ZONE`；Token 与公司成本额度支持角色默认、按用户继承/不限/自定义，以及项目继承或显式额度。额度只在 80% 和 100% 提醒，不阻断调用。`GET /admin/api/quotas` 回读已存的额度行：`subjectType=role`（`admin`/`user`，`null` 表示不限）或 `subjectType=user`（继承/不限/自定义三种模式）；用量页的额度弹窗在该读取落地前保持禁用。账务归属始终只属于一个用户或项目；共享项目记录在可确认时额外保存已验证的参与者 ID，用于非计费活动分析；无法还原的历史项目记录保持未归属。用户在 Web shell 看到持久阈值提醒；管理员看到分开的个人、项目和贡献者汇总、缺失计量次数以及明确的价格覆盖状态。PostgreSQL 按计费用户或项目和月份串行判定阈值，并发回执合计达到阈值时每档仅触发一次预警。
Admin 用量 API 保留原有主体汇总，并新增 `/admin/api/usage/overview`、`/admin/api/usage/contributors` 与 `/admin/api/usage/health`；贡献者行只是活动投影，绝不会加到项目账务总量中。归档身份仍会保留在 overview 中，使历史个人用量与已确认的项目活动能够继续和主体总量对账。切换月份时隐藏上一周期的总量和计量健康信息，两项读取成功后才显示新数据。
个人 settings 变化会使用同一套已鉴权 outbox，并以 `model-registration` 类型记录。Gateway 将 Provider/model 的新增、修改和删除与用量分开保存，并在管理员 Models 页面提供查询；记录只包含路由身份和时间戳。对每个账号，启动记录只补录没有登记历史的提供方和模型。删除后重新创建会产生独立事件。

## 部署维护与协调恢复

治理库恢复保留当前节点内容与互备授权；归属或受保护 schema 不兼容时，需要隔离恢复。参见[维护决策](../.agents/notes/implemented/architecture/2026-09-25-gateway-deployment-maintenance.zh.md)。恢复审批引用的策略和备份点保留原记录。引用的备份点或策略归属与目标端历史不符时，恢复中止。

治理重建点绑定源迁移台账和已审核的列清单。归档清理的摘要和字节数归节点存储所有。Schema 153 增加了这两列，它们的值不进入治理重建点。此前已验证的重建点沿用各自的原始清单。

数据库维护使用私密连接输入；原生客户端需要单独构建 libpq 适配器，自定义 Docker／SSH 包装命令必须实现其就绪协议。安装、配置及取消语义见 [PostgreSQL 维护客户端参考](deploy/postgres/README.zh.md#private-maintenance-connections)。

macOS 的 `release-control.sh activate <candidate> --rollback-target <directory>` 可预选一份完整 compiled 回退产物，其数据库兼容性由运维提前隔离验证。candidate 与 fallback 必须在任何切换或进程操作前解析为不同的 release 根直接子目录，且产物完整；拒绝 `current` 别名、缺失或不完整的产物及根外路径。失败时只恢复指定目标，并验证其 PID、工作目录和健康响应中的 release id；fallback 也不健康则报告失败，不再尝试其他旧 release。不带该选项时使用先前 release 回滚。旧 PID 与后代清理始终针对实际运行的 release。控制器只验证产物，不验证数据库兼容，也不读取或迁移数据库。见[受管 release 决策](../.agents/notes/implemented/process/2026-08-18-atomic-macos-gateway-releases.zh.md)。

维护管理在读取和已提交的状态转换期间检查并保留当前活跃企业管理员资格。进入、退出和节点状态变更与操作记录一同提交，并发进入只产生一条窗口记录。恢复登记还将属于本企业、已验证且完整的备份保留到接受请求。已撤销的账号、角色或成员资格返回403；数据库意外失败返回503，不会提交一半的状态转换。可信独立应用器仍按其部署归属执行。

写者收敛前，运行时进程必须确认已停止，普通离线节点也不例外。已记录的灾难隔离可单独证明整机不能继续写入，但要求节点与 Runtime 凭据已撤销、租约已清除、所有运行意图已停止。Admin 分别显示隔离证据，保留原进程观察状态及实例数量。管理员可在维护期间按所属用户或项目停止实例，也可停止指定 Runtime 代次；当前授权和代次检查仍然有效。恢复前的陈旧进程不能停止任何一种目标。恢复应用器在文件核对完成前持有独占数据库咨询锁。恢复 SQL 还持有自己的事务锁，并在变更前和提交前核验协调后端身份；本机 Docker 命令代理退出不能解除数据库互斥。失败的恢复保持 `restoring` 并阻止退出维护，可通过 `pg:deploy restore` 重试；只有完整文件核对通过后才返回维护状态。普通离线声明只允许已过期且明确报告零写入的心跳退出等待。新鲜心跳须确认维护纪元并报告零写入。首次心跳后若计数未知，必须取得新报告或确认物理隔离。

升级与恢复是受控操作，而不是只依赖启动迁移或 `deploy/postgres` 的 shell 脚本。`harness.cluster_control` 每个组织一行：模式（`serving`/`maintenance`/`restoring`）、节点必须确认的维护纪元、围栏陈旧写者的写纪元、以及操作员备注。`harness.deployment_operations` 是操作台账；`harness.backup_records` 登记每个转储及其受管文件清单、验证状态和取材时的写纪元。每个计算节点在 `maintenance_applied_epoch` 上报已应用的维护纪元；心跳新鲜但未确认当前纪元的节点计为活跃写者。启动完成前或没有发行信息时，Gateway 只报心跳。上报发行信息时，心跳与发行登记一起提交。启动 ID 冲突时，两条记录都保持原样。共用节点和私有状态目录的 Gateway 上报前先取得本机独占锁。重启时保留该节点模型锁目录中的 `control.lock`。Gateway 观察到数据库写入代次不同后，须重启才能重新写入。较早维护轮次的迟到心跳不能恢复后台工作。同一轮次已恢复服务时，迟到的维护结果不能再次关闭写入。复查失败时，本次请求仍会失败，后台工作等待下一次确认已开放的心跳恢复。每轮只触发一次整体恢复。管家工作区准备若仍在等待准入，后续开放心跳会继续调度，直至该轮首次启动。早先轮次排队的管家准备任务不能占用新一轮的启动机会。管家准备任务等分配提交后再向数据库确认可写。未启用管家、节点不支持管家或治理重建待审核时，该任务不占用数据库连接。即使连续两次都读到开放状态，只要维护轮次增加，也须在下一次匹配的开放心跳执行恢复工作。启动失败时，本地模型回调结束后释放模型锁，并留下登记文件。数据库可能已被恢复替换，后继进程须核对登记文件与数据库中的所有者。仅当注册写入前的代次检查明确拒绝时，进程才会在仍持锁且文件身份匹配时移除本次新建的文件。提交结果不确定时保留文件。旧版写者或使用不同状态目录的进程仍须由外部监督方禁止并发启动。Gateway 在允许业务写入和监听 HTTP 端口前先完成首次控制心跳，只在启动完成后才上报发行版本。维护期间可读取已有进程并计入容量。补建用户和项目的 Runtime 分配须等心跳确认可写，并在分配事务取得端口锁和管理员锁后核对启动时的写入代次和心跳上报的维护轮次。等待任一锁超时时，窗口已关闭则延期分配。原窗口仍开放时报告启动错误。首次桌面授权清理也须通过业务写入检查。维护期间暂停写入后，启动完成且心跳确认已恢复写入时，Gateway 重新安排清理、管家空间准备和模型策略同步。写入代次为 1 时，首次发布公钥、初始化网关资源或首次心跳均可在各自事务中创建缺失的组织控制行。公钥发布和网关模型记账须锁定匹配的写入代次直至提交。维护期间允许初始化和结算，暂停新增模型授权。进入维护和完成恢复时清零该组织尚未使用的启动额度。恢复服务后，排队任务须等新的压力采样。恢复期间三者均暂停。关闭时若写入代次已失效，进程会等本地工作结束后释放内核锁，并保留所有者文件供后继进程核对。恢复期间，心跳提交前会锁定已核对的写入代次。若恢复先推进代次，旧进程的上报会失败。普通离线节点继续心跳时会回到 `active`，灾难隔离节点不能重新激活。

备份列表返回展示所需的元数据及是否存在带版本的清单。验证和恢复由 Gateway 读取所选记录的完整清单。

维护窗口开启时，Gateway 以 503（`maintenance`）拒绝变更类 HTTP 与 runtime 调用；恢复后推进的写纪元会拒绝所有在恢复前启动的进程（`stale-epoch`）。管理端 Deployment 页与 `pnpm pg:deploy backup` 通过同一服务创建并验证备份；恢复请求由独立的 `pnpm pg:deploy restore` 应用器执行。`HGW_PGDUMP_COMMAND` 和 `HGW_PGRESTORE_COMMAND` 配置 PostgreSQL 命令封装，`HGW_PSQL_COMMAND` 可选择配套的 SQL 执行器，`HGW_BACKUP_DIR` 选择私有备份存储。

Gateway 子进程不继承 `GIT_CONFIG` 系列设置。Steward 准备工作树时忽略全局与系统 Git 配置。使用 systemd 时，必须先为运行时账号准备主目录，再由 Gateway 发布授权。

PostgreSQL 命令子进程使用 Gateway 清理后的工具环境。无关的 Gateway、Runtime 和凭据类变量不会继承；标准的 `PGPASSWORD`、`PGPASSFILE` 和 `PGSSLKEY` 输入在已配置时仍然可用。自定义封装接收私密数据库输入与 PostgreSQL 设置，不依赖其他 Harness 配置。

命令失败详情最多保留 stderr 的 8 KiB 完整 UTF-8 前缀；进程状态和命令上下文不计入该 stderr 字节上限。

完整备份要求维护状态、运行时已停止，以及数据库数据操作租约。创建与校验在命令准入和注册记录写入期间保留认证管理员。配置预览也在发布 POST 读取结果前检查当前权限。校验与配置预览要求标准格式的注册记录 UUID；格式错误返回400，合法但不存在的身份返回404。撤权拒绝后续准入，不把有效备份误标失败；注册被拒绝前已捕获的文件保留供操作员清理。 用户删除导致运行实例行移除后，保留的用户仍是数据所有者；缺少该行时，本地归属必须以已确认的单组织、单节点拓扑为前提。创建账号在数据库事务内先登记将预建的文档目录，再创建目录，因此从未启动运行时的账号也在覆盖范围内。数据库提交失败时保留诊断文件，不把它们归到其他账号。每个运行时的存储提供者在 `DSH_MANAGED_DATA_MANIFEST` 中登记实际解析后的路径；配置改变后仍保留之前的路径。备份捕获获准根目录下的全部普通文件和空目录，以及节点所有的配置与凭据，并记录副本字节摘要、权限和所有者。会话保留全部已提交代次，包括损坏的原始记录；附件、User Documents、历史 Review、外部成员绑定和待投递的治理 outbox 记录保留各自所有者定义的存储。项目源码、SSH 工作区、未知文件和链接不会因递归打包状态目录而被认领。缺失清单、未批准的自定义根、符号链接逃逸或不完整快照均拒绝操作。文件复制拒绝零进度写入，在部分写入之间响应取消，并在同步后再次检查取消，再发布捕获摘要。完整数据包目前要求一个组织和一个计算节点；本机数据包不能证明其他节点文件系统已被覆盖。

清单中记录的 `@deepseek-ai/dsh-agent-presets` 与 `@deepseek-ai/dsh-agent-preset-registry` 两个 owner 都仅覆盖精确的规范默认目录 `<runtime.dshHome>/.agent-presets`；此兼容不批准自定义根或未知 owner。收集只对物理备份根去重，不重写清单字节。迁移保留全部原始所有权记录，并对两个名称执行相同的 preset 配置检查。

替换已复核的清单副本时，网关先完整写入并同步原件，再通过硬链接独占发布。已有证据必须逐字节匹配。文档私有目录中只要有文件，备份就必须包含元数据，Windows 也遵循这一规则。

部署在读取前后都会对照已审核版本，核对打开的清单文件。清单发生变化时，请核对当前清单后重试。

对于提供者记录未包含的历史根，节点管理员使用[受管数据记录格式](../packages/util/managed-data/README.zh.md)提供私有的 `HGW_MANAGED_DATA_APPROVAL_FILE`，owner 前缀为 `user:<public-id>/` 或 `project:<public-id>/`。复核当前和已停用的存储位置并停止写者后，执行 `pnpm pg:deploy inventory adopt --runtime user:<public-id>`（或 `project:<public-id>`）。此命令只追加明确批准的根，保留已有记录并登记采纳操作。批准也不能认领整个项目工作区或 Harness home。不会根据熟悉的目录名推断缺失记录。

恢复在打开写入保护状态前检查 schema 资格。已登记备份必须匹配当前迁移版本；应用器在捕获保护副本前，比较实际转储的完整迁移版本、名称及校验和。元数据不可读或不一致时，备份 id 和直接转储恢复都会被拒绝，并保持维护窗口。可接受的归档元数据与已有窗口的恢复限制见[恢复 schema 升级说明](../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/restore-schema-preflight/guide.zh.md)。

恢复合格备份前，应用器先创建并验证当前数据库与受管数据的完整保护备份。保护备份身份及选中转储／清单摘要与恢复保护状态同时提交；重试复用第一次保护副本。数据库事务保留当前维护、操作和备份记录，并拒绝不同的组织或计算节点身份。文件核对只在受管根内移除后来新增的成员，恢复记录中的字节和元数据，且完整成员验证通过后才返回维护状态。恢复保留当前节点配置、修订号和数据库连接文件。当前节点尚未执行的应用请求仍须通过写纪元核验；数据库恢复不能重新授予旧请求执行资格。可预览备份中已应用的设置供管理员另行审阅；恢复不会应用旧的待处理请求或旧地址。数据位置或节点身份不同会在替换数据库前拒绝，要求明确迁移。台账同时记录选中的清单和保留这些控制文件的派生清单。保护副本保留到管理员明确清理。失败保持写入关闭；`pnpm pg:deploy restore` 继续已登记的目标，不会重新备份部分恢复状态。旧式浅层清单不能作为完整备份。持久性与恢复规则见[维护说明](../.agents/notes/implemented/architecture/2026-09-25-gateway-deployment-maintenance.zh.md)。

文档身份清单包括公开文件、私有元数据、同文件系统保留对象及目录归属记录。目录绑定只序列化逻辑所有者类型和公开 id；Runtime UUID 和代次仍属于请求授权字段。活动身份域保留原始对象证据、摘要和目录 setgid 权限。恢复先核对完整字节，再重建活动文档的硬链接并重新绑定新的内核身份；逻辑 id、创建者、回收操作及投递位置保持不变。退役私有存储的原始元数据、回收站字节和上传清单保存在经字节校验的归档中；恢复时保持其与活动身份重新绑定的分离。同一物理公开目录对应多个活动身份域、未经对账的活动文件编辑或不完整证据会使备份无法通过验证。已有存储连接会拒绝被替换的元数据文件，并需在恢复后的写纪元保护下重启。

上游在响应头发送后复位时，Gateway 会销毁尚未完成的下游 HTTP 响应。浏览器和缓存收到传输失败，而不会把部分响应体当成成功结束的完整内容。详见[代理错误处理决策](../.agents/notes/implemented/bug-fix/2026-10-12-gateway-proxy-error-listeners.zh.md)。

跨电脑转发保留请求的错误监听器直到传输对象销毁完毕，包括 HTTP 或 WebSocket 握手失败后重复送达的错误。迟到的传输中止只终结所属请求，不会重启 Gateway。节点服务的 HTTP/2 响应在可读响应体排空且重置码为零后完成。流被重置或提前关闭时，受影响的下游响应返回传输失败。

## 跨 Gateway 撤权

账户工作台按每条个人根会话的精确 Runtime 分配及其所属电脑的当前使用权限进行检查。另一台电脑的授权不能暴露其标题、工作目录或其他目录元数据；个人 Runtime 不可用、工作台使用账户目录时也不例外。其他电脑上已授权的根会话以及其他账号保留既有可见性。

用户登录和 Cookie 校验都要求组织、用户及成员身份处于活动状态。登录在密码验证后、创建会话前再次检查这些状态。组织停用时返回普通认证拒绝，不披露组织状态。详见[组织认证决策](../.agents/notes/implemented/bug-fix/2026-10-24-disabled-organization-human-auth.zh.md)。

浏览器按绝对期限保留会话令牌，向上取整到整秒。服务端校验同时检查空闲与绝对过期；浏览器保留令牌不授予任一截止时间后的访问权。条件空闲续期先提交，再获取新的权限快照，数据库行锁不会跨远端结果传输保留。权限读取失败时，即使续期已提交，也不返回身份。[会话保留决策](../.agents/notes/implemented/bug-fix/2026-10-24-browser-session-retention.zh.md)记录传输及升级规则。

现有账号、项目、对话、归档或文档的访问权限变更提交后，组织内每个 Gateway 都会终止对应主体正在代理的 HTTP 响应和 WebSocket。新请求先补读持久授权记录，再在运行时准入后复核登录和项目权限。目录授权变更还会停止受影响的本地运行时，使其下次启动时读取当前授权。新建 Session／文档登记、消息追加、统计和登录过期时间的滑动续期不会终止流量。

监听器处理变更前若分配已经退役，Gateway 通过保留的精确进程句柄确认停止，随后回收该代次并确认撤权修订。进程归属仍待确认的预留继续占用资源，修订保持待确认。参见[访问失效决策](../.agents/notes/implemented/architecture/2026-09-22-cross-gateway-access-invalidation.zh.md)。

节点公钥缓存清空后，先前的查询仍可向原调用者返回结果，只有新查询能写入缓存。

个人会话请求转发到已就绪的 Runtime 时，如果目标端已有签发方先前发布的公钥，它会在同一条语句中核验当前公钥和租约、浏览器登录、电脑权限及 Runtime 代次。目标端在分发前消费请求 nonce，响应期限取登录、租约和签名的最早截止时间。详见[治理往返决策](../.agents/notes/implemented/architecture/2026-11-06-governance-round-trip-collapse.zh.md)。

PostgreSQL 监听连接丢失时会关闭已准入的代理流量。重连等待取消完成并补读遗漏记录，再允许新流量；签名 principal 过期仍是额外的限制。冷启动 Gateway 从计算节点已成功应用的运行时版本继续处理；已有进程重连时保留自己的游标。保留 `harness.outbox` 中的 `access.invalidate` 记录，包括已设置 `completed_at` 的记录：它们是重放历史，不是可删除的任务队列。版本缺口会阻断就绪检查和代理准入。[决策记录](../.agents/notes/implemented/architecture/2026-09-22-cross-gateway-access-invalidation.zh.md)说明事务顺序、留存和成本。

运行时事件流在每批发布前复核 Session 可见性。清除浏览器已经持有的内容仍由 Client 单独负责。关闭某位参与者的传输连接不能证明共享项目运行时中该参与者已启动的模型／工具任务已经停止；参与者拥有的任务取消需要独立验证。

事件连接明确指定已就绪的个人 Runtime 时使用 Session 活动准入。Gateway 在连接有效期间保留受监督的代次，校验当前访问修订号后签发初始流身份。转发请求的准入仍核对入口电脑。

指定作用域的文档下载在授权前订阅同一访问监控器，并保持订阅直到响应读取和运行时占用释放结束。撤权会阻止后续字节，不能收回已经交付的字节。较慢的运行时停止不会延后下载取消。清理失败会被报告并阻止撤权确认，不会被当作成功释放。浏览器上传会话在请求与响应清理期间保留订阅，包括原始分片接收；准入先补读权限记录，再校验当前登录，并封闭权限校验期间的竞态。普通文档元数据不会建立传输取消订阅。运行时文档 `openRead`、`save` 和 `writeUploadChunk` 调用会针对完整的捕获参与者集合保持订阅，在监控追平后重新检查运行时代次，并在输入、文件源及响应结束前保留撤权投递。文档后端必须配置已初始化的访问监控器；监控不可用时拒绝准入，并取消活动传输。

## 目录强制的分层

网关只做认证与编排；普通用户目录访问由 Linux 生产的 systemd 挂载命名空间和每个实例内加载的 [dsh-directory-guard](../plugins/dsh-directory-guard/README.zh.md) 插件共同强制。普通用户单元会先遮蔽用户根、项目运行时根、已配置项目根和 Gateway 私有凭据路径，再仅回绑运行时 home、`$DSH_HOME` 与获准项目目录；`ProtectSystem=strict`、`ProtectHome=tmpfs` 和移除 `CAP_SYS_ADMIN` 覆盖整个进程树。home 补丁还会用应用内目录浏览器替代宿主操作系统选择器，由浏览器列出授权根并拒绝根外路径。管理员保留同一插件组合，但得到文件系统根目录授权和 Full access 预设；其 systemd 单元取消普通用户的目录遮蔽与系统/home 只读设置，同时继续使用非 root 运行时账户，并保留 `NoNewPrivileges`、能力限制和 Gateway 目录排除。共享项目单元以 `HGW_PROJECT_RUNTIME_USER` 运行，只绑定项目路径与其私有 `$DSH_HOME`，并把凭据设置暴露为只读。受控用户项目根必须为 `HGW_PROJECT_RUNTIME_USER` 继承组访问（例如由 root 拥有、`harness-project` 作为组且权限为 setgid `2770`，或使用等效默认 ACL），否则新分配的目录无法被项目单元打开。macOS 的 local 启动器没有 systemd 挂载命名空间：终端和不透明命令使用宿主机账户的文件系统权限。因此 macOS 部署仅适用于具有同等主机权限的可信人员，不能承诺用户或项目之间的进程级隔离。Gateway 身份、项目 ACL 和管理员校验仍然生效。

systemd 节点分配个人 Runtime 时，保留该节点的项目和已启用的 Steward 服务账号名称。

Windows 私有状态文件的 ACL 探测和更新按路径值调用 PowerShell。目录、文件和所有者参照路径采用 UTF-16 数据编码。
