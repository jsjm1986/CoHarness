# Agent Note: 项目凭据变更回执

Status: implemented

[English](2026-12-13-project-settings-refresh.md) | 中文

## 问题

刷新失败会掩盖已经确认的项目凭据变更。

## 决策

保留已确认的操作，读取失败时提供刷新入口。

## 考虑过的替代方案

一起重试会重复写入。

## 影响

刷新成功后清除之前的提示。
