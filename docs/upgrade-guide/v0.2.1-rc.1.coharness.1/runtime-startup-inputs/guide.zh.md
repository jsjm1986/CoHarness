---
kind: upgrade-guide
description: Runtime 从启动环境获取监督进程设置，并要求 systemd 凭据源路径符合执行器规则。
---
# 运行时启动输入

[English](guide.md) | 中文

## 变更

CLI、ACP Demo 和 JSON-RPC Demo 拒绝从发现的 `.env` 文件读取 `HGW_*`、`CREDENTIALS_DIRECTORY`、`COMSPEC`、`ZDOTDIR` 和 `npm_config_registry` 等启动选项。JSON-RPC Demo 的 `DSH_CORDIS_CONFIG` 也必须由启动器提供。DEEPSEEK_API_KEY 等普通工作区凭据继续沿用原有优先级。Linux 上的 Gateway 在启动 Runtime 前验证 systemd 路径。挂载路径的内部空格和字面百分号得以保留。systemd 255 执行器要求凭据源路径不含空格或反斜杠。

## 迁移

1. 将受影响的设置从工作区或 Harness home 的 .env 移到启动 CLI 或 Demo 的环境中。再次启动同一个 profile 并检查正常的就绪输出。
2. 在 systemd 宿主机上，Gateway 凭据源目录须避开空格和反斜杠。挂载路径可以包含内部空格，目录名须避开引号、反斜杠、尾随空格和控制字符。重启受影响的 Runtime，并核实它可以读取分配的工作目录和策略文件。
