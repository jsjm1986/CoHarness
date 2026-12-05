---
kind: upgrade-guide
description: "受管 Host 的文件预览要求提供会话 ID 和工作区文件路径。"
---

# 受管 Host 文件预览请求

[English](guide.md) | 中文

## 变更

受管 `GET /api/file` 和 `HEAD /api/file` 路由现在要求提供会话 ID。调用方须有该会话的读取权限，请求的媒体文件须属于它的工作区。此项变更影响为 Gateway 受管 Host 构造预览 URL 的集成。内置 Web 客户端会提供会话 ID。

远端扩展现在在使用该策略的 Cordis 组成中注册会话路由策略。

## 迁移

1. 将原会话 ID 作为 `sessionId` 添加到每次预览请求。将工作区文件的绝对路径作为已有的 `path` 参数。将两项值编码为 URL 查询参数。
2. 通过会话使用的同一 Runtime 连接发送请求。以可读取该会话的成员身份验证 `HEAD` 返回媒体头部，且 `GET` 能加载预览。
3. 扩展调用 `registerRemoteSessionPolicy` 时，须将插件 Context 作为第一个参数。在路由该端点的每个 Host 或 Client 组成中注册策略，并检查卸载插件后该注册已经撤下。
