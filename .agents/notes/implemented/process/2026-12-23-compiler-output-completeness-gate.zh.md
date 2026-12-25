# Agent Note: 编译产物完整性门禁

Status: implemented

[English](2026-12-23-compiler-output-completeness-gate.md) | 中文

## Problem

增量 TypeScript 构建器信任自身的 buildinfo，从不核对先前产出的文件是否仍在磁盘上。在构建器不知情时被移除的产出——部分清理、手动删除、被中断的并发写入——永远不会被重新产出，因为构建器认为项目已是最新。源码平面的门禁看不到这个缺陷，因为它们经 tsconfig `paths` 把工作区导入解析到 `src`；release Runtime 指纹也看不到，因为它忠实地对现存清单求哈希：从这种工作区 staging 出的 release 会通过对同一缺陷清单的逐字节核验，直到生产环境的模块解析才失败。在 `coharness-20261223-unified-r8` 滚动升级中，`packages/attachment/userdoc-local/lib/types/directory-move.js` 正是以这种方式静默丢失的——此前两个 release 也存在同一缺陷——而 `pg:deploy` 的模块链只在 staging 出的 release 内崩溃。

## Decision

[scripts/build-artifacts.ts](../../../../scripts/build-artifacts.ts) 中的 `assertCompleteCompilerOutputs` 仅从项目引用图推导期望产物清单——对每个解析出的项目运行 `ts.getOutputFileNames`——当任一声明产物缺失或输出目录中残存过期产物时失败关闭，并列出违规路径。`createBuildArtifactManifest` 共享同一断言，[scripts/build-production.ts](../../../../scripts/build-production.ts) 在 `verifyArtifacts` 内运行它，因此完整生产构建和裸 `--verify-only` 都会拒绝静默缺陷的工作区，无论构建以何种方式产生——包括内存受限主机上用增量 `tsc -b` 替代文档记载的 `--force-emit` 车道的手工串行构建链。

## Alternatives considered

**依赖 `build:production` 的 `--force-emit`。** 文档记载的车道确实重新产出每个项目，但没有任何机制强制实际使用的就是该车道；内存受限主机会用增量编译手工串行化构建。验证不能信任构建方式。

**修复而非失败。** 验证步骤本可以触发重新产出，但会修改目录树的验证器会掩盖缺陷的复发率，并扩大一个必须保持只读的检查面。

## Consequences

每次验证运行额外支付一次项目图解析，在指纹遍历旁仅数秒。产物确实偏离的工作区必须清理后重建，而这本来就已是唯一正确的恢复方式。
