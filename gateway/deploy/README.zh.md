# 生产部署手册

[English](README.md) | 中文

在 Linux 主机上以 systemd 内核约束上线网关，并把公网域名切换到它。全文使用的布局：网关代码在 `/srv/harness/gateway`，数据在 `/srv/harness/gateway-data`，用户目录在 `/srv/harness/users` 下，管理员登记的项目数据在 `/srv/harness/projects` 下，用户创建的项目数据在 `/srv/harness/projects/user-projects` 下，共享项目运行时 home 在 `/srv/harness/project-runtimes` 下，目录守卫在 `/srv/harness/plugins/dsh-directory-guard`，强制模型治理在 `/srv/harness/plugins/dsh-model-governance`。

## 前置条件

- 带 systemd 的 Linux、root 权限、Docker Compose、供一次性导入/回滚使用的 `sqlite3`，以及 Node 25（`/usr/local/bin/node`；nvm 布局需调整单元内路径）。创建共享项目单元使用的不可登录 `harness-project` 账户，创建各个 `HGW_PROJECT_PATH_ROOTS` 目录，并授予该账户这些根目录下每个项目目录所需的 Unix 读写权限。每个配置根都会成为管理员宿主机浏览器的一项顶层入口；根本身只能导航，导入项目必须是其严格后代。两个受控根都必须让后续创建的目录继承运行时访问权，例如执行 `install -d -o root -g harness-project -m 2770 /srv/harness/projects/admin /srv/harness/projects/user-projects`（无法使用组继承时改用等效默认 ACL）。Gateway 单元以 `UMask=0077` 创建普通文件。新建受管项目目录时即授予属主和属组访问权限，并继承父目录的属组和默认 ACL。已有项目目录保留部署方配置的权限。
- 钉死版本的 dsh：`npm install -g @deepseek-ai/dsh@0.1.0-rc.8`（升级 = 改版本号 + 滚动重启，绝不检出源码）。注意：开发 clone 里未提交的本地工作（例如 UI 改动）在合入上游前不在 npm 发行版内。
- 公网域名的 DNS/入口控制权（Nginx 或 Cloudflare Tunnel）。
- 运行文件监听器的宿主（HMR profile 或 `watch` 会话）需要覆盖被监听树的文件描述符上限：chokidar 监听器已在 macOS 26（arm64）`1048575` 软上限下验证无 `EMFILE`（errno -24）；启动时报 `EMFILE` 表示需要调大 `ulimit -n`，而非监听器缺陷。
- 仅当 profile 挂载实验性 `@deepseek-ai/dsh-experimental-ptc-runtime-python` 时，需要 `PATH` 上的 CPython 3.10+ 或绝对路径 `pythonBin`；运行时在加载时探测解释器并拒绝非 CPython 或低于 3.10 的二进制，老版本系统 `python3` 不会被静默选中（已验证：宿主 `python3` 3.9.6 被拒，3.12.13 通过运行时套件）。

<a id="coharness-product-releases"></a>
## CoHarness 产品发布

`VERSION` 为发布标签、Gateway 构建标识和通用设置中的「当前版本」提供 CoHarness 产品版本。发版 PR 更新它，并在 `gateway/deploy/releases/<version>.md` 添加发布说明。目标提交在 `master` 上最新一次推送触发的 `ci.yml` 通过全部必需的 Gateway、浏览器和 Windows 任务后，创建并推送带注释的标签 `coharness-v<version>`。[CoHarness Release 工作流](../../.github/workflows/coharness-release.yml) 验证标签，为 macOS arm64、Linux x64 和 Windows x64 构建，在空目录暂存并验证每个包。GitHub Release 草稿包含同一批包和 `release-manifest.json`。核对草稿产物并完成发布验收后，从草稿发布。

在发行父目录外准备可信工具检出目录，将 `HGW_RELEASE_TOOLS` 指向该目录，`HGW_RELEASE_AUTHORITY` 指向另一个独立的主机规范目录。禁止包内脚本和服务账号修改这两处，只有登记账号可以创建完成记录。启用任一 Linux 服务前，将[启动检查脚本](verify-installed.sh)安装到 `/usr/local/libexec/harness-gateway/verify-installed.sh`。Gateway 的 `HGW_RELEASE_ROOT` 应指向真实发行目录。Windows 任务同样需要工具和授权目录设置。未带构建标识的旧部署保留原启动器，直到单独批准过渡方案。

在 `HGW_RELEASE_AUTHORITY/<releaseId>/` 下保留原始三平台 `release-manifest.json`、所选 `<releaseId>.tar.gz` 及独立核准的 `approval.json`。[批准记录格式](../src/release-admission.ts)要求 `version` 为 1，包含完整 `package` 记录、按原始清单字节计算的 `manifestSha256`、已评审标签的 `inputsSha256`、目标 `host`、`rollback` 和 `accounts`。将 `accounts.stage` 和 `accounts.register` 设为不同的主机用户名。固定组织和节点 ID、数据库名，启用内容库时还须固定卷、集群、数据库及数据目录。仅未配置内容库时使用 `content: null`。通过独立可信渠道核准。用主机权限限制暂存账号，只读访问批准材料和工具，禁止读取服务凭据或改写其他版本。Windows 还须独立验证 ACL。

暂存账号在可信工具目录运行 `pnpm exec tsx scripts/coharness-release.ts stage <manifest> <archive> <releases>`。先以 `rollback: null` 暂存并登记备用版本，再准备以独立提交为来源、回退记录绑定该备用版本的候选。将 `rehearsal.json` 和 `rehearsal.log` 保存在候选批准记录旁。[暂存命令](../../scripts/coharness-release.ts)检查双包及输入摘要、发行身份、组织和节点、备用 Gateway 与 Runtime 摘要、日志摘要、时间及治理、内容、历史 Session、文档任务的演练结果。只有未配置内容库的主机可以报告 `unconfigured`。核准前在隔离数据上完成演练。CI 单平台试装不生成安装收据。

同一工具的 `verify <release-directory>` 将安装结果与保留的归档逐项核对，`pair <release-directory>` 复验完整候选和备用版本。正式暂存只写本地 `coharness-installation.json`。停止暂存账号及其子进程的写入，收回目录写权限，保持最终路径和文件身份。由登记账号从可信工具目录执行 `register <release-directory>`，复核包、目录和回退材料后独占创建外部 `installed.json`。向服务和校验账号授予所需的只读访问。记录缺失或不一致即拒绝启动。受管目录保留到另行退役。切换前确认停写并排除并行部署。受管激活和回退要求目标节点为 active、在途写入为零、Runtime 全部停止，并在控制行最近更新后确认当前维护轮次。心跳须在两个版本的有效期内，时间不能晚于数据库当前时间。对应发行记录必须带有当前写入代次和维护轮次。普通心跳或缺少上述信息的历史记录不能作为切换依据。离线同伴未确认本轮停写时，其心跳须在两个版本下均已过期。恢复后须重新上报。切换期间还须独立核实获准进程身份并持续禁止并行启动。在候选批准记录旁提供 `switch.json`，包含原始字节的 `approvalSha256`、实时 `maintenanceEpoch` 字符串和有期限的 ISO 时间 `expiresAt`。持续保持排他，直至健康确认或恢复结束。单次事务的迁移锁会在进程切换前释放。

管理后台的**部署与迁移**显示各个 Gateway 实际报告的版本。详情包含完整提交、构建记录、已安装包和已演练的回退包。旧 Gateway 发来心跳或节点离线时，保留上一次报告及其观察时间。

<a id="install"></a>
## 安装

在精确的发布 checkout 中执行 `pnpm install --frozen-lockfile && DSH_BUILD_CLIENT_PROFILE=coharness pnpm run build:production`。发布构建会在打包 Harness 和 Web 前重新生成所引用的 TypeScript 项目产物。它构建树外插件和 Admin SPA，对 Gateway 做类型检查，并按发布清单验证 CLI、Web、Gateway、Admin、插件和迁移文件。

执行数据库备份或恢复的节点还需要匹配 PostgreSQL 安装的[私密连接适配器](postgres/README.zh.md#private-maintenance-connections)。启用维护命令前在实际执行主机上构建。Linux 生产构建需要 C 编译器和静态 libc 开发文件，以生成项目监督程序。

用 `install -D -o root -g root -m 0755 gateway/libexec/hgw-runtime-supervisor /usr/local/libexec/hgw-runtime-supervisor` 安装 Linux 发布包中的监督程序。可执行文件及其父目录只由 root 修改。配置的路径必须在每个项目单元的挂载策略下可见。切换已有节点前先排空仍使用共享账号的全部项目和 Steward 单元，再更换已安装的监督程序。新的监督程序还隔离 IPC 并挂载私有 `/dev/shm`。核对运行时停止回执后再允许新分配。`pnpm --dir gateway run test:linux-project-supervision` 仅在可丢弃的 Linux systemd 主机上以 root 执行，并使用已构建的 Gateway 和监督程序。

Windows 节点先把发布包放入最终目录，再从该目录运行 `pnpm exec tsx scripts/gateway-runtime-packages.ts`，为发布包内已构建的工作区包创建目录联接。在 Windows 上按锁文件安装依赖，由 pnpm 为目标平台创建原生依赖链接。记录该平台的 Runtime 指纹后，在切换前从同一目录运行 `pnpm run build:production --verify-only`。

Gateway 目录不是 pnpm 工作区成员，其外部运行时依赖（`ws`、`argon2`、`better-sqlite3`、`pg`、`koffi`）由目录内的 `npm install` 提供。npm 会把 `node_modules/@deepseek-ai/*` 目录联接当作外来条目清除，因此须先运行 `npm install` 再执行 `gateway-runtime-packages.ts`，或在安装后重跑该链接脚本；不能假设联接在安装后仍然存在。重启计划任务前，把 Gateway 环境文件中的 `HGW_RELEASE_ROOT` 更新为新发布包；启动会拒绝位于配置的发布根之外的 Gateway 目录。

1. 复制构建完成的 `gateway/` 目录，以及 `scripts/gateway-runtime-packages.ts` 中 `GATEWAY_RUNTIME_PACKAGES` 列出的每个相邻包，并保留各自相对于仓库根目录的位置；`build:production` 会在 `gateway/lib/` 生成 Gateway 入口及其本地模块，并创建编译 ESM 图所需的相对链接 `gateway/node_modules/@deepseek-ai/*`——对应 `GATEWAY_RUNTIME_PACKAGES` 中的每个 workspace 包；缺任一条链接的编译 release 会被 `validate_release` 拒绝。使用生产 Node 在 Gateway 目录执行 `npm install && npm rebuild better-sqlite3 argon2`，然后由纯 Node 启动 `lib/index.js`。编译后的 Gateway 保留 `@deepseek-ai/dsh-llm/discovery` 包导入，因此相邻包的构建 `lib/` 与生成的链接都必须包含在 release 中；新激活不使用源码 `tsx` loader，release controller 仍允许把只有源码的旧 release 作为回滚目标。`public/admin` 已被 gitignore，因此只能在 `build:production` 生成该目录后再从 checkout 复制。同样要把 `native/system/` 复制到 `/srv/harness/native/system`：flock 绑定与 Landlock launcher 的 `bin/` 产物都被 gitignore，源码归档本身无法提供它们，宿主平台载荷缺失的编译 release 会被 `validate_release` 拒绝。
2. 把构建完成的 `plugins/dsh-directory-guard/` 目录复制到 `/srv/harness/plugins/dsh-directory-guard`，把 `plugins/dsh-model-governance/` 复制到 `/srv/harness/plugins/dsh-model-governance`。钉死的 npm dsh 以纯 Node 运行插件 `lib/`，不使用 tsx。即使 `HGW_GUARD_PATCH=off`，模型治理仍是强制项。
3. 把公司默认凭据写入 `/srv/harness/gateway-data/company.env`（`DEEPSEEK_API_KEY=...`，权限 600）。每次运行时启动都会把它复制到 `$DSH_HOME/.env`；用户在 Settings 里设置的个人 key 存放于 `.credentials.yaml`，优先级更高，共享项目运行时则把凭据设置暴露为只读并使用公司来源。
4. 启动 [`deploy/postgres/`](postgres/README.zh.md)，应用 migration，并创建权限为 `0600` 的数据库 URL 文件。在启动 Gateway 前，导入冻结的 SQLite 控制面，或创建配置的企业与计算节点。
5. 创建仅所有者可访问的 `/srv/harness/gateway-data/principal-keys` 和 `/srv/harness/gateway-data/runtime-credentials`，以及 `/srv/harness/project-runtimes` 和项目根目录。为两个受控根配置组继承，例如执行 `install -d -o root -g harness-project -m 2770 /srv/harness/projects/admin /srv/harness/projects/user-projects`；通过显式路径导入的目录仍需显式授予 `harness-project` 读写权限。把 `deploy/harness-gateway.service` 复制到 `/etc/systemd/system/`；调整数据库 URL 文件、`HGW_ORGANIZATION_SLUG`、`HGW_COMPUTE_NODE_NAME`、`HGW_PUBLIC_ORIGINS`、`HGW_PROJECT_PATH_ROOTS`、`HGW_PROJECTS_ROOT`、`HGW_USER_PROJECTS_ROOT`、项目运行时账户/根目录、principal/凭据目录、插件路径和其他宿主机路径，然后执行 `systemctl daemon-reload && systemctl enable --now harness-gateway`。
6. 数据库中没有用户时，首次启动会创建权限为 `0600` 的 `/srv/harness/gateway-data/bootstrap-admin-password`，日志只记录文件路径。以 root 读取后登录一次、修改密码，再用 `shred -u` 或等效的仅所有者删除方式清理文件。曾把密码写入 journal 的既有部署必须人工轮换管理员凭据并检查留存日志。

Admin 归档频道由 PostgreSQL migration 015 启用。可通过 `HGW_ARCHIVE_RETENTION_DAYS`（默认 `30`）设置回收站保留窗口。运行时归档快照通过私有 Gateway API 对账；运行时 home 与 Gateway 归档索引必须纳入同一套备份方案。个人正文仍保存在运行时自己的存储中，由管理员阅读器按需读取。

托管桌面按节点选择启用。在宿主机上安装 Cua Driver 应用并授予其操作系统桌面权限，配置已发布的 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp` 包目录（将构建产物复制到发布根下的 `packages/experimental/computer-use-cua-driver-mcp`，或用 `HGW_DESKTOP_DRIVER_PACKAGE` 指向绝对包目录），并把 `HGW_DESKTOP_ID` 设为本节点的桌面标识。之后每个启动的运行时都会挂载 computer-use 服务与该提供者，并发布托管桌面策略；部署需要固定路径或 `--direct` 时，可用 `HGW_DESKTOP_DRIVER_COMMAND` 和 `HGW_DESKTOP_DRIVER_ARGS` 替换 `cua-driver` 查找与 `mcp` 参数。管理员随后在桌面协调页授权用户与项目，每位参与者在作曲器中对活动根会话和桌面完成申请后，驱动调用才会执行；申请只记录同意，第一次驱动操作获取租约，竞争的对话按到达顺序排队，`HGW_DESKTOP_IDLE_TTL_MS`（默认三十分钟）过期未使用的申请并释放闲置桌面。`HGW_DESKTOP_PREVIEW` 向发起任务的账号展示其 Agent 观察到的窗口画面。`HGW_DESKTOP_ID` 未设置时，运行时不挂载驱动，也不会读取驱动包。

面向用户的 VNC 访问通过 `HGW_REMOTE_DESKTOP=on|off` 单独配置，默认为 `on`。不提供已配置 VNC 端点的节点设为 `off`：新启动的受管 Runtime 禁用 VNC 提供方与流，不引用 Gateway 的私有桌面文件。控制器保留通过鉴权的空目标列表和结构化不可用响应，桌面环境元数据继续启用。即使宿主机没有 GUI，明确配置外部 VNC 服务器时仍应保持 `on`。此设置可在节点部署配置中管理；保存不会直接应用，应用要求已完成停写的维护状态。不要通过放宽文件权限或停止活动任务绕过缺失的桌面配置。

使用 Systemd 启动器时，本机 Gateway 持有 `endpoints.json`、`grants.jsonl` 和 `audit.jsonl`。Gateway 在提供 VNC 存储前将目录绑定到配置中的组织，并将既有审计文件收紧为仅所有者可访问。该组织的管理员可查看保留的全部历史，成员可查看带有自身账号 ID 的记录。各 Runtime 经已鉴权的 Gateway 连接读取或变更桌面状态。新的必需录制保存到所属 Runtime 的 `$DSH_HOME/remote-desktop/recordings`，历史录制仍留在部署目录。管理端审计列表只展示具备事件类型和数值时间戳的有效记录，并保留历史记录中的附加字段。

## 每用户开号

启动在写入 systemd 凭据或分配进程之前核验已配置的 Unix 账号。账号缺失属于部署准备问题；默认个人账号模板在对应电脑执行 `deploy/provision-user.sh <username> <HGW_USERS_ROOT>`。分配 Runtime 或授予电脑使用权不会创建操作系统账号。

在 `/admin` 创建用户，然后以 root 执行一次 `deploy/provision-user.sh <username>`：它创建 `harness-<username>` 系统账号并 chown `/srv/harness/users/<username>/{home,dsh}`。个人单元在每次启动时按该用户当前授权自动渲染。管理员发起的项目可以在 `HGW_PROJECTS_ROOT` 下得到 `0770` 受管目录，也可以导入从 `HGW_PROJECT_PATH_ROOTS` 下选择的既有目录；导入目录需要显式授予 `harness-project` 读写权限。用户发起的项目仍只提交名称，并在 `HGW_USER_PROJECTS_ROOT` 下创建空目录；前面的 setgid/默认 ACL 配置会让项目单元继承访问权，创建者成为 `rw` 所有者。两种来源都分配一个共享运行时，支持 `ro`/`rw` 邀请，并使用同一套对话与文件夹 scope。项目目录不能与用户数据、运行时或凭据数据、Gateway/发布/插件代码、用户受管项目存储或另一项目重叠。成员身份和个人目录权限写入会在需要时重启正在运行的个人运行时；项目 ACL 按请求检查，不要求重启共享运行时。管理员在个人和项目 scope 都保留 `danger-full-access` 预设，但项目运行时仍受内核项目路径约束。

## 数据库切换与回滚

最终导入前先停止现有 Gateway，防止任何 SQLite 写入与权威切换竞态。创建 SQLite 在线备份，把这份独立文件导入配置的 PostgreSQL 企业/节点，再运行 `pg:backup` 与 `pg:restore-check`。四项操作全部成功后才能启动 PostgreSQL Gateway。认证会话与 intake token 明确不在导入范围内，因此重新登录并重新投影实例策略是预期行为。

冻结的 SQLite 备份必须与切换前的精确 Gateway 产物一起保留。回滚会停止 PostgreSQL Gateway，恢复这两份产物，并且只启动 SQLite 版本。不得复制正在使用 WAL 的数据库、不得让两个版本同时运行，也不得尝试把 PostgreSQL 写入合并回 SQLite。PostgreSQL 保留用于诊断和后续干净切换。

## Android 薄壳与推送通道

Android 应用 id 是 `com.coharness`。在 JPush，以及需要使用时的 Firebase 和华为控制台，都必须注册这个 id。薄壳可以只使用 JPush，也可以与 FCM 和可选的厂商通道组合使用。所有凭据都必须放在 Git 之外。

使用 JPush 时，在构建时通过 Gradle 属性或环境变量设置 `JPUSH_APPKEY`。薄壳只在 Android 通知权限获准后初始化 JPush，并在后续启动中记住该授权。module 默认使用 JPush `6.2.0`；可用 `JPUSH_ENABLE_HUAWEI`、`JPUSH_ENABLE_FCM`、`JPUSH_ENABLE_XIAOMI`、`JPUSH_ENABLE_OPPO`、`JPUSH_ENABLE_VIVO`、`JPUSH_ENABLE_MEIZU` 或 `JPUSH_ENABLE_HONOR` 启用厂商插件。华为需要 `apps/android-shell/android/app/agconnect-services.json`；FCM 需要 `apps/android-shell/android/app/google-services.json`。这些文件只是部署构建输入，不得提交仓库。

Gateway 发送端需要把 JPush Master Secret 和 Firebase service-account JSON 以 `0600` 权限保存到主机。启用 JPush 时同时设置 `HGW_JPUSH_APP_KEY` 与 `HGW_JPUSH_MASTER_SECRET`；启用 FCM 时还要设置 `HGW_FCM_PROJECT_ID` 与 `HGW_FCM_SERVICE_ACCOUNT_FILE`。Gateway 正常启动会应用 PostgreSQL migration 010，使 FCM 与 JPush Token 在各自 provider 内保持唯一。

使用 Java/Android SDK 工具链并指向已部署 Web UI 构建薄壳。例如使用 `DSH_ANDROID_WEB_URL=https://harness.example.com/ pnpm --dir apps/android-shell run build`、`DSH_ANDROID_WEB_URL=https://harness.example.com/ pnpm --dir apps/android-shell run cap:sync`，然后执行 `cd apps/android-shell/android && ./gradlew assembleRelease`。发布普通 Web UI 资源不需要再次构建 APK；只有原生工程、权限、包名、图标或通知处理逻辑变化时才重建。AI turn 完成后，Gateway 会向会话创建者的设备发送包含会话 id 和事件序号的通知，点击后打开现有 Web UI 会话。

## TLS 入口与切流

把公网域名指向网关，并关闭实例直连端口。`/admin` 部署页可以直接管理 Cloudflare Tunnel——无需账号的临时链接，或自有 Cloudflare zone 上的固定域名——替代下面的手工 Nginx 路径；隧道模式也不要求你持有域名。Nginx server 块要点：

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  '' '';
}

upstream harness_gateway {
  server 127.0.0.1:8899;
  keepalive 64;
}

server {
  listen 443 ssl;
  http2 on;
  server_name harness.example.com;
  gzip on;
  gzip_types application/json application/javascript text/javascript text/css image/svg+xml text/plain;
  location / {
    proxy_pass http://harness_gateway;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_set_header Host $host;
    proxy_set_header Origin $http_origin;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 300s;
  }
}
```

跨高延迟 PostgreSQL 隧道的多电脑部署可设置 `HGW_DATABASE_MIN_CONNECTIONS`（例如远端电脑设为 `2`）维持暖连接池，在 `LISTEN` 连通时通过 `HGW_ACCESS_INVALIDATION_HEALTHY_POLL_MS`（默认 `15000`）降低空闲权限失效轮询频率。通过 `HGW_NODE_SERVICE_IDENTITY_CACHE_MS`（默认 `5000`）短暂缓存远端桥接身份。可用 `HGW_NODE_SERVICE_PREPARED_READ_DELEGATION=on`（默认 `off`）委托个人读准入，使用 `HGW_RUNTIME_ASSET_CACHE_MAX_BYTES`（默认 `33554432`）限制主入口的远端插件缓存，通过 `HGW_RUNTIME_PREPARE_WAIT_MS`（默认 `1500`）为冷启动提供短暂等待。复用连接时核验当前节点租约。主入口在返回委托读响应前再次核验权限和 Runtime 代次。

登录失败只会让该用户名在产生失败的客户端来源上被锁定；同一来源跨用户名累计 20 次失败会锁定该来源；IPv6 来源按 /64 归组。Gateway 从 `X-Forwarded-For` 中最右侧且不在 `HGW_TRUSTED_PROXIES`（默认 `127.0.0.1,::1`）内的一跳读取客户端地址，因此入口必须像上面那样追加该请求头；Cloudflare Tunnel 已自带该请求头。缺少该请求头时，所有请求共用回环来源，只有按用户名的锁定生效。

切流清单：设置 `HGW_PUBLIC_ORIGINS=https://harness.example.com`（Secure Cookie 随之开启），把入口上游改为 `127.0.0.1:8899`，然后**停掉此前直接暴露的单个 dsh 实例**（或改绑回环）——切流后除 TLS 入口外任何来源都不得触达主机端口。

## 验收

- 网关行为：`HGW_ACCEPT_DATABASE_URL=postgresql://.../harness_accept bash scripts/accept-phase1.sh`（需要库名以 `_test`、`_accept` 或 `_acceptance` 结尾的临时 PostgreSQL 数据库；无需 API key）。
- 内核约束：以测试用户登录一次让单元启动，然后 `sudo bash scripts/accept-phase2.sh <user> <other-user> [ro-path] [rw-path]`——从挂载命名空间内部验证同伴不可见、自身主目录可写、`ProtectSystem`、ro/rw 授权语义。把会话切到 `danger-full-access` 后重跑：内核边界必须保持不变。
- 协作：让两个测试用户加入同一项目，验证共享历史与参与者归属；再把一位成员改为 `ro`，确认 composer 和直接 Host 写入/审批路径都拒绝；确认第二位成员看不到私密对话。
- 项目生命周期：从账户创建一个用户发起项目，接受邀请，并确认管理端项目列表能区分管理员发起和用户发起。分别以管理员进入个人和项目 scope，确认返回 `fullAccess`；确认普通成员不能通过 `/permission` 或新会话默认设置选择该预设。
- 重启韧性：`reboot` 后确认 `harness-gateway` 活跃，个人/项目登录都能重新到达可用运行时。

## macOS 变体（launchd，隧道入口）

隧道后的 macOS 主机以 `HGW_LAUNCHER=local` 运行 Gateway，并用 launchd 取代 systemd。launchd 任务执行 release 树外的 [`macos/release-control.sh`](macos/release-control.sh) 稳定副本，工作目录则是稳定的 releases 根目录。plist 与宿主环境不得分别引用 `current`；控制器在每次 Gateway 启动时只解析一次 `current`，并把得到的规范目录作为 `HGW_RELEASE_ROOT` 导出。[macOS release 生命周期原子化](../../.agents/notes/implemented/process/2026-08-18-atomic-macos-gateway-releases.zh.md)记录了操作顺序与回滚决策。

先把控制器安装到 release 清理不会删除的位置，再创建仅所有者控制的环境文件：

```sh
install -d -m 700 "$HOME/.local/libexec/harness-gateway" "$HOME/.config/harness-gateway"
install -m 700 gateway/deploy/macos/release-control.sh "$HOME/.local/libexec/harness-gateway/release-control.sh"
touch "$HOME/.config/harness-gateway/launch.env"
chmod 600 "$HOME/.config/harness-gateway/launch.env"
```

`~/.config/harness-gateway/launch.env` 保存稳定的宿主配置。按部署需要把项目、凭据、推送和额度变量放在这里，但不要设置 `HGW_RELEASE_ROOT`、`HGW_DSH_COMMAND`、`HGW_DSH_REPO_ROOT`、`HGW_MODEL_GOVERNANCE_PACKAGE` 或 `HGW_GATEWAY_DIR`；控制器与 Gateway 会从同一个 release 派生这些值：

```sh
HGW_NODE=/Users/ACCOUNT/.nvm/versions/node/v25.8.1/bin/node
HGW_RELEASES_ROOT=/Users/ACCOUNT/harness-gateway-releases
HGW_DATABASE_URL_FILE=/Users/ACCOUNT/.config/harness-gateway/database-url
HGW_DEFAULT_ENV_FILE=/Users/ACCOUNT/harness-gateway-data/company.env
HGW_COMPUTE_NODE_NAME=mac-mini
HGW_ORGANIZATION_SLUG=internal
HGW_PORT=8899
HGW_INTAKE_PORT=8900
HGW_PUBLIC_ORIGINS=https://harness.example.com
HGW_USAGE_TIME_ZONE=Asia/Shanghai
HGW_USERS_ROOT=/Users/ACCOUNT/harness-users
HGW_PROJECT_RUNTIMES_ROOT=/Users/ACCOUNT/harness-project-runtimes
HGW_PRINCIPAL_KEY_DIR=/Users/ACCOUNT/harness-gateway-data/principal-keys
HGW_RUNTIME_CREDENTIAL_DIR=/Users/ACCOUNT/harness-gateway-data/runtime-credentials
```

LaunchAgent 只使用稳定路径。替换 `ACCOUNT`，通过 `launchctl bootstrap` 加载 plist，并让隧道 upstream 继续指向 `http://127.0.0.1:8899`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.maycran.harness-gateway</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/ACCOUNT/.local/libexec/harness-gateway/release-control.sh</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/ACCOUNT/harness-gateway-releases</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/ACCOUNT</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>/Users/ACCOUNT/Library/Logs/harness-gateway.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/ACCOUNT/Library/Logs/harness-gateway.err.log</string>
</dict>
</plist>
```

进入一次维护模式。受管 Gateway 停机前须等待上次控制更新后的新发行上报，核对其与节点心跳一致，确认写入代次和维护轮次。先核对当前版和候选版的心跳时限，再核对候选版和获批备用版的心跳时限。备用版可能与当前版不同。仅有安装登记或管理页可见的版本号无法授权切换。若运行版本无法上报两个代次，保持维护状态，另行审批过渡方案并确保只有获准进程可启动。禁止用当前控制数据回填历史上报。

保持同一维护窗口。若重复请求过维护，须重新核对新的上报后再停止受管 Gateway。确认所有个人与项目 Runtime、长任务、定时任务和后台写入已经停止，再暂停 launchd 自动启动并停止 Gateway；浏览器空闲不能证明已经停止。保留已注册任务，用 `launchctl disable gui/$(id -u)/com.maycran.harness-gateway` 暂停自动启动，并且只在完成上述确认后停止进程。控制器不会停止 Gateway 或 Runtime。完整构建 release 后，通过控制器激活：

```sh
CONTROL="$HOME/.local/libexec/harness-gateway/release-control.sh"
RELEASE_NAME=coharness-REVISION
"$CONTROL" preflight
"$CONTROL" activate "$HOME/harness-gateway-releases/$RELEASE_NAME"
"$CONTROL" status
```

`launchctl disable` 只对将来的 bootstrap 生效，不会改变当前已加载的任务：`launchctl stop` 之后，仍然加载的 KeepAlive 任务会在节流窗口内重生，激活检查会拒绝正在运行的 Gateway。此时把 plist 复制一份并改为 `KeepAlive` 与 `RunAtLoad` 均为 false，`bootout` 原任务后用修改过的副本 bootstrap，任务保持注册但不运行。完成激活后恢复原始 plist，再执行一次 `bootout`/`bootstrap`，让候选版本在正常 KeepAlive 监督下运行。

维护期间，数据库写入纪元一致时，Gateway 接收持有额度的 Runtime 代次发来的已认证资源完成回执。Runtime 可在退出前结算预留额度。

升级会保留已删除账户中没有归属的数据，不将其分配给任何 Runtime。无法确认所属计算机的归档清理保持暂停。活跃账户或项目缺少归属时仍会阻止升级。治理迁移 158 将个人文档摘要的时区固定为 UTC。若既有批准使用其他时区，请在原时区执行迁移，以便逐份核对保留的来源。校验失败时升级会停止，原批准保持不变。

受管激活、启动和回退要求治理台账完整匹配已核准的 [1–177](postgres/README.zh.md)。受管 macOS 控制器还会校验当前选中的发行目录。若已登记的当前版本只支持 176 或更早台账，请保持原部署和数据库不变。此控制器不支持从该版本原地切出。只有当前版本、候选和备用版本均通过安装与兼容检查，且具备经独立审批和演练的维护流程时，才可继续。仅支持到 176 的发行包无法用作该备用版本。旧部署只能在其独立升级流程中按兼容前缀继续向前迁移。配置的[节点内容卷](node-content/README.zh.md)须事先与其单独的 1–20 迁移序列完全一致。

激活会拒绝仍在运行的 Gateway、留存的 release Runtime 进程或无法读取的进程清单。控制器持有激活锁，对照候选携带的迁移文件核对治理库的实时版本和校验和，再切换 `current`。通过检查后启用并启动已注册的 Gateway，再核对精确 release、PID 和 cwd。

治理库停在任一版本的 160 时，激活前须在[维护窗口内显式升级](postgres/README.zh.md)。安装受管备用版本前需核对完整的已批准台账。

使用[仅含推送迁移的治理库](../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/push-migration-lineage/guide.zh.md)的部署须在激活前完成协调迁移。

受管激活只能使用批准的备用版本。显式 `--rollback-target <directory>` 须与它一致。只有旧版过渡流程可默认检查上一版本。候选失败并确认其 Gateway 和 Runtime 均已退出后，控制器暂停自动启动，核对备用版本实际使用的是同一组数据库，并逐个比较实时迁移名称、校验和与备用版本携带的文件。通过后才启动备用版本。旧版本不兼容或证据不可用时，仍选择候选并暂停自动启动。在维护期间准备与现有数据库兼容的版本。若候选只发送过启动心跳，或上一次合格的上报已过期，继续暂停自动启动。通过单独批准的恢复流程确保只有获准进程能启动，由已确认身份的写者重新上报。仅在证据和切换许可均有效时重试受管 `activate`。检查只读取迁移记录，已提交的迁移继续保留。候选仍持有工作或状态无法确认时，控制器保留其选择，不发送信号。

受管版本使用可信工具目录中的已编译数据库检查程序。下列检查器选择方式仅用于旧版本。安装更新后的稳定控制器。候选、上一个已选版本或显式备用版本须有一份提供 `gateway/lib/release-schema-check.js`。只要已安装代码和迁移文件能够证明兼容性，这份程序也可检查旧编译版本和作为隐式备用的源码版本。

复制 Windows 发布目录后，重新创建指向待发布目录的安装包目录链接。以待发布的 CLI 包清单为安装基准，通过 `createRuntimeResolution` 解析受管 Web profile。启用前根据待发布根目录核对安装包的真实路径。Gateway 报告就绪时，继承自旧发布目录的链接仍可能加载旧版 Host 或浏览器包。

Windows 的 `-TaskName` 与 `-AlsoWatch` 指定计划程序根目录中的任务，名称支持空格。多个同伴任务以逗号或分号分隔，名称不得包含百分号、控制字符或 Windows 文件名保留字符。Windows 手动 `node-agent-task.ps1 -Restart` 和 `-Uninstall` 要求任务仅包含该脚本持有的一个动作。先暂停同安装目录内其他已启用任务，并确认 Gateway/Runtime 进程全部停止；无法读取进程清单时拒绝操作。正常 watchdog 故障恢复保持原样。不要使用调用 `taskkill /T /F`、停止 Runtime supervisor 或清扫 Gateway 进程树的旧部署脚本。工作无法安全停止时，使用独立数据库、身份、目录和端口验证候选，不替换生产。

激活、自动回退与清理共用发布锁。激活期间会拒绝清理请求。当前版本、进程引用和打开的文件均会阻止清理。

```sh
OLD_RELEASE_NAME=coharness-OLD-REVISION
"$CONTROL" prune "$HOME/harness-gateway-releases/$OLD_RELEASE_NAME"
```

请为 `HGW_PROJECT_RUNTIMES_ROOT`、`HGW_PRINCIPAL_KEY_DIR` 和 `HGW_RUNTIME_CREDENTIAL_DIR` 设置由 launchd 账户拥有的明确可写路径。管理员宿主机浏览器从 `/` 开始，已挂载外接磁盘显示在 `/Volumes` 下；请为进程授予所选目录需要的 macOS“隐私与安全性”文件访问权限，必要时包括“完全磁盘访问权限”。macOS 不存在内核目录约束，因此个人与共享项目进程依赖 directory-guard 插件和普通账户权限；该部署应视为受信团队形态。切流时停用旧的直连 LaunchAgent，防止 RunAtLoad 再次拉起它。

Gateway 启动在 PostgreSQL 暂时不可用时采用有界指数退避等待（`HGW_DATABASE_STARTUP_RETRY_INITIAL_MS` 与 `HGW_DATABASE_STARTUP_RETRY_MAX_MS`）。凭据错误、migration 校验和企业/节点未激活不会重试。PostgreSQL 容器保持 `unless-stopped` 策略；Docker Desktop 或主机恢复后执行 `docker compose up -d --wait`，Gateway 在数据库及所选企业/节点可用前必须保持未就绪。

默认数据库客户端会将本地主动关闭前的对端 EOF 报告为 `08006`，包括 TLS 协商后的连接，使连接或启动查询中断能够进入现有重试策略。PostgreSQL 拒绝码和 TLS 验证失败保持原样；主动关闭连接不会报告连接故障。普通数据查询继续向调用方报告失败，不会自动重复执行；会话读取沿用临时依赖故障分类。显式提供的自定义 `Client` 实现负责其传输错误。

## 升级与备份

[当前节点配置](node-configuration/README.zh.md) 说明管理员设置、独立配置工作进程及本机恢复。保存与应用是分开的操作。

升级 dsh：先在 Linux staging `npm install -g @deepseek-ai/dsh@<next>`，跑两个验收脚本和协作冒烟测试，然后逐个滚动生产运行时（通过实例管理停止并启动，或让已闲置停止的运行时在下次访问时使用新二进制；[Runtime 准入](../README.zh.md#performance-and-runtime-admission)定义单元命名和停止标记）。Linux Gateway 升级会替换 `/srv/harness/gateway`、应用 PostgreSQL migration，再重启 `harness-gateway`；涉及协议或包变化时还要滚动重启运行时。macOS release 部署使用上面的控制器，使 Gateway 与本地运行时始终来自同一个不可变目录。数据库：把 `deploy/postgres/backup-postgres.sh` 挂进 cron，保留经过恢复校验的 dump，并把成功备份复制到第二台机器或 NAS。
