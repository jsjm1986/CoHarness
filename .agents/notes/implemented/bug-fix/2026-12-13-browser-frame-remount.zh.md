# Agent Note: 重挂载时保留标签历史

Status: implemented

[English](2026-12-13-browser-frame-remount.md) | 中文

## 问题

切换标签可能移除 iframe，但保留导航状态。新的 iframe 可以再次加载同一版本。

## 决策

逐个 iframe 识别首次加载，并继续对每次加载检查来源和版本。

## 考虑过的替代方案

只按版本计数会把重挂载误认为内部跳转。

## 影响

同一框架的后续加载仍会把地址标为未知。仅保存的记录仍需显式恢复。
