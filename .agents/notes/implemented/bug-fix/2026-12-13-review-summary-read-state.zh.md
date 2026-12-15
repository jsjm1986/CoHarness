# Agent Note: Review 摘要的可用状态

Status: implemented

[English](2026-12-13-review-summary-read-state.md) | 中文

## 问题

关闭代码对比时文件入口可能消失，临时读取失败后也缺少重试操作。

## 决策

轮次组件共享代码对比设置，暂时读取错误和摘要不可用分别表示。

## 考虑过的替代方案

为重试单次读取而刷新整个工作区会丢失当前选择。

## 影响

当前 Review 可独立重试。显式交付物继续优先展示。
