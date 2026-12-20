# Agent Note: 内置 external-plugin Agent 预设

Status: implemented

[English](2026-12-20-shipped-external-plugin-preset.md) | 中文

## 问题

Harness 插件已经可以在 `127.0.0.1` 上监听，并通过临时或运维托管隧道让外部访问者或系统触发运行时能力。但正确地做出来代价极高：quick tunnel 是一个启动可能被打断、stderr 必须持续排空的子进程；固定端口不能让 HMR 重挂载撞上 `EADDRINUSE`；访问者认证从不等于模型或工具执行授权；网关托管 Runtime 会拒绝未盖章的根会话；存活 Agent 实例对首个 `request/header` 有路由粘性；慢任务必须在重载后恢复且不能编造替代答案；常驻入口下空闲回收控制器还可能回收 Runtime。这些失败模式在一条 happy-path 演示里全都不可见。

## 决定

`apps/cli/config/agent-presets/external-plugin/` 在 `standard`、`ptc`、`minimal`、`cordis` 旁边内置 external-plugin 预设（`对外服务开发模式`，`order: 5`）。它复用创造模式预设的组装，并把插件创作与对外服务插件运行拆开：`editing-cordis-compositions` 与 `cordis-plugin-development` 保持既有归属，新增的 `external-plugin-dev` 技能是一张渐进式路由表，按需进入七篇参考（`pattern`、`tunnel`、`auth`、`forms`、`session-trigger`、`async-jobs`、`verify`）以及零依赖的 `templates/external-plugin/` 骨架。每个渲染后的技能正文即使在深安装路径下也低于 8192 码点的裁剪阈值，`apps/cli/tests/creator-skills.spec.ts` 会用真实与深层根目录渲染全部五个技能，校验每个引用路径、模板清单、patch、locale、图标以及 `readPluginMeta` 元数据。

预设记录了无法从单个可用样例推断出来的决策：

- **部署形态按检测分支，不靠假设。** `ctx.get('executionAuthority')` 在独立根会话与网关委派子会话路径（`meta.parentSession`、`setup` 内 `authority.inherit`、每次发送重新 `capture` 并携带 `gatewayExecutionScope`）之间选择，因此同一个生成的插件在独立 DSH 与 CoHarness 上都能工作。
- **隧道模式是用户选择且有安全默认。** 没有域名或运维入口的用户默认使用 `cloudflared` quick tunnel；插件按 `DSH_CLOUDFLARED`、`HGW_CLOUDFLARED`、网关状态目录、`PATH` 与平台常见位置探测已安装的二进制，绝不下载，遇到 Cloudflare `429` 快速失败，并在子进程启动后意外退出时清除过期的 `publicUrl`。
- **生命周期归属是同步的。** 模板在第一个 `await` 之前注册唯一的 `ctx.effect`，卸载时中止启动，静默等待 HTTP 服务与隧道子进程完全退出，删除状态文件，并用 `error` 监听绑定固定端口，使重挂载干净拒绝而不是崩溃。
- **模型回合使用能满足需求的最低执行级别**，并采用三层钉选（会话 id/modelKey 轮换、认领存活实例前核对钉选、持久化 `model/selection`），因为存活实例后续的请求会从其首个落盘的 `request/header` 派生路由种子配置。
- **慢工作是持久化的 FIFO 任务**，具备原子状态写入、提交/轮询/重试链接、中断恢复，且绝不编造本地替代结论；只有常驻入口确实需要时才通过 `runtime/idle-release-check` 否决空闲回收。

网关 peer-backup 恢复配置通过 `gateway/src/peer-backup-execution.ts` 的 `presetFiles` 信任该预设组装，预设的 Windows PowerShell 行也加入 `apps/cli/tests/windows-shell.spec.ts` 的平台 shell 门控矩阵。

仅有组装并不等于内置预设完整，因为 Web 端内置 id 的显示文案归产品所有，而不是读自 `preset.yml`。`packages/preset/agent-preset-registry/src/display.ts` 在 `BUILT_IN_KEYS` 中把 `external-plugin` 映射到 `presetExternalPluginName`/`presetExternalPluginDescription`；`packages/client/ui-agent-preset/src/client/locales.ts` 携带中英文选择器文案和选择器偏好枚举；`guide-locales.ts` 与 `PresetGuideDialog.tsx` 携带编排过的双语模式指南——与每个既有内置预设同一表层。`apps/web/tests/snapshots/agent-preset-selection/` 与 `agent-preset-authoring/` 下的免密 golden 通过 `DSH_SNAPSHOT=refresh` 刷新，因为选择器菜单和管理分区都会枚举预设名单。

## 考虑过的替代方案

**扩展 `cordis` 预设。** 对外服务插件的面比预设/插件创作更窄：让一个模式同时覆盖两者，会把隧道、授权和任务规则埋进一个读者常常用不到的技能里，还会把每个创造模式会话顶过裁剪阈值。

**只提供一个模板插件。** 可复制的 `index.js` 无法解释独立部署何时适用授权、为什么 `authority.stamp` 会在插件 HTTP 处理器里抛错、或存活实例为何能在创建它的插件 fiber 之外存活下来；正是这些 prose 参考防止模板被悄悄削弱。

**按用户安装预设。** `$DSH_HOME/.agent-presets` 下的用户根只能覆盖安装它的账号，还会与内置副本重复；做成内置预设能让预设列表、peer-backup 恢复以及每个新账号保持一致。

## 后果

任何账号的新会话无需安装即可选择「对外服务开发模式」。预设列表会动态重读内置根目录，现有 Runtime 会在下次刷新预设列表时看到它；已在运行的会话保持原有组装。修改预设意味着修改仓库里的内置副本而不是用户目录，peer-backup 恢复审计也会把它的组装视为可信部署输入。复制后的模板 README 是面向中文最终用户的有效载荷，已在 translation-pairing 清单中登记为定向排除，而不是补齐双语对应文件。
