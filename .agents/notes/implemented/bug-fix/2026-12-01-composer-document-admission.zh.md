# Agent Note: 等待录入时保留输入框文档

Status: implemented

[English](2026-12-01-composer-document-admission.md) | 中文

## Problem

输入框管理新上传的文件，直至发送或丢弃其草稿引用。若在等待录入时移除附件，可能删除仍被待发送提示引用的文件。

## Decision

[Session 输入控制器](../../../../packages/client/ui-conversation/src/client/input/facade.ts)发布普通发送和仅附件发送占用的草稿 ID。移除按钮、草稿操作、文档登记表和工作区间的草稿转移均检查这些 ID。新文字提交会排除仅附件发送已占用的文档。

## Alternatives considered

仅禁用移除按钮时，草稿操作和工作区转移仍可在录入期间改变归属。仅发送附件时锁住整个输入框，会迫使用户等待才能编辑新草稿。

## Consequences

发送被拒后，草稿仍可重试或移除。录入成功后释放本次提交的草稿元数据，保留已存储的文件和后来输入的文字。

## Verification

[输入框](../../../../packages/client/ui-conversation/tests/input-bar.client.spec.tsx)和[会话服务](../../../../packages/client/ui-conversation/tests/service-orchestration.client.spec.ts)测试在录入点暂停带文字和仅文档的发送。[Web 上传回放](../../../../apps/web/tests/file-upload-round.e2e.ts)暂停真实浏览器的发送请求，检查移除操作已禁用，再验证真实读取工具仍能读到上传的字节。
