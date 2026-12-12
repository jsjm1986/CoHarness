---
description: "为 Linux 进程隔离、POSIX 锁与目录句柄提供预编译系统原语。"
kind: "package-library"
---
# @deepseek-ai/node-addon-system

[English](README.md) | 中文

## Summary

使用 Linux `landlock-run` 可执行文件限制子进程，通过 `./flock` 获取 POSIX 写锁，或通过 `./directory` 在异步读取和创建期间保留目录对象。平台包包含预编译二进制；消费方安装时不会构建原生代码。授权、隔离策略和会话生命周期仍由调用方负责。

## Table of Contents

- [使用](#use)
- [支持范围](#support)
- [开发](#development)

## Use

`@deepseek-ai/node-addon-system/landlock-run` 为 Landlock 导出 `launcherPath`、`probe` 和 `grantArgs`。其可执行文件名、参数和失败语义由 [CLI 约定](docs/cli-contract.md) 定义。

[flock 行为约定](docs/flock-contract.md) 将描述符、进程和咨询式锁语义对应到独立原生测试。

`@deepseek-ai/node-addon-system/flock` 导出 `tryLockExclusive(fd): Promise<void>`。在调用完成前保持描述符打开。获取操作使用非阻塞独占 flock；发生竞争时，返回的 Promise 会以 `EAGAIN` 或 `EWOULDBLOCK` 拒绝，关闭该打开文件描述的最后一个描述符即释放锁。参见[入口 README](packages/entry/README.zh.md)。

原生目录错误无论是否带路径，都使用 Node 的负 errno。`@deepseek-ai/node-addon-system/directory` 导出 `DirectoryHandle`，用于相对描述符的遍历、有界读取和子目录创建。锁操作或目录句柄加载原生模块后，`readDirectoryFileMetadata` 可在一次工作线程调用中返回全部名称与指定普通文件的 stat 字段。参见[目录行为约定](docs/directory-contract.md)。

导入入口不会加载 addon。Landlock 可执行文件缺失时探测为不可用。原生绑定缺失时，获取锁和创建目录句柄会被拒绝。

## Support

Linux x64/arm64 包包含静态 Landlock 可执行文件，以及分别用于 glibc/musl 的 `system.node` 文件。macOS x64/arm64 包仅包含 `system.node`。Landlock 还需要支持强制执行的 Linux 内核；Windows 使用 Harness 既有锁实现。[支持矩阵](docs/support-matrix.md) 指定构建者与验证负责人。

## Development

在本目录运行 `pnpm build:ts` 构建入口、`pnpm build:native` 构建当前宿主声明的原生产物、`pnpm build:test-oracle` 构建独立的 flock 系统调用 fixture（测试前置数据）。随后用 `pnpm test` 验证入口、锁、目录归属、打包及可用的内核行为。Linux 完整构建需要 musl-gcc；macOS 使用 cc。根目录 `pnpm run build:native-system` 只构建源码测试所需的当前宿主 addon。

原生打包脚本先在暂存目录校验所有平台产物，再替换现有二进制文件。替换失败时按相反顺序恢复先前移动的文件。如果恢复也失败，脚本会报告保留的暂存目录，供人工恢复。版本脚本使用仓库已有的 SemVer 依赖。更新或验证失败时会还原原始清单和根锁文件。

[架构](docs/architecture.md)、[打包](docs/packaging.md)和[发布流程](docs/release.md)分别负责实现与发布细节。

### Dev Note

无。
