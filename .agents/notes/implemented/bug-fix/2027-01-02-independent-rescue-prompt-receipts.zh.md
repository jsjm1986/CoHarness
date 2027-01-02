# Agent Note: 独立救援在发送结果不确定时保留原请求

Status: implemented

[English](2027-01-02-independent-rescue-prompt-receipts.md) | 中文

## Problem

独立宿主可能已经记录指令，但响应尚未到达浏览器。此时再次点击发送可能生成第二个请求 ID，原轮次仍在执行。用户也可能有意重复相同的指令。

## Decision

[基础个人会话](../../../../packages/client/runtime/src/client/sessions/service.ts)为独立页面选择[直接回执处理](../../../../packages/client/runtime/src/client/rescue-admission.ts)。[待确认记录](../../../../packages/client/runtime/src/client/prompt-recovery.ts)在一个标签页内保留操作 ID 和输入证明。已认证的宿主必须确认该证明。只有用户明确重试，才会再次提交同一笔尚未确认的操作。

[Web 客户端](../../../../packages/client/connection/src/client/web-api-client.ts)在同源发送和状态查询时带回文档标记。[登录服务](../../../../packages/client/ui-collaboration/src/rescue-login.ts)在路由分发前拒绝旧标记。该检查不授予任何权限。宿主在分发前拒绝旧页面的指令时，回传这一次发送的编号。客户端据此释放首次发送的回执，保留草稿。重试与首次发送共用持久请求 ID，因此重试被拒不能证明首次发送未执行。

## Alternatives considered

按消息文字去重会阻止用户有意重复指令。为独立救援指定托管账号会导致故障期间仍需依赖控制面。

## Consequences

标签页需要会话存储。同源刷新可恢复回执。其他标签页、不同来源或密钥轮换后的页面无法安全还原发送意图。在这些页面中再次发送指令前应先检查历史。已经记录的输入仍可能在执行期间中断。
