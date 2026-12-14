# Agent Note: 配置目录中的默认对象插件

Status: implemented

[English](2026-12-13-config-catalog-object-plugins.md) | 中文

## 问题

两个会话持久化提供者导出的默认对象有 apply 方法。误归入库后，配置字段和两份装配参考中的包条目都缺失。

## 决策

读取默认对象的 apply 签名，从本地服务类解析 Config 和 inject，沿用类插件的字段校验。

## 考虑过的替代方案

只列举两个包名会漏掉后续插件，也不能校验字段。

## 影响

不含可调用 apply 的普通对象仍归入库。目录分类也决定两份装配清单的内容。
