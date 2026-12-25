# Contributing

English | [中文](CONTRIBUTING.zh.md)

Thank you for your interest in CoHarness! Bug reports, ideas, documentation, translations, plugins, and code are all welcome, in English or Chinese.

## Issues

Report bugs and suggest features in [GitHub Issues](https://github.com/jsjm1986/CoHarness/issues). For security problems, see [SECURITY.md](SECURITY.md).

## Pull requests

1. For a large change, open an issue first to discuss the approach.
2. Fork the repository and create a branch from `master`.
3. Set up your checkout with the [development guide](docs/development.md).
4. Make the change, and update the related tests and documentation.
5. Run `pnpm run typecheck`, `pnpm run lint`, and the affected tests; see the [testing guide](docs/testing.md).
6. Open a pull request against `master` that explains what changed and why.

## Commit and pull-request attribution

Contributors retain ownership of every commit and pull request they open, even when assisted by coding tools. Commit authors, committers, and PR openers must be human GitHub `User` accounts (with `dependabot[bot]` as the sole allowed dependency bot), and commit messages, PR titles, and PR bodies must omit `Co-authored-by:` trailers and automated tool promotion footers (such as `Generated with [...]` links or robot-emoji credits). For genuine human pair-programming, a maintainer may add the `allow-coauthor` PR label so verified human `Co-authored-by: Name <email>` trailers pass CI.

## Plugins

Most new behavior can be a plugin. Start with the [developer documentation](docs/user/develop/basic/index.md).

## License

Contributions are licensed under the [Apache License 2.0](LICENSE).
