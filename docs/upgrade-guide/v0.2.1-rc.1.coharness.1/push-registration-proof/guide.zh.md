---
kind: upgrade-guide
description: Android 推送设备按账号限量，跨账号换绑需要归属证明。
---

# Android 推送设备登记

[English](guide.md) | 中文

## 变更

Gateway 用 `HGW_PUSH_MAX_DEVICES` 限制每个账号的推送设备数，默认 16 台。已有设备在账号达到上限时仍可续登记。设备令牌换绑到其他账号时，需要原服务器登记 ID。

## 迁移

1. 一起升级 Android Web 包与 Gateway。自定义客户端在本地保留最近一次成功登记的 ID，登记时通过 `previousRegistrationId` 传入。换绑证明缺失或目标账号已满时，Gateway 返回 409。
2. 旧账号已超过上限时，移除不用的设备。已有记录仍可移除。完成通知按最近更新时间选取设备，最多派送到配置数量。
