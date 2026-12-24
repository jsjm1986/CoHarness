<!-- 感谢贡献！中文或英文均可。 / Thank you for contributing! Chinese or English. -->

关联 Issue / Related issue：

<details>
<summary>变更与验证 / Change and verification</summary>

- 问题 / Problem：
- 变更 / Change：
- 运行过的检查 / Checks run：

</details>

<details>
<summary>维护者：变更轨道 / Maintainers: change track</summary>

- [ ] 产品轨道：CoHarness 新功能或修复（Cordis capability seam / 业务 owner）
- [ ] 同步轨道：同步外部代码的确切 tag/commit

如果选择产品轨道：

- capability owner 与 Cordis Service Definition / Provider / Consumer：
- 生命周期、权限、Session/wire 或模型可见影响：
- Agent Note、README/JSDoc、snapshot 和 invariant：

如果选择同步轨道：

- 基线与目标：
- 升级 plan / manifest / alignment matrix：
- 破坏性 API、wire、Session 或迁移影响：
- 与 CoHarness 业务等价实现或保留边界：
- 完整 diff / release notes / package / generated / vendor / native 审查证据：
- 本次特有的分类或未标准化决定：

</details>

<details>
<summary>维护者：合并前检查清单 / Maintainers: pre-merge checklist</summary>

- [ ] 已基于最新 `master`，并确认 PR base、head 与依赖 PR 的 exact SHA。
- [ ] 已运行与变更范围匹配的 focused tests、typecheck、lint/build 和必要的打包或运行时 smoke。
- [ ] 源码变更仍满足 changed-source coverage；模型可见行为已通过 keyless snapshot/replay。
- [ ] 已区分 blocking、baseline-observation 与 environment-observation；没有用平台红灯掩盖代码失败。
- [ ] snapshot 仅在显式 record workflow 中使用密钥；普通 PR 不重录 fixture。
- [ ] stacked PR 已按 parent → child merge-forward；独立 PR 不手工猜测依赖关系。
- [ ] 涉及发布或部署时，已验证 release manifest、实例 readiness、回滚路径和公网入口。

</details>
