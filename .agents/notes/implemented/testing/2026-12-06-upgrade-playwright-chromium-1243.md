# Agent Note: Upgrade Playwright to 1.63.0 (Chromium 1243)

Status: implemented

English | [中文](2026-12-06-upgrade-playwright-chromium-1243.zh.md)

## Problem

Workspace packages resolved `playwright@1.62.1` and `playwright-core@1.62.1`, which ship `chromium-1234`. Under Linux CI CPU contention, `chromium-1234` intermittently drops the default new-tab navigation triggered by `Shift+click` on an external link (`microsoft/playwright#42142`, fixed in `chromium-1237`). Even with a three-attempt retry loop in `apps/web/tests/markdown-inline-code-links.e2e.ts`, pull request web verification failed when all three attempts produced no navigated popup.

## Decision

Pin all workspace Playwright consumers (`apps/web`, `benchmarks`, `packages/experimental/inspector`, and `packages/experimental/browser-use-stagehand-native`) to `1.63.0`, which ships `chromium-1243` (Chromium `153.0.8010.12`), `firefox-1543`, and `webkit-2359` while keeping a single resolved `playwright` and `playwright-core` version in `pnpm-lock.yaml`.

The [inline Markdown link scenario](../../../../apps/web/tests/markdown-inline-code-links.e2e.ts) sends one `Shift+click` before the ordinary click can resize the conversation. It waits for a new page in the isolated browser context and checks the target URL, SVG document, absent opener and empty referrer. The local server supplies a same-origin document that requires no second workspace. Waiting for the application load event would include unrelated subresources and could report a missing popup after navigation succeeded.

Also reveal sidebar scrollbars on `pointermove` inside the column bounding box in `packages/client/ui-sidebar/src/client/SidebarRoot.tsx`. When the column mounts under an already-parked pointer (including headless Linux `chromium-1243`'s initial `(0, 0)` cursor inside the left-docked column), movement inside the column never crosses the boundary to fire `pointerenter`, leaving `.quietBars` stuck on until the pointer exits and re-enters; checking the column box still excludes fixed-position descendants outside the column.

## Alternatives considered

Keeping `playwright@1.62.1` and raising the retry count or timeout in `markdown-inline-code-links.e2e.ts` was rejected because retrying a known browser bug hides regressions and still fails under sustained runner load.

Jumping directly to `playwright@1.65.2` was deferred to keep the Chromium, WebKit, and Firefox revision delta minimal and avoid unrelated ARIA snapshot churn across `apps/web/tests/`.

## Consequences

CI browser caches keyed by `pnpm-lock.yaml` refresh once on the next run to fetch `chromium-1243`, `firefox-1543`, and `webkit-2359`. Local developers running web browser tests once execute `pnpm --filter @deepseek-ai/dsh-web-frontend exec playwright install chromium` (plus `webkit` and `firefox` for responsive sweeps).
