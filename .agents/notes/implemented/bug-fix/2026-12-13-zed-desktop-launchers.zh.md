# Agent Note: Linux 上的 Zed 桌面入口

Status: implemented

[English](2026-12-13-zed-desktop-launchers.md) | 中文

## 问题

Flatpak 桌面入口用固定参数指明 Zed。单独的可执行文件只能标识包装器。

## 决策

识别直接启动 Zed 的入口和 dev.zed.Zed 的有限几种 Flatpak 启动参数。工作区路径保留为独立参数。

## 考虑过的替代方案

解释任意桌面命令行会超出已知编辑器的启动范围。

## 影响

无法识别的包装形式不进入菜单。路径不经过 shell 解释。
