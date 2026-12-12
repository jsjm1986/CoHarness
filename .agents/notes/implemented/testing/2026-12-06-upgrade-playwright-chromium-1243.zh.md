# Agent Note: 升级 Playwright 至 1.63.0（Chromium 1243）

Status: implemented

[English](2026-12-06-upgrade-playwright-chromium-1243.md) | 中文

## 问题

工作区各包解析到 `playwright@1.62.1` 与 `playwright-core@1.62.1`，内置 `chromium-1234`。在 Linux CI 存在 CPU 争用时，`chromium-1234` 会间歇性丢弃外部链接 `Shift+click` 触发的新标签页默认导航（`microsoft/playwright#42142`，已在 `chromium-1237` 修复）。即使 `apps/web/tests/markdown-inline-code-links.e2e.ts` 包含三次重试循环，PR 的 web 验证仍在连续三次未产生已导航弹窗后失败。

## 决策

将工作区全部 Playwright 使用方（`apps/web`、`benchmarks`、`packages/experimental/inspector` 与 `packages/experimental/browser-use-stagehand-native`）统一固定到 `1.63.0`，升级至 `chromium-1243`（Chromium `153.0.8010.12`）、`firefox-1543` 与 `webkit-2359`，并在 `pnpm-lock.yaml` 中保持单一 `playwright` / `playwright-core` 解析版本。

[Markdown 行内链接场景](../../../../apps/web/tests/markdown-inline-code-links.e2e.ts) 先执行一次 `Shift+click`，再执行会改变对话区域宽度的普通点击。测试在独立浏览器上下文中等待新页面，核对目标网址、SVG 文档、空的 opener 和 referrer。本地服务提供同源文档，打开时无需启动第二个工作区。若等待整个应用的 load 事件，无关子资源的延迟也可能使测试在导航成功后误报窗口没有打开。

同时在 `packages/client/ui-sidebar/src/client/SidebarRoot.tsx` 中为栏框内的 `pointermove` 也解除滚动条静默状态。当侧边栏在已停靠的指针下方挂载时（包括无头 Linux `chromium-1243` 位于左侧栏内的初始 `(0, 0)` 光标），栏内移动不会跨越边界触发 `pointerenter`，导致 `.quietBars` 一直保持到指针移出再移入为止；几何框判定仍排除栏外的固定定位后代元素。

## 考虑过的替代方案

维持 `playwright@1.62.1` 并继续增加 `markdown-inline-code-links.e2e.ts` 的重试次数或超时时间被否决，因为围绕已知浏览器缺陷做重试会掩盖回归，且在持续高负载 runner 上依然失败。

暂不直接跳升至 `playwright@1.65.2`，以将 Chromium、WebKit 与 Firefox 版本跨度降到最小，避免引发 `apps/web/tests/` 无关的 ARIA 快照变动。

## 影响

按 `pnpm-lock.yaml` 哈希索引的 CI 浏览器缓存会在下一次运行时刷新一次，下载 `chromium-1243`、`firefox-1543` 与 `webkit-2359`。本地执行浏览器测试的开发者需运行一次 `pnpm --filter @deepseek-ai/dsh-web-frontend exec playwright install chromium`（运行响应式扫描时另需安装 `webkit` 与 `firefox`）。
