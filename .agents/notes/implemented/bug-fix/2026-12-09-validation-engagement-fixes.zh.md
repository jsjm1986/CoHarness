# Agent Note: Gateway 配额对称性、后备后代 fail-closed 追踪、CJK 解码与 SSH/文档加固

Status: implemented

[English](2026-12-09-validation-engagement-fixes.md) | 中文

## 问题

多处运行时、Gateway、插件与客户端界面此前会静默吞掉非法输入或返回不透明错误：`GET /admin/api/quotas` 缺少与 `PUT` 对称的项目主体读取，`GET /admin/api/usage` 静默忽略未知或冲突的筛选参数，删除账号时遗留按用户维度的访问策略行，后备 POSIX 子进程清理遗漏 `setsid()` 逃逸后代，Windows CJK 代码页输出被解成替换字符，SSH 目标挂载失败被折叠为不透明内部错误，`session.create` 接受未知字段，`dsh-directory-guard` 未说明为何 `sandbox_permissions` 不能扩大宿主授权，`dsh-model-governance` 未区分空授权目录，独立模式 `userdoc-local` 在 macOS 上与 `~/Documents` 重叠，且 `userdoc-client` 从 `/api/documents` 而非 `/api/documents/uploads` 推导上传根路径。

## 决策

在 [admin-api.ts](../../../../gateway/src/admin-api.ts) 中，`GET /admin/api/quotas` 支持项目配额读取并以显式 400/404 校验对齐 `PUT`，`GET /admin/api/usage` 对未知查询参数及同时传入 `projectId` 与 `userId` 的冲突筛选返回 400。在 [user-service.ts](../../../../gateway/src/postgres/user-service.ts) 中，软删除账号时同步清理八张按用户维度的权限与访问策略表，避免授权残留；在 [access-invalidation.ts](../../../../gateway/src/access-invalidation.ts) 中，批次合并会移除已被同一 `(userId, projectId)` 且具备同等或更强 `restartRuntime` 语义的组织级条目覆盖的节点级条目，避免级联删除权限行按节点重复触发失效通知。

在 [spawn.ts](../../../../packages/subprocess/subprocess-local/src/spawn.ts) 中，后备 POSIX 清理通过进程表快照追踪并向脱离进程组的后代发信号；快照失败或不完整时按 fail-closed 保留已追踪后代身份直至观测恢复，与[不完整进程表保留组所有权](2026-10-29-incomplete-process-group-observation.zh.md)保持一致。在 [output.ts](../../../../packages/subprocess/subprocess-local/src/output.ts) 中，`decodeCollectedOutput` 在字节未通过严格 UTF-8 校验时逐行回退到 Windows CJK 区域代码页（`gb18030`、`big5`、`shift_jis`、`euc-kr`），仅在允许切分的切片边界（头部截断或偏移切片的 `splitStart`、未封口流的 `splitEnd`）保留跨边界 UTF-8 字符，避免未截断且以 `0x80..0xbf` 开头的 GB18030 行被误判为 UTF-8 续字节。

在 [ssh-execution.ts](../../../../packages/host/apiproxy/src/ssh-execution.ts) 与 [api-proxy.ts](../../../../packages/host/apiproxy/src/api-proxy.ts) 中，`SshExecutionError` 在 `session.create`、`session.fork` 和 `session.updateQueue` 上携带失败阶段、目标 ID 与 240 字符有界诊断信息；[sessions.schema.ts](../../../../packages/host/apiproxy/src/api/sessions.schema.ts) 中的 `sessionCreateRequestSchema` 启用 `.strict()`；在修复 `remote-policy-coverage.spec.ts` 异步生成器正则的同时将只读流 `mcpManager/watch` 登记到 `PROJECT_TYPERT_PROCESS_WIDE_READS`。

在 [guard.ts](../../../../plugins/dsh-directory-guard/src/guard.ts) 中，携带非空 `sandbox_permissions` 参数而被拒绝的调用会明确提示不能借此扩大宿主目录授权。在 [access.ts](../../../../plugins/dsh-model-governance/src/access.ts)（同步更新编译产物 [access.js](../../../../plugins/dsh-model-governance/lib/access.js)）中，零授权路由的账号会返回独立的空目录提示。在 [cordis.patch.yml](../../../../packages/bundle/web-app/cordis.patch.yml) 中，独立模式 `userdoc-local` 将 `uploadRoot` 固定为 `dshHomePath('documents')`（见[独立模式文档根目录升级指南](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/standalone-document-root/guide.zh.md)），[userdoc-client.ts](../../../../packages/client/ui-conversation/src/client/userdoc-client.ts) 改为基于 `${ROOT}/uploads` 推导上传根路径。

## 考虑过的替代方案

**快照失败时清空已追踪的后备后代。** 把不可读进程表当作退出证据会导致逃逸后代在 `waitForExit` 误报完成后继续存活。

**在 CJK 回退前无条件剥离头部 UTF-8 续字节。** 上千个合法双字节 GB18030 汉字的两个字节都在 `0x80..0xbf` 范围内，对未截断缓冲剥离头部字节会破坏后接 ASCII 的合法 GB18030 文本。

**自动把 `~/documents` 迁移到 `$DSH_HOME/documents`。** 在大小写不敏感的 macOS APFS 上 `~/documents` 指向用户个人目录 `~/Documents`，自动迁移会误动无关个人文件。

## 后果

管理端配额/用量接口与 `session.create` 对非法或冲突请求显式报错，软删账号不再残留访问策略，后备 POSIX 子进程清理以 fail-closed 方式追踪逃逸后代，Windows CJK 输出在保留截断 UTF-8 尾部的同时正确解码，SSH 挂载失败返回有界阶段诊断，独立模式 macOS 文档存储不再与 `~/Documents` 冲突。

## 验证

由 [admin-api.spec.ts](../../../../gateway/tests/admin-api.spec.ts)、[user-service-postgres.spec.ts](../../../../gateway/tests/user-service-postgres.spec.ts)、[access-invalidation-poll.spec.ts](../../../../gateway/tests/access-invalidation-poll.spec.ts)、[spawn.spec.ts](../../../../packages/subprocess/subprocess-local/tests/spawn.spec.ts)（`output.ts` 与 `spawn.ts` 均 100% 覆盖）、[ssh-execution.spec.ts](../../../../packages/host/apiproxy/tests/ssh-execution.spec.ts)、[api-proxy-ssh-target.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-ssh-target.spec.ts)、[remote-policy-coverage.spec.ts](../../../../packages/host/apiproxy/tests/remote-policy-coverage.spec.ts)、[guard.spec.ts](../../../../plugins/dsh-directory-guard/tests/guard.spec.ts)、[guard.snapshot.spec.ts](../../../../plugins/dsh-directory-guard/tests/guard.snapshot.spec.ts)、[governance.spec.ts](../../../../plugins/dsh-model-governance/tests/governance.spec.ts)、[document-provider.spec.ts](../../../../packages/bundle/web-app/tests/document-provider.spec.ts) 与 [userdoc-client.client.spec.ts](../../../../packages/client/ui-conversation/tests/userdoc-client.client.spec.ts) 覆盖验证。
