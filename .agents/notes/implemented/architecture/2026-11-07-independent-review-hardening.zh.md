# Agent Note: 独立审查驱动的节点、部署与管理面硬化

状态：已实现

[English](2026-11-07-independent-review-hardening.md) | 中文

## 问题

对当前分支的多角度独立审查（Windows 节点/部署、管理端与远程桌面 UI、节点租约并发面、postgres 服务层、对等备份、客户端 runtime 池）在交付路径上确认了多个真实缺陷：Win32 错误码在错误的线程上读取、对端转发断言接受非有限时间戳与可重放的 nonce、`schtasks /end` 可能让持有控制租约的节点 agent 成为孤儿、管理端界面渲染裸机器错误码、租约 SQL 函数的成功载荷被盲目信任、`recoverSteward` 在文档要求的 advisory-lock 临界区之外分配端口、steward dry-run `EXPLAIN` 可被引导成 `EXPLAIN ANALYZE` 真实执行从而绕过审批门与读通道 deny-list、`node_channel_lease` 缺少 `node_heartbeat` 具备的部署拓扑门。后续轮次还发现：project/auth/recovery 路径上 advisory 锁与行锁的获取顺序成环；`retiring` 恢复相位不可取消、冻结 runtime 并占住项目唯一 takeover 槽位；游离 node-content 创建的清理只删 `spaces`，十四张无级联子表注定撞上 23503；客户端会话池可能在握手途中被回收、同 key 重定向静默吞掉已验证的节点迁移；管理端与远程桌面界面在切换目标后残留旧的选择集、授权数据与凭据状态。

## 决定

**Win32 errno 诚实性。** [directory-move-win32.ts](../../../../packages/attachment/userdoc-local/src/directory-move-win32.ts) 改为同步调用 `CreateFileW`/`GetFileInformationByHandle`/`MoveFileExW`：`call.async` 在 koffi 工作线程上执行，而回调运行在 JS 线程，`GetLastError` 读到的是陈旧的线程局部状态，所有失败都坍缩为 `EIO`，破坏 `store.ts`/`mutation.ts` 的 `EEXIST`/`ENOENT` 恢复分支。[windows-inspector.ts](../../../../packages/subprocess/subprocess-local/src/windows-inspector.ts) 为每个 `koffi.alloc` 在 `finally` 中配对 `koffi.free`，对齐 `win32-process` 的 `freeNative` 所有权惯例。

**转发断言。** [forwarded-principal.ts](../../../../gateway/src/forwarded-principal.ts) 要求 `issuedAt`/`expiresAt` 通过 `Number.isSafeInteger` 校验（此前 `Infinity` 过期时间能通过 `typeof` 检查而永不过期），`index.ts` 持有调用方所有的 nonce 台账（按 nonce 键控、带 TTL 修剪的 `Map`，无模块级状态），被捕获的断言无法在 TTL 内重放。`server.ts` 注释现在明确 `x-dsh-target-node` 只是客户端可伪造的路由标记，而非到达证据。第二轮审查发现已验证断言是 **bearer 凭证**:`currentUser` 在完全没有会话 cookie 时也会接受它，因此在 TTL 内被捕获的断言可在每个网关本地端点（含 `/account/password`）以 `claims.user` 全权操作。`issueForward` 现在签发 `request` 绑定——方法、pathname 与 `sha256(sessionToken)`——`forwardRequestMatches` 仅在三者全部与到达请求一致时接受；`x-dsh-target-node` 仍是路由标记而非证据。绑定前签发的断言缺少 `request`，以 fail-closed 落入普通会话校验，滚动部署保持兼容。`NodePrincipalDirectory.issuerKey` 的记忆化上界改为同查询读出的租约截止时间，喷射压力下逐出最旧条目而非清空整表；nonce 台账的保留过期钳制到 `principalAssertionTtlMs` 并设 4096 上限；非 `/api` 路径上被接受的转发写入一条携带 `issuerNode`+`nonce` 的 `auth.forwarded` 审计行——`/api` 变更天然可归因到所绑定的会话，而网关本地变更否则在取证上与用户本人操作无法区分。对等私钥仍按节点持久化——怀疑密钥泄露的修复路径是吊销凭证并删除 `principalKeyDir`，使新密钥对重新发布。

**租约载荷边界。** [node-access-service.ts](../../../../gateway/src/postgres/node-access-service.ts) 的 `acceptedLease` 通过 `leasePayloadSchema` 可判别联合校验 `node_heartbeat`/`node_channel_lease` 的 JSON 输出，取代 `as` 断言；畸形的 `ok` 载荷抛出普通 `Error`，而不是伪造 `node-access/<垃圾>` 错误码或因 `new Date(undefined)` 抛 `RangeError`。迁移 `126_channel_lease_topology.sql` 为 `node_channel_lease` 增加 `computer uuid` 参数并施加 `deployment_topology` 门（mode-disabled 组织不再能凭未到期租约授权通道），并将 `projects_steward_per_node` 收窄为 `status='active'` 行，归档 steward 不再毒化对应节点的重播种。该门不能照搬 `node_heartbeat` 的"仅主节点"形态：`node_channel_lease` 同时服务每个二级网关 service 桥的节点本地 `/internal/nodes/service` 身份核验，因此 `127_channel_lease_local_gateway.sql` 在调用方为拓扑主节点**或** agent 所属本机时放行——外来计算机仍为 `mode-disabled`。`issue()` 把 `node_agents` 主键竞争失败的 23505 映射为 `node-access/name-conflict` 而非裸违规。

**Windows 任务宿主。** [任务宿主](../../../../gateway/deploy/windows/node-agent-task.ps1) 在计划程序根目录中按精确任务对象停止和重启。计划程序停止 PowerShell 宿主后，Agent 的子进程仍可能存活。手动控制会识别所属脚本和 Gateway 目录，核对 Runtime 归属，然后只清理该安装的进程。确认停止后若 watchdog 已重新拉起任务，即满足重启要求。watchdog 支持用逗号或分号分隔的同伴任务字面名称，并保留主动停止或禁用的状态。安装器逐一引用动作参数，保留目录路径末尾的反斜杠。任务名称规则见 [Gateway 部署说明](../../../../gateway/deploy/README.zh.md)。安装器解析并创建状态、连接和日志的上级目录。Agent 读取 UTF-8 或按 BOM 识别的 UTF-16 部署设置，移除一对外围引号，最后应用自身设置。Agent 日志达到 10 MB、watchdog 日志达到 1 MB 时轮转。服务以非交互方式启动，发布校验要求随包附带任务脚本。

**Linux 受管项目。** Gateway 以仅属主可访问的 umask 创建自己的文件。若继承的 umask 过严，创建项目时由独立进程在文件系统创建操作中授予属组访问权限。内核会保留配置好的父目录属组和默认 ACL。创建后按路径 chmod 可能向被并发重命名替换的目录授权。

**Runner 活性。** [windows-job.ts](../../../../packages/subprocess/subprocess-local/src/windows-job.ts) 的 `WindowsJobOwner.signal` 为 terminate IPC 加 5 秒 `RUNNER_TERMINATE_TIMEOUT_MS` 上限；已连接但事件循环卡死的 runner 会被杀死，使 Job 关闭时清扫其进程树（断连路径已由 `releaseOwnedJob` 兜底）。统一的 `failAndKill` 守卫避免发送回调、同步抛错、超时三条路径重复报告失败。已交付结果后卡死的 runner 过去会让 `waitForExit` 永久挂起——结果已交付的提前返回完全跳过了强杀路径；signal 现在武装有界 terminate 超时，超时或 IPC 通道死亡即使结果已锁存也会强杀，而普通的迟到交付失败仍让 runner 走完自身退出路径，不浪费 Job Object 清扫。

**对等备份回退。** `registerStop` 在不可逆的源端 fence 落地之前就提交 `retiring` 相位；两次提交之间的崩溃或永久门槛留下一个不可取消的操作——触发器冻结着 runtime，行还占着项目唯一 takeover 槽位。迁移 `128_recovery_retreat.sql` 新增 `retreat` 待决相位：`cancel()` 在 fence 窗口所持的同一组管理员锁下把 `retiring` 操作移入该相位，源节点 worker 读 `node_content.recovery_source_fences` 裁决——无 fence 意味着退休从未不可逆，归 `cancelled`;fence 已落地且证据匹配则从 fence 自身记录完成 `old-fenced`。真相未明期间冻结触发器覆盖 `retreat`。遗留的 `active` 恢复候选曾让后续每次 takeover 撞裸 23505 无限重试：`stagePeerProject` 把候选唯一性冲突映射为终止性 `peer-backup/already-recovered`,`request()` 把 `one_project_takeover` 冲突映射为类型化 409,worker 把标记 `terminal` 的 `PeerBackupError` 停在 `retry_at='infinity'` 直到显式重新审批；非预期原因打日志而非坍缩进 `recovery-unavailable`。`withdraw()` 在登记的父目录 inode/device 已不匹配时标记 stage-root 行已撤回，而不是去搬动外来路径。

**锁序。** project `insert()` 持用户/成员行锁等待 `gateway-port` advisory 锁，并发撤销必然死锁；advisory 锁现在先于一切行锁获取，排队的 create 改为看到已提交的降级结果。`login()` 在重读身份行之前写 `login_attempts`，与 `user-service.remove()` 顺序相反——身份 `FOR SHARE` 现在先于 attempt 行写入。peer-recovery `activate()` 经 `admin()` 的 `preLock` 钩子先取目标的 `gateway-port` advisory 锁再取管理员行，对齐文档化约定；`NOWAIT` 竞争映射为类型化 409 而非裸 500。`verifyApproval` 的 TTL 改用 `clock_timestamp()` 比较，长事务内授予的审批不再在校验中途过期。

**Node-content 丢弃。** `discardDetachedCreation` 只删 `node_content.spaces`，但十四张子表持无级联外键，每次丢弃必撞 23503——该清理一直是死代码。表清单移入 [node-content-project-tables.ts](../../../../gateway/src/node-content-project-tables.ts)（按依赖序的 `peerProjectTables` 加上按 `(organization_id, project_id)` 键控的 `projectScopedTables` 日志表）,`peer-backup-project-export.ts` 与 `node-content-store.ts` 共享；丢弃现在按反向依赖序删子表，键控与 `discardPeerCandidate` 的 `SET CONSTRAINTS ALL DEFERRED` 模式一致。

**客户端会话池。** `runtimeForTarget` 可能在无 `runtimeOperations` 持有时开始握手，并发回收器把 entry 当作闲置在连接中途停掉；entry 现在对整个获取尝试持有 claim——prepared 流程保持到就绪落定，普通等待在 `finally` 中释放，被取消的等待立刻可被回收而非拖到就绪超时。`setBaseRuntimeTarget` 在 key 未变时跳过已验证的重定向，静默吞掉真实节点迁移；现在始终重新校验 descriptor 并刷新 node/name/project 元数据，且已验证的 `setBaseTarget()` 先于 presentation-key 与 map 变更执行，抛错不再留下半应用的重定向。

**管理端文案纪律。** `PeerBackupSection` 将全部 118 条文案迁入 [peer-backup.copy.ts](../../../../gateway/admin-ui/src/pages/peer-backup.copy.ts)（`zh` 为准字典 + `en` `Record<PeerBackupCopyKey, string>` + 经 `translateCopy` 的 `{name}`/`{count}` 占位符），把 `PeerRecoveryActions` 的 `problem()` 映射并入共享 `message()`，两条错误通道得到一致的本地化文案，裸码兜底替换为本地化的 `unrecognizedOutcome`。`RemoteDesktopPage` 通过 `ERROR_KEYS` 映射全部 `remote-desktop-*` 错误码族及认证/维护码，`timeLabel` 本地化，`changeLevel` 加 `busy` 门槛，非法保存不再静默忽略而是显示 `endpointInvalid`。`NodeAccessSection` 新增 `modeDisabled`/`notFound`/`nodeDetached` 映射，把"更多已部署电脑"按钮移出 `Field` 的 label，两个区块的 `randomUUID` 改用 `dsh-util-crypto`（`crypto.randomUUID` 在非安全来源上不存在）。后续轮次清扫跨目标残留：桌面目标切换时 `RemoteDesktopBody` 重置鼠标选择集、进行中的连接相位与凭据/全屏状态；`DesktopsPage` 的轮询循环随目标重启而非跨切换累积；`ResourcePermissions` 在新目标加载期间清空上一选择的授权视图；`StewardPage` 的复制回读失败在双语下显式报错，不再对从未执行的复制报成功。

**Steward 服务面。** `recoverSteward` 在 `allocateInstancePorts` 前先取 `pg_advisory_xact_lock(hashtext('gateway-port:<node>'))`，与所有其他分配调用点的文档化临界区一致；缺锁时恢复若与普通分配竞争，会在 `instances_assigned_node_id_port_key` 上落败并连带中止整个挂载复活事务。`stewardTarget` 额外绑定 `steward_node_id` 到本网关节点，其他节点 steward 的令牌不再被本网关接受。`ensureSteward` 在健康路径与碰撞路径（`recoverSteward`）上都会把存活挂载收敛到配置的工作区路径，配置路径变更后 Runtime 不再指向已退役的目录。`explain()` 发出 `EXPLAIN (ANALYZE OFF)`：显式选项列表之后语法要求 ExplainableStmt，载荷开头的 `ANALYZE`（过去会把语句拼成 `EXPLAIN ANALYZE` 从而在无审批、无 deny-list 的情况下真实执行内层语句）现在只是规划期语法错误；`READ_LANE_DENY` 对 dry-run 预览与真实执行同样生效，拒绝入账时记录 dry_run 标志。

**杂项。** `instances.ts` 以 `0600` 播种 `.env`；`login()` 对不合格尝试校验固定合法的 `DUMMY_PASSWORD_HASH`，响应时间不再泄漏用户名是否存在；`config.ts` 在加载期就拒绝永远无法归一化的 `HGW_STEWARD_PROJECT_NAME`/`HGW_COMPUTE_NODE_NAME` 组合；`restore-check.sh` 要求绝对 dump 路径（`-f` 在 `cd` 前校验而恢复在 `cd` 后读取）；`backup-postgres.sh` 追加 `-$$` 后缀，同秒两次运行不再互相覆盖 dump；`node-agent.ts` 注明 `executionReady` 报告的是已配置的桥接端点而非探测结果；`windows-inspector` 文档化 identity 校验与 taskkill 之间的 TOCTOU 界限。

## 已考虑的替代方案

**Koffi async + 手工错误捕获。** koffi 的 async 路径不提供逐调用的 last-error 通道，同步调用是诚实的修法；三个系统调用都是本地快速调用。

**对未映射码直接拒绝而非通用兜底。** 对 worker `error_code` 长尾保留本地化通用文案可维持操作者信任，而具体可操作的码仍逐一映射。

## 影响

Win32 目录移动失败现在能到达调用方实现的 `EEXIST`/`ENOENT`/`EACCES` 分支；转发断言带有限生命周期与一次性 nonce；`schtasks /end` 不再遗留仍在心跳的孤儿进程；管理端横幅不再渲染机器码；租约函数输出在数据库边界经契约校验。`verify-client-ui-i18n` 不扫描 `gateway/admin-ui`；该目录的双语对齐门是 `Record<keyof typeof zh, string>` 类型。

## 验证

- `forwarded-principal.spec.ts` 新增非有限时间戳的伪造断言用例及 request 绑定覆盖（方法/路径/会话哈希匹配、改写请求与缺失 cookie 拒绝、旧格式断言 fail-closed);`node-access-postgres.spec.ts` 27/27 覆盖 schema 校验后的租约路径及迁移 127 的本机/外来计算机门用例；`server.spec.ts`/`proxy.spec.ts`/`html.spec.ts` 在 currentUser 转发接受改造下保持绿色；`runtime-request-path.spec.ts` 覆盖两个 scope 端点的 `isExplicitScopeRequest`(`/account/runtime/start` 表单路径现与 JSON 路径同样经过 `assertPlacementComputer`);`subprocess-local` 454/454 覆盖 inspector/owner 修改及两个新增假时钟用例（卡死 runner 强杀与结算后不误杀）；`steward.spec.ts` 24/24 覆盖 dry-run `ANALYZE` 前缀拒绝与预览 deny-list;postgres 套件保持 steward 恢复路径绿色。
- 迁移 128 在真实 scratch 库上重演转移矩阵：`retiring → retreat → cancelled` 提交成功；fence 证据匹配时 `retreat → old-fenced` 提交成功；`cancelled → prepared` 以 `Invalid project recovery transition` 拒绝；`one_project_takeover` 部分索引拒绝第二个活动操作（即 `request()` 现映射为 409 的冲突）。node-content 丢弃序列在 scratch 卷 schema 上重演：旧的仅删 `spaces` 路径在 `document_roots` 上撞 23503，反向拓扑清扫提交成功。`peer-backup-retreat-postgres.spec.ts`（控制库相位）已加入 `test:postgres`,CI 的服务库会真实执行；`node-content-discard-postgres.spec.ts` 在卷服务器上自建专属一次性库，验证丢弃清空每张 `peerProjectTables` 子表且 epoch>1 的代际被拒且原样保留——该 spec 经 `run-node-content-postgres.mjs` 运行，CI 新增两个步骤调用该编排器——默认套件跑在 `postgres:17.6-bookworm` 容器上，`--recovery` 车道使用 runner 提供的 `HGW_TEST_RESTIC`——物理卷与 takeover 套件不再因缺 `HGW_TEST_NODE_CONTENT_*`/`HGW_TEST_RESTIC` 而静默跳过。
- `project-service-postgres.spec.ts` 已更新：撤销竞态用例原先断言的是旧的易死锁顺序——修复后撤销先提交、排队的 create 看到已降级结果；套件在 scratch 库上 131/131 通过。`session-pool.client.spec.ts` 27/27 覆盖获取持有（含取消与账号吊销时的立即清理）;`directory-move-win32.spec.ts` 16/16 以同步 koffi 调用 mock 对齐生产实现；admin-ui vitest 30 文件/231 用例；remote-desktop spec 13/13。
- `node-config-process.spec.ts` 在分支上持续失败：fixture 的 bootstrap admin 保留 `must_change_password`，而 `lockAdministrator` 要求合格凭证；fixture 在就绪后将播种管理员标记为已改密（2/2）。`node-agent.spec.ts` 按 agent 实际实现的 `already-connected` 可恢复拒绝语义更新（32/32）。
- `gateway`、`gateway/admin-ui`、`subprocess-local`、`userdoc-local`、`client/runtime` typecheck 干净；`node-agent-task.ps1` 通过 `System.Management.Automation.Language.Parser` 解析；admin-ui vitest 全绿。
- Mac release 已重新同步（`lib/` + `deploy/` + `public/admin/`），网关重启后运行硬化构建；迁移账本已记录 123–128 版本且校验和一致，`128_recovery_retreat.sql` 已落在全部四棵部署树（mac release、Ubuntu 源码车道、Ubuntu connected release 车道、Windows r54）中，网关下次重启的账本校验可干净通过。Windows r54 经 SSH 获得同一载荷；`-Restart -TaskName HarnessNodeGateway` 在真机上验证兄弟任务重启不动 agent 进程（`$hostsAgent` 门），`-Restart -TaskName HarnessNodeAgent` 重新获取租约（epoch 40）。
