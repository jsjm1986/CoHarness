# Agent Note: 提交与 Pull Request 纯真人署名门禁

Status: implemented

[English](2026-12-25-human-only-attribution-gate.md) | 中文

## 问题

AI 编程助手默认会在提交说明和 Pull Request 正文中注入 `Co-authored-by:` 尾标、机器人账号、厂商 `noreply@` 邮箱以及 `Generated with [...]` 推广尾注。如果不加约束，这些尾标会污染 Git 提交历史和 GitHub 贡献者列表，让第三方工具品牌取代实际负责改动的真人贡献者。由于 `master` 采用由 `PR_TITLE` 和 `PR_BODY` 组装的 Squash 合并，CI 跑完后向 PR 正文补充的尾标或尾注同样可能渗入 `master`。

## 决策

仓库采用三层防护落地纯真人署名，且不依赖维护 AI 厂商黑名单：

1. **工具源头静音：** 将 `.claude/settings.json` 纳入仓库跟踪并将 `attribution.commit` 与 `attribution.pr` 设为空字符串；`.gitignore` 改为忽略用于本地私有覆盖的 `.claude/settings.local.json`。
2. **本地提交钩子：** `lefthook.yml` 在 `commit-msg` 阶段运行 `scripts/verify-human-attribution.ts --commit-msg {1}`，在提交写入前拒绝机器人或自动化邮箱、`Co-authored-by:` 尾标（除非设置 `DSH_ALLOW_HUMAN_COAUTHOR=1` 且通过真人邮箱校验）以及通用推广尾注。
3. **CI 强制门禁：** `scripts/verify-human-attribution.ts --pr` 无条件运行在 `.github/workflows/ci.yml`（`pr-scope` 作业，直连 `all checks passed`）以及 `.github/workflows/pr-attribution.yml`（覆盖 `opened`、`edited`、`synchronize`、`reopened`、`labeled`、`unlabeled` 事件）。`master` 分支保护开启 `enforce_admins: true`，且 Squash 默认仅使用 `PR_TITLE` 与 `PR_BODY`。

校验依赖四条结构化规则而非厂商名称清单：通过 GitHub API 要求账号 `type === "User"`，仅显式放行 `dependabot[bot]`；拒绝 `[bot]`、非 GitHub 个人隐私地址（`@users.noreply.github.com` 与 GitHub `web-flow` 提交者除外）的第三方 `noreply@` 及 bot/agent 服务邮箱；默认禁止提交说明与 PR 正文中的 `Co-authored-by:`，仅当维护者添加 `allow-coauthor` 标签且共同作者邮箱通过真人结构校验时放行；拒绝 Markdown 代码块之外的机器人图标署名、带链接的 `Generated with [...](url)` 尾注、首字母大写的工具署名、中文自动生成尾注及推广徽章。

## 考虑过的备选方案

**维护 AI 工具名称和域名的穷举黑名单。** 放弃：新编程代理层出不穷，静态厂商清单必然滞后于新工具，也容易误伤正常技术描述。

**仅依赖 GitHub 仓库原生 Ruleset（`commit_message_pattern`）。** 放弃：GitHub 将 `commit_message_pattern` 与邮箱元数据 Ruleset 限制在 GitHub Enterprise 套餐（非 Enterprise 的公开仓返回 HTTP 422），且 Ruleset 无法检查 PR 标题、PR 正文以及 REST API 返回的 GitHub 账号 `type`。

**放行任意 `Co-authored-by:` 尾标，仅过滤已知机器人邮箱。** 放弃：部分工具会使用看似普通的自定义域名或未关联邮箱；要求维护者手动加 `allow-coauthor` 标签可以让真人结对编程显式可控，同时继续拦截自动化邮箱。

## 影响

所有 PR 的提交、标题与正文（含 CI 通过后的二次编辑）在合入前都会经过校验，同时官方 `dependabot[bot]` 依赖更新不受影响。本地 `commit-msg` 会在推送前拦截误带尾标；真人结对编程的 PR 由维护者添加 `allow-coauthor` 标签即可放行。
