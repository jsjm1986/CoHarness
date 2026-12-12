# Agent Note: 节点自主管理的独立救援部署

Status: implemented

[English](2026-12-09-node-owned-rescue-deployment.md) | 中文

## Problem

常驻维护进程的认证、会话存储和模型代理若依赖已故障的 Gateway 或数据库，就不能提供恢复入口。把维护集中在一台主要电脑上，也会让该电脑和节点间网络成为其他电脑修复的前提。

## Decision

每台电脑可以运行由独立监督程序管理的 standalone Web profile，拥有自己的固定安装、Harness home、原生浏览器认证、直连模型和本地会话存储。[部署生成器](../../../../gateway/src/steward-rescue-deployment.ts)生成独立的操作系统服务定义。[文件系统预检](../../../../gateway/src/steward-rescue-files.ts)解析声明路径的真实位置，拒绝与普通部署重叠或安装依赖外部符号链接，检查状态私有权限，并拒绝替换已有服务文件。生成操作不安装或启动服务。程序产物使用[锁定的运行库闭包](../../../../scripts/executable-packaging.ts)组装，而非仅部署 CLI 的生产依赖，使仅通过 peer 声明的运行库在没有工作区开发依赖时仍然可用。

[救援覆盖配置](../../../../apps/cli/config/examples/steward-rescue/cordis.patch.yml)禁用配置与客户端热重载、在线插件管理及会话上传。启动使用显式清理的环境和独立启动目录，而不是被维护的源码检出目录。运维人员配置的模型凭据与受管 Runtime 凭据分离。交互终端使用选定非 root 维护账号的操作系统权限；普通 Agent 的权限和审批控制仍然生效。Windows 无密码启动使用显式维护身份而非 SYSTEM 任务，保留选定运维人员的身份，不以整机级主体替代。

主系统发现能力是可选的。`HGW_STEWARD_RESCUE_URLS` 将计算节点身份映射到各自独立、不含凭据的 HTTPS 源。账号上下文仅向当前获准进入该节点维护项目的管理员发布入口。现有空间选择器独立打开入口，不调用受管 Runtime 准备操作。发现配置不提供登录令牌，也不将 Gateway 心跳当作救援服务健康状态。直接地址不依赖主应用即可使用。

环境选择页集中展示各获准节点的维护链接，以及承载节点提供的独立救援台入口。两种链接沿用承载节点的维护权限，救援台由独立服务负责登录。[多节点生成器](../../../../gateway/src/steward-rescue-fleet.ts)从同一份节点清单生成主备发现地址和相同的离线目录副本；发布标签仅标识方案，不证明安装或可用状态。离线副本在 Gateway 故障时提供导航，不将认证或执行转移到中央服务。

[每节点维护项目决策](2026-11-07-per-node-steward-projects.zh.md)、[受管维护空间决策](../feature/2026-10-10-steward-maintenance-space.zh.md)和[保留运行时修复](../bug-fix/2026-12-09-steward-terminal-residency.zh.md)继续分别约束受管项目、审计 SQL 和生命周期保护。独立服务拥有另一套历史和认证；启用发现不会迁移或移除任何进程或已提交的 Session 世代。

独立救援配置禁用内置 DeepSeek 适配器，保留显式配置的 pi-ai 路由。公网编辑器复用主站的提供方卡片和模型发现实现。十分钟授权绑定登录 Cookie、来源和命名空间修订号。凭据引用由救援服务生成。切换地址或协议必须填写新密钥，避免把原有凭据发给新地址。服务先保存新凭据，再核对修订号并发布路由，随后清理旧密钥。设置写入失败时，旧路由仍可用。[集成测试](../../../../apps/cli/tests/profiles/web/tests/steward-rescue.expected.e2e.ts)覆盖模型发现、能力选择、直连请求和重启，通用配置 RPC 保持访问限制。

## Alternatives considered

**主要电脑上的唯一救援 Runtime。** 主要电脑故障或节点间分区会移除其他电脑的维护访问。统一列表有价值；唯一的执行依赖没有价值。

**通往受管 Runtime 的第二条 Gateway 路由。** 新路由不会移除数据库、凭据、模型代理和发布生命周期依赖，可能与它需要修复的组件一起故障。

**在线修改常驻服务的插件。** 它把维护能力变更与常驻进程的插件组合及清理绑定。救援服务使用固定组合；扩展工具不得隐式重启它。

## Consequences

独立入口是运维级能力，不是组织角色的权限绕过。主系统撤权不会撤销其原生 Cookie 或启动凭据。每个节点的运维人员负责独立凭据发放、撤销、TLS、路由和服务注册。程序与状态放在普通发布之外，使普通发布激活和清理不拥有救援进程。

主机断电和上游故障的恢复依赖服务之外的基础设施。POSIX 监督器重启 Runtime，维护进程在取得维护账号权限后打开自己的私有日志。Windows 将启动任务与周期性看门狗配对，即使正常退出也会请求启动。受控升级需要单独的显式操作。[运维指南](../../../../docs/user/guide/steward-rescue.zh.md)负责配置和隔离检查。

## Verification

- [部署测试](../../../../gateway/tests/steward-rescue-deployment.spec.ts)、[文件系统测试](../../../../gateway/tests/steward-rescue-files.spec.ts)和 [URL 测试](../../../../gateway/tests/steward-rescue-url.spec.ts)覆盖路径隔离、清理后的启动环境、服务生成、私有文件发布、源隔离和覆盖拒绝。
- [真实 Web profile 冒烟](../../../../apps/cli/tests/profiles/web/tests/steward-rescue.expected.e2e.ts)在没有受管 Gateway 或数据库的情况下验证原生认证、禁用插件组合变更、终端创建与关闭、直连本地 Messages 上游，以及仅测试服务重启后的本地持久历史。
- 账号上下文及协作组件测试验证精确节点发布。[完整浏览器场景](../../../../apps/web/tests/project-collaboration.e2e.ts)记录不准备受管空间、不共享 opener 状态或来源信息的独立导航；响应式检查保留可操作的控件。
