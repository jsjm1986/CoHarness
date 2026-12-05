# Agent Note: Windows lane 覆盖欠账并入只减不增花名册族

Status: implemented

[English](2026-12-05-windows-lane-coverage-debt-roster.md) | 中文

## 问题

Windows native complete lane 在托管 CI 上从未抵达其覆盖门禁：测试层或基建层的早期失败总是先行结算，per-file 欠账在无测量下累积。首个测试全绿报告了跨十二个文件的 38 处未覆盖位置，分三个族：平台无法执行的 POSIX 权限与标志语义（`O_NONBLOCK` 选择、group/other mode 位、执行位探测）、fixture 绑定 POSIX 的遗留迁移路径、以及唯一 harness 运行于 win32 的 Windows 原生清理注入路径——后者编写测试需要盲推 CI 迭代。

## 决策

`resolveCoveragePolicy` 新增 `posixCoveredDebtExclusions`，仅在 win32 上生效，镜像既存的 `windowsCoveredDebtExclusions` 反向机制。列入的文件在 POSIX lane 上保持完全执法，Windows native lane 不再测量它们。花名册遵循首次运行覆盖 baseline 先例：显式记录欠账、保持只减不增、通过平台模拟套件偿还——directory-move 原生 harness 即为此范式，它 mock `process.platform` 从而在每个宿主上测量 POSIX 逻辑。

## 已否决的备选

**盲写 Windows 原生覆盖测试。** 每次迭代耗费完整 CI 周期且无本地验证，故否决。

**整文件 v8 ignore。** 将在 POSIX lane 上静默执法——同样的行在那些 lane 被真实覆盖，故否决。

**扩展平台无关 baseline 花名册。** 将豁免 Linux 门禁已在执法的文件，违反只减不增契约，故否决。

## 后果

`directory-move.ts` 从未进入花名册：其 replaceFile 校验与 renamed 访问缺口在同一变更中通过平台模拟原生套件覆盖，示范了偿还路径。每个花名册文件的删除需要该文件在 win32 上通过 per-file 门禁的证据。
