# Agent Note: 升级内置 Cordis 至 4.2.1 并对齐 Host 与 Client 插件协议

Status: implemented

[English](2026-12-21-cordis-421-and-plugin-protocol.md) | 中文

## 问题

CoHarness 此前基于内置 Cordis 4.0.5 以及旧版 Host 与 Client 插件协议运行，而上游 `dsh-v0.3.0-rc.4` 插件依赖 Cordis 4.2.1 生命周期语义、`ctx.dshPath`、bundle 平台声明、客户端 `provides` 与 `deps` 注册字段、`/plugins/<package>/assets/<path>` 资源服务，以及 Web 平台模块基座中的 `@tanstack/react-virtual`。同时，尽管升级后的 Node 运行时与原生载体已要求 macOS 15，Python SDK 运行时载体仍面向 macOS 14。

## 决策

内置 Cordis 及配套包（`cosmokit`、`schemastery`、`cordis`、`loader`、`include`、`group`、`hmr`、`timer`、`logger-console`）对齐至 Cordis 4.2.1，同时完整保留 CoHarness 加固补丁（`P14`–`P18`，记录于 [vendor/README.md](../../../../vendor/README.md)）。仓内插件、加载器、HMR 与测试统一适配 Cordis 4.2.1 语义：`ctx[Context.root]`、`internal/config(fiber, next)`、通过 `entry.fiber?.ctx.fiber` 比对规范 fiber 身份、区分 `fiber.rawConfig` 与 `fiber.effectiveConfig`、`await entry.fiber.update()` 重试、依赖先于提供方卸载的顺序，以及非活跃上下文的严格服务访问检查。

在 Web 客户端运行时中，`apps/web/vite.config.ts` 定义 `'process.platform': '"browser"'` 以供浏览器侧 Cordis 4.2.1 加载器使用；`@deepseek-ai/dsh-client-ui-conversation` 改用 `internal/service` 监听 `sidebarRightTabs`，消除与 `@deepseek-ai/dsh-client-ui-sidebar-right` 之间的双向 `ctx.inject` 卸载死锁；`ClientRemoteService` 改为按命名空间键串行化挂载与卸载，避免全局队列阻塞跨命名空间卸载；客户端状态订阅回调在活跃阶段提前捕获 `sessions` 与 `projectUiPolicy` 引用，避免卸载时访问已失活上下文。

Host 启动阶段通过 `@deepseek-ai/dsh-home-paths` 提供 `ctx.dshPath`，通过 `assertBundlePlatform` 校验 `dsh.bundle.platform`，并经由 `@deepseek-ai/dsh-package-manifest` 与 `@deepseek-ai/dsh-bundle-platform` 处理清单和平台兼容检查。客户端侧，`@deepseek-ai/dsh-client-modules` 与 `tsdown.client.ts` 支持注册 `provides`、分块 `deps` 并行预取、带 `resolveAsset` 钩子的 `/plugins/<package>/assets/<path>` 流式资源路由，以及 `<platform>/client` 基座别名，同时保留 CoHarness 自有的 `packages/client/runtime`、可选条目、运行时切换和产物版本机制。`@deepseek-ai/dsh-client-web` 在 `PLATFORM_MODULES` 中注入 `@tanstack/react-virtual`，解析器预加载的 `@deepseek-ai/dsh-client-runtime` 通过 `provides` 暴露 `@deepseek-ai/dsh-client-store`，无需新增重复的 store 垫片包。

工作区 `dsh` 包家族（根 `package.json`、`apps/*`、`packages/*/*`）统一对齐为精确版本号 `0.3.0-rc.4`，同时保持 `evaluatePluginCompatibility` 严格匹配及 CoHarness 产品发布号 `VERSION` 独立，使上游 `0.3.0-rc.4` 插件无需版本豁免即可直接满足精确预发布 `peerDependencies`。

Python SDK 的 macOS 运行时载体统一提升至 macOS 15（`macosx_15_0_arm64` / `macosx_15_0_x86_64`），移除独立的 macOS 14 载体构建脚本。`@deepseek-ai/dsh-thread-messaging` 将 `@deepseek-ai/dsh-gateway-runtime` 保留为纯类型可选 peer，并改用 `@deepseek-ai/dsh-host-apiproxy` 读取 HTTP JSON，确保非 Gateway 配置的默认隔离不被破坏。

## 考虑过的替代方案

**硬编码上游插件 SHA-256 白名单或绕过兼容性校验。** 放行特定第三方哈希并不能解决底层协议差异，且上游每次发布新版本即会失效；升级 Cordis 与 Host/Client 模块协议才能让兼容性保持通用且可审计。

**新增独立的 `@deepseek-ai/dsh-client-store` 垫片包。** 单独建立 store 包会引入重复的 Zustand/Immer 状态管理，并与 CoHarness 主权清单（`scripts/upstream-sync.json` 明确由 `client/runtime` 替代 `client/store`）冲突；在解析器预加载的 `@deepseek-ai/dsh-client-runtime` 上声明 `provides: { '@deepseek-ai/dsh-client-store': '.' }`，即可把上游客户端导入直接解析到唯一的实时 store 运行时。

**继续为 Python SDK 保留 macOS 14 载体支持。** 维护双部署目标需要保留专用的旧系统载体构建脚本，且与升级后的 Node 24 运行时基线冲突；将最低版本统一提升至 macOS 15 可使构建、wheel 标签与 CI 校验保持一致。

## 后果

仍然依赖 `fiber.config` 读取校验后配置、直接比较 `entry.fiber === fiber`、未先做 `'prop' in ctx` 检查就读取上下文未声明属性，或假设提供方清理早于依赖方卸载执行的插件，均需按 Cordis 4.2.1 语义编写。Peer 依赖在 CoHarness 中齐备的上游 `0.3.0-rc.4` 插件可直接免豁免通过 `evaluatePluginCompatibility` 并在升级后的运行时中加载运行，而上游独有领域包（如 `@deepseek-ai/dsh-session-store`、`@deepseek-ai/dsh-client-ui-session`）仍保持在 CoHarness 领域边界之外。
