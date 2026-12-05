---
kind: upgrade-guide
description: 项目 Client 检查将清单与答复绑定到已认证事件流。
---

# 重连项目检查客户端

[English](guide.md) | 中文

## 变更

项目检查读取已验证执行成员的存活 Client 清单。每条事件流接收自己的 `@deepseek-ai/cordis/inspect-connection` 通知。

## 迁移

1. 一起升级受管 Host 和 Client，并刷新项目页面。
2. 自定义 Client 等待通知，将其中的 `connectionId` 传给 `syncInspectManifest` 和 `resolveInspectQuery`。断开时丢弃旧标识，在收到下一条通知后重新发布清单。
