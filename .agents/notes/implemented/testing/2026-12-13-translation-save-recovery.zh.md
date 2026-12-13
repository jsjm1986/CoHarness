# Agent Note: 等待翻译设置的恢复读取结束

Status: implemented

[English](2026-12-13-translation-save-recovery.md) | 中文

## 问题

[翻译设置表单](../../../../packages/experimental/client-ui-cot-translation/src/client/settings-form/form-model.ts)在[设置服务](../../../../packages/client/ui-settings/src/client/settings-scope.ts)重新读取宿主状态后才显示保存失败提示。浏览器测试从点击保存时就开始等待提示。可见性检查可能在回读超时前一刻结束，导致断言失败时截图中却已有预期提示。

## 决策

[响应式测试](../../../../apps/web/tests/experimental-responsive.e2e.ts)在首次保存成功后只中断下一次翻译设置写入。测试在点击前开始监听，等写入失败触发的回读收到完整响应或传输失败后，再核对提示全文、保留的草稿和宿主中原有的值。重试后必须确认新值已写入宿主。

## 考虑过的替代方案

延长可见性检查的超时时间仍会让测试依赖网络耗时。只核对提示可能漏掉两类错误，包括失败时实际写入了宿主，以及重试时清掉了草稿却没有保存。

## 影响

没有发起回读时，测试在等待请求的步骤失败。回读结束后未显示错误提示时，可见性检查失败。浏览器和宿主的超时配置保持不变。
