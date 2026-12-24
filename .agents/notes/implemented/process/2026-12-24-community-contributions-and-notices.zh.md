# Agent Note: 社区贡献与许可证声明

Status: implemented

[English](2026-12-24-community-contributions-and-notices.md) | 中文

## Problem

仓库许可证是 Apache-2.0，但周边文档描述的仍是上游 DeepSeek Harness。`CONTRIBUTING.md` 写着不接受外部 Pull Request，文档站把读者和编辑入口指向上游仓库，生成的第三方声明写错了项目名。Python wheel 和 SSH helper 压缩包缺少 `NOTICE`，而上游要求随每份副本保留的 MIT 声明就在其中。

## Decision

- CoHarness 接受任何人的 Pull Request。贡献按许可证第 5 条采用 Apache-2.0，不需要贡献者协议。
- CoHarness 的代码及其修改采用 Apache-2.0。`NOTICE` 保存所含软件的声明。Python wheel 和 SSH helper 压缩包包含 `LICENSE` 与 `NOTICE`，wheel 校验会拒绝缺少它们的产物。
- 面向读者的链接、文档站标识和 Python 项目元数据使用 CoHarness。README 和贡献指南把 CoHarness 作为独立项目介绍，不叙述来源；必需的归属声明只放在 `NOTICE` 中。
- `SECURITY.md` 把漏洞报告引向私下渠道。

## Alternatives considered

**把上游贡献说明作为引用保留。** 未采用：读者会把拒绝 Pull Request 当成本仓库的政策。

**把上游代码只标为 Apache-2.0。** 未采用：MIT 许可证要求副本和实质性部分保留其声明。

**修改每个包清单中的 `repository.url`。** 暂缓：约束门禁要求上游地址，约 400 份清单会在每次上游同步时冲突，而本仓库并不发布这些 npm 包名。

## Consequences

贡献者只看文档就能参与，不需要了解上游政策。涉及这些文档的上游同步必须保留 CoHarness 文本。npm 包声明了 Apache-2.0，但没有携带许可证文件，因此从本仓库发布前，必须先为每个 tarball 加入 `LICENSE` 和 `NOTICE`。
