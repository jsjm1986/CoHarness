# Agent Note: Upgrade vendored Cordis to 4.2.1 and align Host and Client plugin protocols

Status: implemented

English | [中文](2026-12-21-cordis-421-and-plugin-protocol.zh.md)

## Problem

CoHarness ran on vendored Cordis 4.0.5 and an earlier Host and Client plugin protocol, while upstream `dsh-v0.3.0-rc.4` plugins expect Cordis 4.2.1 lifecycle semantics, `ctx.dshPath`, bundle platform declarations, client `provides` and `deps` registration fields, `/plugins/<package>/assets/<path>` asset serving, and `@tanstack/react-virtual` in the web platform module seed. The Python SDK runtime carrier also targeted macOS 14 even though the upgraded Node runtime and native carrier require macOS 15.

## Decision

Vendored Cordis and its companion packages (`cosmokit`, `schemastery`, `cordis`, `loader`, `include`, `group`, `hmr`, `timer`, `logger-console`) align with Cordis 4.2.1 while retaining CoHarness hardening patches (`P14`–`P18`, documented in [vendor/README.md](../../../../vendor/README.md)). Repository plugins, loaders, HMR, and tests follow Cordis 4.2.1 rules: `ctx[Context.root]`, `internal/config(fiber, next)`, canonical fiber identity via `entry.fiber?.ctx.fiber`, explicit `fiber.rawConfig` versus `fiber.effectiveConfig`, awaited `entry.fiber.update()` retries, dependent-before-provider teardown ordering, and strict inactive-context service access.

In the Web client runtime, `apps/web/vite.config.ts` defines `'process.platform': '"browser"'` for Cordis 4.2.1 loader code running in browsers, `@deepseek-ai/dsh-client-ui-conversation` observes `sidebarRightTabs` through `internal/service` rather than a mutual `ctx.inject` cycle with `@deepseek-ai/dsh-client-ui-sidebar-right`, `ClientRemoteService` serializes namespace mutations per namespace key instead of a single global queue so cross-namespace teardown cannot deadlock, and client store subscribers capture `sessions` and `projectUiPolicy` handles while active rather than reading context properties during teardown.

Host boot provides `ctx.dshPath` from `@deepseek-ai/dsh-home-paths`, enforces `dsh.bundle.platform` through `assertBundlePlatform`, and routes bundle manifest and compatibility checks through `@deepseek-ai/dsh-package-manifest` and `@deepseek-ai/dsh-bundle-platform`. On the client side, `@deepseek-ai/dsh-client-modules` and `tsdown.client.ts` support registration `provides`, chunk `deps` prefetching, `/plugins/<package>/assets/<path>` streaming with `resolveAsset` hooks, and `<platform>/client` seed aliasing, while retaining CoHarness's `packages/client/runtime`, optional entries, runtime switching, and artifact revisioning. `@deepseek-ai/dsh-client-web` seeds `@tanstack/react-virtual` in `PLATFORM_MODULES`, and parser-preloaded `@deepseek-ai/dsh-client-runtime` exposes `@deepseek-ai/dsh-client-store` through `provides` without introducing a duplicate store package.

The workspace `dsh` package family (`package.json`, `apps/*`, `packages/*/*`) aligns to `0.3.0-rc.4` while keeping `evaluatePluginCompatibility` strict and keeping the CoHarness product release `VERSION` independent, so upstream `0.3.0-rc.4` plugins satisfy exact prerelease `peerDependencies` without exemptions.

The Python SDK macOS runtime carrier targets macOS 15 (`macosx_15_0_arm64` / `macosx_15_0_x86_64`), and the standalone macOS 14 helper build script is removed. `@deepseek-ai/dsh-thread-messaging` keeps `@deepseek-ai/dsh-gateway-runtime` as a type-only optional peer and reads HTTP JSON through `@deepseek-ai/dsh-host-apiproxy` so non-Gateway profiles remain isolated.

## Alternatives considered

**Hardcoding an upstream plugin SHA-256 allowlist or compatibility bypass.** Allowing specific third-party hashes skips structural protocol alignment and fails as soon as upstream publishes a new version; upgrading Cordis and the Host/Client module protocol keeps compatibility general and auditable.

**Adding a standalone `@deepseek-ai/dsh-client-store` shim package.** Creating a separate store package duplicates Zustand/Immer state management and conflicts with CoHarness's sovereignty map (`scripts/upstream-sync.json`, which designates `client/runtime` as the replacement for `client/store`); declaring `provides: { '@deepseek-ai/dsh-client-store': '.' }` on parser-preloaded `@deepseek-ai/dsh-client-runtime` resolves upstream client imports directly against the single live store runtime.

**Retaining macOS 14 carrier support for the Python SDK.** Keeping dual deployment targets requires a dedicated older-OS carrier build path that conflicts with the upgraded Node 24 runtime baseline; raising the floor to macOS 15 aligns build, wheel tagging, and CI verification.

## Consequences

Plugins that still access `fiber.config` expecting validated output, compare `entry.fiber === fiber`, read undeclared properties on plugin contexts without `'prop' in ctx`, or rely on provider disposers running before dependent fibers unload must follow Cordis 4.2.1 semantics. Upstream `0.3.0-rc.4` plugins whose host or client peers exist in CoHarness satisfy `evaluatePluginCompatibility` directly without exemptions and execute against the upgraded runtime, while upstream-only domain packages (`@deepseek-ai/dsh-session-store`, `@deepseek-ai/dsh-client-ui-session`) remain outside CoHarness's domain surface.
