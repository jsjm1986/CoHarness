# Agent Note: 个人服务账号的长度

Status: implemented

[English](2026-12-12-systemd-personal-name-limit.md) | 中文

## 问题

合法登录名加上 Linux 前缀后可能超过单元渲染允许的长度。

## 决策

保存用户或在目标节点预留个人 Runtime 前，以渲染器的规则校验带前缀的名称。

## 考虑过的替代方案

截断可能把两个用户指向同一账号。统一缩短所有用户名也会限制本地启动器。

## 影响

systemd 接受最长 23 个字符的原始用户名。现有路径和服务名保持不变。
