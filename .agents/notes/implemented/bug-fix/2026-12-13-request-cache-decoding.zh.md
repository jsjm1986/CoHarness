# Agent Note: 解码请求图片缓存

Status: implemented

[English](2026-12-13-request-cache-decoding.md) | 中文

## 问题

头部元数据只能确认部分信息。

## 决策

在既有上限内解码缓存，失败时从源图重建。

## 考虑过的替代方案

仅检查元数据无法确认整图可解码。

## 影响

命中增加解码成本，缓存格式保持不变。
