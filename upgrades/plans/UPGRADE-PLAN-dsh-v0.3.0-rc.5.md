# CoHarness 对齐 dsh-v0.3.0-rc.5

2026-12-24 在 master 提交 `813a865ec9` 上完成[上游 rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.5) 的增量适配。[增量清单](../manifests/UPGRADE-MANIFEST-dsh-v0.3.0-rc.5.json)记录上游提交、文件范围和本地取舍。

## 增量与兼容性

从 `dsh-v0.3.0-rc.4` 到 `dsh-v0.3.0-rc.5` 共有 7 个提交，含 2 个合并提交。472 个改动文件中，450 个包清单只变更上游版本号；CoHarness 保留自己的版本、依赖和 Node 支持范围。其余 22 个文件涉及 pwsh 工具、终端卡片、会话回放和实验性 webworker 预览设施。

- 模型仍须提供 `description` 和 `command`；pwsh 执行时接受省略说明的有效命令，与 Bash 行为齐平。空白说明、错误类型、无效命令和不符合提权规则的参数仍会被拒绝。省略说明的 pwsh 调用结束后，客户端与 Bash 一致地用结果记录的绝对工作目录识别单次执行。
- 前台命令超时转入后台作业后，其结果文本不含退出状态；终端卡片不再把仍在运行中的输出渲染为已完成进程。本地渲染器在标记行后追加作业交接指导文本，与上游裸标记形态不同，因此识别逻辑同时接受两种结尾并拒绝标记后接续普通输出的偶然文本。
- 上游新增的第 4 代会话回放 `pwsh-omitted-description` 与本地读取器不兼容：本地 v4 准入沿用 v3 结构规则，要求 system/message 携带 plugin 来源，而本地既有回放均为第 7 代分节格式。按回放目录规则该场景须由属主以当前格式重新录制而非手工翻译，故本次不引入该回放，省略说明路径由 79 项 pwsh 单元/集成测试和 69 项终端卡片测试覆盖。
- 上游为 webworker 预览陈列与 `preview-boot.e2e.ts` 新增的用例属于其实验性 `webworker-runtime` 包与预览引导设施；两者在 CoHarness 树内均不存在，本次拒绝引入。

## 本地验证与放行

Node 24 下 pwsh 五个测试文件 110 项、终端卡片 69 项全部通过；oxlint 对全部改动文件零错误零警告；verify-translation-pairing、verify-export-jsdoc、verify-doc-budgets 通过。`build:production` 完整构建与 `--verify-only` 产物核验通过。本次适配随 r10 集群发布接受三平台运行验收。
