# Agent Note: 管理端会话分享 items 对齐

Status: implemented

[English](2026-12-23-admin-session-shares-items-alignment.md) | 中文

## Problem

管理后台 `/admin/session-shares` 页面白屏崩溃：`Cannot read properties of undefined (reading 'length')`。admin API 返回 `{ policy, shares }`，而管理端 UI——以及它所对齐的账户 API 契约——读取 `result.items`。一个线上键名错位使整个治理表面不可用。

## Decision

[admin-api.ts](../../../../gateway/src/admin-api.ts) 返回 `{ policy, items: shares }`，将管理端线上键与 `/account/api/session-shares` 及管理端 UI 的既有消费对齐。管理端 UI 额外为读取加上防御（`Array.isArray(result.items) ? result.items : []`），未来畸形载荷降级为空列表而非崩溃页面；两侧都带回归测试：gateway 规格断言精确线上键，admin-ui 规格覆盖防御性读取。

## Alternatives considered

**把消费方改名为 `shares`。** 管理端 UI 刻意镜像账户 API 契约，使两个治理表面共享同一心智模型；让消费方背离该契约毫无收益且要改名更多代码。

## Consequences

线上键现在由两套测试承载，第三次分歧会在部署前失败。防御性 guard 意味着拿到畸形载荷的管理员看到空表而非崩溃——严格更好的失败模式，但它可能为不读规格失败的人掩盖契约回归。
