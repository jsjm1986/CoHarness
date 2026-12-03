# Agent Note：接线夹具隧道管理权、source-plane 脚本解析与 hosted profile-continuation 校准

Status: implemented

[English](2026-12-04-third-ci-matrix-repair-wave.md) | 中文

## 问题

集成分支第三轮完整矩阵在另外三条 lane 失败，每一条都落在此前从未在 CI 执行过的分支新增验证面。snapshots lane 中，`gateway/tests/run-local-web-assembly.mjs` 断言首次认证快速隧道启动返回 502，但构建后的 Gateway 确定性地回答 503——本地逐字节复现。coverage 与 seatbelt lane 中，`scripts/release/verify-packed-install.spec.ts` 全部变体失败，因为验证子进程在自身逻辑运行前就以 `@deepseek-ai/dsh-atomic-write/lib/index.js` 的 `ERR_MODULE_NOT_FOUND` 死亡；同样这两条 lane 还以空效果 transcript 失败 `packages/boot/app-boot/tests/recovery-policy.spec.ts` 的 installation-owned group 用例——期望的 `apply:accepted-child` 缺席。benchmark lane 中，`agent-continuation` 的 `profile-continuation` 场景在两轮中测得中位数 4,400.930ms 与 6,128.932ms，预算为 4,250ms。

## 决策

隧道失败是夹具缺失接线，而非产品缺陷。生产 `GatewayTunnelAccess` 在可选 `authorizeAdministrator` 依赖缺席时抛出 503 `tunnel-administration-unavailable`，该检查完全先于二进制解析；夹具的 `resolveBinary` 总是返回尚未写入的夹具二进制路径，使首次 spawn 以预期的 502 supervisor 错误失败，但夹具从未接线 `authorizeAdministrator`，因此授权检查把每次启动都短路为 503。夹具已持有 `PostgresInstanceRepository`，它实现的正是所需的管理员检查，因此夹具现在传入 `authorizeAdministrator: id => repository.authorizeAdministrator(id)`，镜像 control-plane 授权 spec。接线就位后，完整的构建态 web-assembly 夹具在本地端到端通过，包括 spawn 失败 502、夹具二进制的成功隧道以及后续全部生命周期 transcript 行。

packed-install 失败是 spec 自身子进程的平面违规。验证入口经传递闭包从 `packages/boot/app-boot/src/profile.ts` 导入 `OPTIONAL_BUNDLES`，其模块加载把 `@deepseek-ai/dsh-atomic-write` 等工作空间包导入经 `node_modules` 解析到构建态 `lib/` 条目；coverage 与 seatbelt lane 从不构建 TypeScript 树，解析在验证开始前就已死亡。仓库对 source-plane 脚本子进程的既有答案是 `TSX_TSCONFIG_PATH` 指向根 `tsconfig.base.json`——其 `paths` 把每个工作空间包映射到 `src`——与 `verify-ssh-helper-artifact.ts` 已使用的接线相同，因此 spec 派生的验证器现在获得完全该环境。spec 在本地（树已构建）11/11 通过，这 exercise 的正是未构建 lane 所依赖的同一 source-plane 解析。

recovery-policy 失败是同一平面违例的进程内形态：spec 把 `import.meta.resolve('@deepseek-ai/cordis-plugin-group')` 嵌入组合插件文件，而组合的 shim 模块位于临时 `node_modules` 树下，vite-node 将其外部化，整个 vendored 闭包经由纯 Node 解析落到 `vendor/*/lib` 产物——永远走不到 tsconfig source 路径。测试局部没有逃逸口：vendored loader 通过自有模块机制解析插件入口，vite-node 从不中介。因此 lane 自行构建闭包：`scripts/build-vendor.ts` 编译七个 vendored 框架包（先 `tsc -b` 产出 `lib/types`，再经专用 `tsdown.vendor.config.ts` 逐包 tsdown——专用配置去掉工作区构建的 Typert 插件导入，因为 vendored 源码不带 Typert 标注且插件自身产物在未构建 lane 不存在；冷态约一分钟），`vendor-artifacts` 门禁在 coverage 与 unit 两个 lane 门禁表中与 `native-system` 并列，插桩/单测门禁依赖它。闭包构建后，spec 在无 lib 树上本地 18/18 通过——正是复现 CI 失败的配置——spec 保留最初的 artifact 平面 `import.meta.resolve`，因为组合加载本质即 artifact 平面。审计其余 spec 中所有针对工作区包的 `import.meta.resolve`，未发现第二处把 artifact 平面模块路径嵌入组合加载的实例。

benchmark 失败是 hosted-runner 方差而非退化：两轮失败 run 的样本最小值稳定在 3,205–3,830ms，对照 3,400ms 缩放参考值，而最大值摆动至 6,557ms；争抢敏感输入是被测 SDK 工作流内真实的进程启动与文件系统读取。遵循 `2026-09-06-backend-continuation-performance.md` 记载的 catalog 与 tool-continuation 先例，该场景现在使用显式标准 hosted CI 期望 5,000ms，仅施加共享 1.25× 方差余量，预算 6,250ms，而不再对参考机时间缩放二次施加。记录的 6,128.932ms 中位数在确定性控制测试内通过新预算且未通过旧预算，合成的 7,000ms 退化仍然失败。M4 参考期望原样保留。该预算实质弱于参考缩放所假设的企业池证据；它在 2-CPU hosted runner 上以保护力换取门禁稳定，未来的抗争抢统计量或更大 runner 规格可以重新收紧。

## 已考虑的替代方案

在隧道夹具中断言 503 而非接线授权被拒绝：夹具的目的是证明 gateway 在 supervisor 级启动失败后存活，这要求授权通过以执行 spawn 路径，且管理不可用路径已有自己的覆盖。安装 cloudflared 或把夹具二进制复制进解析路径被拒绝，因为夹具注入的 `resolveBinary` 刻意把测试与宿主二进制隔离。通过直接编辑既有缩放常量提高 benchmark 预算被拒绝，因为先缩放 2× 再加余量的组合会错述哪个因子承载 hosted 证据，偏离文档化的校准形式。用最小样本而非中位数重校准被拒绝：最小值不是被断言的统计量，中位数才是门禁执行的口径。

## 后果

benchmark 预算现在以最多 2% 余量覆盖两个已观测 hosted 中位数中较差的那个，因此重负争抢的 runner draw 仍可能间歇失败；诚实的修复是抗争抢统计量或更大 runner 规格，而非进一步放松。web-assembly 夹具仍是 lane 共享 PostgreSQL 数据库的串行消费者而非隔离库，因为它是独立于 Vitest 文件级并行危害之外的独立 Node 进程——那正是第二波处理的问题。本地验证：构建态 web-assembly 夹具以完整 transcript 退出 0，packed-install spec 11/11 通过，recovery-policy spec 在两种树状态下 18/18 通过，校准控制测试通过；完整 lane 确认归属 CI。
