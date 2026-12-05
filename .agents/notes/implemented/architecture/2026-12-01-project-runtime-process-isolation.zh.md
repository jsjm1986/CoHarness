# Agent Note: 在共享账号内隔离 Linux 项目 Runtime 进程

Status: implemented

[English](2026-12-01-project-runtime-process-isolation.md) | 中文

## 问题

Linux 项目共享账号保留已有工作区的权限与属主。挂载命名空间可遮蔽相邻工作区，同 UID 进程仍共享宿主 PID 命名空间。Runtime 还需要保留停机签名检查点和现有 systemd 重启与代次追踪。

## 决策

systemd 以现有 Runtime UID 启动静态链接的宿主机监督程序。仅在建立命名空间期间使用 `CAP_SYS_ADMIN` 和 `CAP_SETPCAP`。建立 PID、挂载及 IPC 命名空间并挂载私有 `/proc` 和 `/dev/shm` 后，两层监督进程都清空 capabilities。System V IPC 和 POSIX 共享内存各自由不同的内核机制隔离。命名空间的 PID 1 转发信号给 Runtime，回收后代，并等待 Runtime 退出。宿主监督进程等待命名空间退出，把子进程的退出码或信号原样报告给 systemd。Runtime 继承 systemd 凭据文件、工作目录、挂载与资源限制。

可执行文件及各级路径由 root 所有。程序参与项目启动指纹计算，包括 Steward。以保留停机码结束的已屏蔽单元可能被标为失败，同时已没有进程。Gateway 分开判断进程状态和现有签名持久化回执。

## 已考虑的备选方案

**每个项目使用独立 Unix 账号。** 已有属主、共享组和导入工作区都要随进程方案迁移。

**以通用命名空间包装器作为单元主进程。** 在 systemd 255 上，包装器未能在现有 mixed 模式的停止期限内把信号传给 Runtime 并完成检查点。

## 影响

初次滚动须排空仍共享宿主 PID 命名空间的项目和 Steward 单元。更换监督程序后需要新的项目代次。个人 systemd 单元沿用直接启动和独立账号。
