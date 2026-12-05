# Agent 笔记：修复首次 CI 矩阵运行暴露的潜伏缺陷

状态：已实现

[English](2026-12-03-first-ci-matrix-repair-wave.md) | 中文

## 问题

整条产品线在本地通过仓库 vitest 套件验证，但若干 CI lane 执行的是该套件从未覆盖的表面：gateway 自己的 vitest 工程、admin UI 工程、性能 benchmark worker、真实 Windows 原生规格、sandbox seatbelt 端到端证明。集成 PR 上的首次矩阵运行因此暴露出此前没有任何环境执行过的潜伏缺陷：

- Windows owner-store 夹具用普通 `mkdir` 创建状态目录——在 Windows 上权限是空操作，目录继承了 runner 临时目录的宽松 ACL，fail-closed 私有性探针正确拒绝。通过的同套件规格展示了正确模式：获取前先收紧目录 ACL。
- Windows Job 恢复规格断言子进程 `message` 事件的精确参数数组，但 Windows Node 显式传 send-handle 参（为 `undefined`），POSIX 则省略。
- 管理员实例控制撤销探针发送了携带 `actorUserId` 噪声字段的 body。运行时管理端点的严格 generation schema 拒绝任何非 `{generation}` 的非空 body，stop/restart 因此在服务级准入重验（产生预期 403 的那层）之前就以 400 失败；start 从不解析 body 故本就通过。schema 拒绝是刻意的 fail-closed 加固：实例控制从不接受 body 提供的归因，端点始终使用会话认证的操作者。
- SpacesInventory admin UI 规格 mock `../language.ts` 时只给了 `adminLanguage`，缺了 presentation 层导入的 `translateCopy` 导出，模块图加载失败。
- bash-sandbox seatbelt 端到端期望钉死了 `enforcement: 'full'`，与 seatbelt 刻意的静态分类 `partial` 矛盾——外部服务可以凭自身权限在进程配置之外行动——同仓库 sandbox-local 端到端已正确断言。
- 终端 I/O benchmark worker 字面构造会话配置，worker 写就之后加入生产 schema 的字段（`maxProtocolBufferBytes`、`promptTailGraceMs`）为 `undefined`，协议缓冲守卫失效；且驱动器在一个事件循环回合内同步喷射数 MiB——真实传输不可能如此——使真实管道会触发的 watermark 背压完全失效。
- `packages/test-support/llm-mock-server` 与 `packages/typert/loader` 的对齐矩阵行在 Wave 6 序列化适配之后仍声明 `tracked`，而权威清单已是 `adapted`。

## 决策

让各测试基建对齐它测量的刻意产品行为，绝不反向。Windows 夹具用通过的同套件规格所用的 `tightenPrivateFileAcl` 收紧 owner 目录 ACL，POSIX 侧保留 `mode: 0o700`。Job 规格断言消息内容而非平台相关的参数数量。撤销探针发送空 body，使请求抵达它存在本要证明的服务级准入重验。语言 mock 展开真实模块只覆写 `adminLanguage`，对未来导出新增稳健。seatbelt 期望断言 `partial`，与文档化分类一致。benchmark worker 显式镜像 schema 物化的每个字段，并按内核管道的方式驱动流——每事件循环回合至多一个 64 KiB 管道缓冲——背压得以真实生效。矩阵行修正为清单已声明的 sovereignty。

## 否决的备选

在实例端点中把权限重验排到校验之前被拒绝：先校验后授权是安全的，因为什么都不执行；为满足畸形探针而复杂化端点定序会削弱 fail-closed schema 契约且无安全收益。把 schemastery 解析的配置打进 benchmark worker bundle 被拒绝，因为纯 Node worker 无法解析 vendored 包；显式字面值是诚实的约束，其漂移风险会在 worker 内响亮失败而非静默。

## 后果

gateway lanes、admin UI lane、static lane、seatbelt 证明、Windows 原生规格获得首次绿色覆盖。终端 I/O benchmark worker 的端点不变量已与 bounded-output 设计实际保证的语义对齐：持久 read 路径精确填满字节上限且必须携带截断证据；而操作级 viewport 有界非空，但其精确填充与截断标志属时序偶然——背压停顿期间的结算本身是真实的静默流状态，捕获窗口就此冻结。idle 推断是否应额外把背压停顿的流视为非静默，仍是留给性能线 owner 的开放语义问题。仓库 vitest 套件不是观察这些表面的正确位置；只有矩阵执行它们。

## 验证

`tests/admin-api.spec.ts` 撤销探针本地 3/3 通过；`tests/local-runtime-native-control.spec.ts` 在 POSIX 以收紧夹具 5/5 通过；SpacesInventory 规格 4/4 通过；bash-sandbox seatbelt 端到端在 macOS 5/5 通过；`verify-upgrade-records` 报告全部行符合。传输修复后 benchmark worker 的 five-MiB 模式以真实测量通过。Windows 专属路径由矩阵本身验证。
