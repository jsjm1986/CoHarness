---
kind: upgrade-guide
description: "SSH helper 清理保留失败归属，并支持有确认结果的 close 重试。"
---

# 保留 SSH helper 清理归属直到确认完成

[English](guide.md) | 中文

## 变更

SSH helper 关闭会等待当前清理尝试，并保留失败的端点和目录清理供重试。此前，重叠或重复关闭可能在仍有资源时报告完成，进程清理失败也可能释放其 provider 和私有现场。

关闭开始后仍拒绝普通操作。后续 close 请求可以重试临时清理故障，但不会重放进程效果。原始进程直接结果保留现有的有界缓存语义。

## 迁移

1. 按 [SSH 协议 4 迁移指南](../ssh-path-metadata-protocol/guide.zh.md) 重建并安装匹配的辅助程序发行包。
2. 清理失败表示归属尚未确认，只重试支持的 close 操作，不要重试结果不确定的进程启动或修改。
3. 验证并发归属关闭调用会等待、临时清理失败仍可见，且资源只在原生进程退出后完成结算。参见 [SSH 参考](../../../../packages/ssh/ssh/README.zh.md)。
