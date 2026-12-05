---
kind: upgrade-guide
description: 使用共享账号的 Linux 项目 Runtime 需要宿主机安装 PID 命名空间监督程序。
---

# 安装 Linux 项目监督程序

[English](guide.md) | 中文

## 变更

systemd 项目和 Steward 单元保留原 Unix 账号，在私有 PID 和 IPC 命名空间运行，并独立挂载 `/dev/shm`。启动指纹包含宿主机安装的监督程序。

## 迁移

1. 在每台 systemd 电脑上按照[部署手册](../../../../gateway/deploy/README.zh.md#install)从匹配的发布安装静态可执行文件。文件及各级路径由 root 所有。采用其他可见安装位置时设置 `HGW_SYSTEMD_PROJECT_SUPERVISOR`。
2. 激活前排空该电脑上的项目和 Steward 单元，核对现有停机回执与保留代次。保留已配置的共享账号和文件属主。
3. 在升级后的 Gateway 启动项目。核对新代次、独立 IPC 和共享内存及项目挂载可见性，并通过演练重启确认签名停机回执。
