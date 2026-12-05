# Agent Note: 用 Windows PowerShell 行编辑器判断输入就绪

Status: implemented

[English](2026-12-01-windows-pty-readiness.md) | 中文

## 问题

Windows 控制台可以向 shell 进程树发送信号。只检查提示符或重绘，无法判断顶层 PowerShell 编辑器是否在接收输入。

## 决策

ConPTY 信号使用控制台和根进程树。Windows 前台检查报告未知。PowerShell 后端在顶层 PSReadLine 函数中记录进入和命令受理，每次进入分配当前 shell 内的序号。先前命令受理后，行编辑器进入新的读取，发送操作才可报告 `stdin_read`。

## 备选方案

**以控制台根进程作为前台证据。** 运行命令和下一次等待输入期间，根进程的身份相同。

## 影响

没有 PSReadLine 的 shell 通过已安装的提示符确认启动，后续发送使用静默和超时档。

## 证据

Windows PowerShell 5.1 夹具使用真实 `BashTerminalBackend`、node-pty 捆绑的 ConPTY 和提供方的进程检查器。它调整终端尺寸，经 `Read-Host` 等待并提交答复，再确认返回编辑器。普通 PowerShell 后台 Job 保留下一条命令的可用性。提示符重绘、先前的序号和另一 shell 的序号无法证明新的等待。
