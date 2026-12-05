---
kind: upgrade-guide
description: "SSH 连接要求协议 4 的辅助程序，以合并路径元数据检查。"
---

# 将已安装的 SSH 辅助程序升级到协议 4

[English](guide.md) | 中文

## 变更

`dsh-ssh` 从协议 3 升级到协议 4。SSH 文件系统提供方在一个请求中检查已授权路径的各个组件和目标元数据。即使已安装入口的摘要仍与 `helperHash` 一致，连接到协议 3 的辅助程序也会在启动时失败。

## 迁移

1. 更新本地 SSH 软件包，在所有已配置目标上安装匹配的[辅助程序归档包或脚本发行包](../../../../packages/ssh/ssh/README.zh.md)。
2. 将 `helper` 设为已安装的入口，并将 `helperHash` 设为其小写 SHA-256 摘要。如果脚本安装使用外部 PTC 引导程序，且该程序发生变化，请成对更新 `launch.bootstrapPath` 和 `launch.bootstrapHash`。
3. 打开一个新的 SSH 会话并预览其工作区文件，验证握手和元数据请求。

Windows 客户端需要安装支持协商回环 TCP 流的协议 4 辅助程序，并更新对应摘要。较早的协议 4 辅助程序仍可通过 Unix 套接字为 Linux 和 macOS 客户端服务。Windows 客户端需要密钥认证，服务端需允许回环 TCP 转发。
