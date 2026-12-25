# 贡献

[English](CONTRIBUTING.md) | 中文

感谢你关注 CoHarness！欢迎提交问题、想法、文档、翻译、插件和代码，中文或英文均可。

## Issue

在 [GitHub Issues](https://github.com/jsjm1986/CoHarness/issues) 报告 bug 或提出功能建议。安全问题见[安全策略](SECURITY.md)。

## Pull Request

1. 较大的改动请先开 Issue 讨论方案。
2. Fork 本仓库，并从 `master` 创建分支。
3. 按[开发指南](docs/development.zh.md)准备开发环境。
4. 完成改动，并更新相关测试和文档。
5. 运行 `pnpm run typecheck`、`pnpm run lint` 和受影响的测试，见[测试指南](docs/testing.zh.md)。
6. 向 `master` 提交 Pull Request，说明改了什么、为什么改。

## 提交与 Pull Request 署名规范

即使开发过程中借助了编程工具，提交记录与 Pull Request 的署名权仍完全归属提交者本人。提交作者、提交者与 PR 发起者须为真人 GitHub `User` 账号（仅放行官方依赖更新机器人 `dependabot[bot]`），提交说明、PR 标题和正文中不得包含 `Co-authored-by:` 尾标或自动生成的工具推广尾注（例如 `Generated with [...]` 链接或机器人图标署名）。若属于真实的真人结对开发，维护者可为 PR 添加 `allow-coauthor` 标签，使通过真人邮箱校验的 `Co-authored-by: Name <email>` 尾标通过 CI。

## 插件

大多数新行为都可以做成插件，从[开发者文档](docs/user/develop/basic/index.zh.md)开始。

## 许可证

贡献采用 [Apache License 2.0](LICENSE) 许可证。
