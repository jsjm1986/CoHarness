# Agent Note: 在 Intel macOS 上注入 SEA 时保持代码位置不变

Status: implemented

[English](2026-12-13-intel-sea-header-space.md) | 中文

## 问题

Node 24.24.0 官方 Intel 二进制的 Mach-O 文件头仅剩 112 字节。添加单文件应用（SEA）的段和节需要 152 字节。移动代码以扩展文件头会破坏线程局部存储初始化，SDK 无法启动。

## 决策

在 macOS 上为 Intel 产物注入 SEA 前，`@yao-pkg/pkg` 的 pnpm 补丁用 `vtool` 检查输出副本。未签名的副本还需要为最终签名命令保留 16 字节。可用空间不足 168 字节时，Apple 工具会移除副本的原签名、UUID 和源码版本。再次测量后空间仍不足就停止构建。SDK 构建会验证成品签名。

## 考虑过的替代方案

固定较旧的 Node 补丁版本会推迟安全更新。修改下载文件会改变后续构建已校验的输入。

## 影响

Intel 构建需要 Apple 命令行工具。文件头布局改变时，打包过程可能停止并给出明确诊断。原生 SDK 和安装后的 wheel 冒烟测试继续验证最终可执行文件。
