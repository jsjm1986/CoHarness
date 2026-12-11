---
kind: upgrade-guide
description: "Gateway 管理的远程桌面从节点 Gateway 的凭据库解析端点凭据。"
---

# 在 Gateway 节点配置远程桌面托管凭据

[English](guide.md) | 中文

## 变更

Gateway 部署中带 `passwordRef` 的端点从 Gateway 服务账号的凭据库读取引用。原先仅向个人或项目运行时提供该引用的部署，需要在节点 Gateway 上配置它。独立 Web 配置使用自身的凭据库。

## 迁移

1. 在管理端的远程桌面页面查看每台电脑的各个托管端点的 `passwordRef`。
2. 将每个现有引用配置在 Gateway 服务账号的 `$DSH_HOME/.credentials.yaml` 的 `refs` 下。该账号的 Gateway 进程未设置 `DSH_HOME` 时，使用其 `~/.dsh/.credentials.yaml`。
3. 同时启用 Gateway 和运行时的新版本。在已有授权的会话里确认连接并核验桌面画面。
