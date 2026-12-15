# Agent Note: 搜索时的快捷键编辑

Status: implemented

[English](2026-12-13-shortcut-editor-filtering.md) | 中文

## 问题

搜索可能在保存期间卸载录键框。Windows 和 macOS 桌面端还会录入 Tab，并将 Esc 视为冲突。

## 决策

编辑期间始终显示该行。单按 Esc 在录入前取消，重叠按键继续检查冲突。

## 考虑过的替代方案

保存期间停用搜索会妨碍用户查找其他命令。

## 影响

搜索结果可能多显示一行。保存失败后保留原草稿和重试入口，回执到达时保留用户在搜索框中的焦点。
