# Agent Note: 协作权限和异步更新

Status: implemented

[English](2026-12-26-collaboration-and-async-updates.md) | 中文

## Problem

项目成员可以知晓对话正在分享，同时可能没有管理权限。打开弹窗或保持连接期间，授权数量、账号身份和组织策略都可能变化。迟到的操作还可能影响另一个文件、另一台服务器或另一次插件激活。图片请求收到成功响应后再次提交，可能产生额外费用。

## Decision

[网关](../../../../gateway/src/session-shares.ts)分别判断创建、单条撤销和整会话撤销的权限。批量操作锁定查询时有效的授权，逐条核对归属，在同一事务内撤销访客凭证。任意一条无权撤销就取消整批操作。接口返回实际撤销数，随后刷新时能看到查询后新建的授权。策略更新按组织串行执行，过时的完整表单收到 HTTP 409。[迁移 167](../../../../gateway/deploy/postgres/migrations/167_session_share_policy_insert.sql)将策略首次写入通知其他网关。

[分享客户端](../../../../packages/client/ui-collaboration/src/client/session-shares-client.ts)清理旧账号状态，最早一条授权到期时重读摘要，临时故障期间暂停访客操作。明确过期后停止复核。读取对话列表期间收到其他未知会话事件时，再补查一次。创建文件夹绑定发起操作的保存弹窗和父目录。查找保存位置时沿游标跳过没有可写位置的页面。桌面预览展开且仍有人观看时会重试临时故障。

[Cordis](../../../../vendor/cordis/src/fiber.ts)等待配置更新完成再通知持久化，延迟委托在重启前核对激活状态和配置版本。[图片客户端](../../../../packages/image/image-generation/src/request.ts)先按大小上限读取成功响应，仅在收到 HTTP 404、HTTP 405 或可识别的 HTTP 200 HTML 入口页时才改用下一个地址提交。

桌面壳在接收下载时设置原生保存框，完成后读取最终路径。Android 壳把注册标识绑定到所选服务器。[推送接收器](../../../../apps/android-shell/android/app/src/main/java/com/coharness/CoHarnessPushReceiver.java)将匹配的通知交给内部 Activity。回执使用匹配的服务器地址和该站点的登录凭证。

## Alternatives considered

浏览器逐页撤销授权时，中途失败会留下部分授权。只根据最晚到期时间推断剩余权限，会把短期可写授权和长期只读授权混在一起。固定的回执地址无法识别手机注册时选择的服务器。

## Consequences

跨网关失效依赖先部署数据库迁移。升级后的 Android 客户端需要向能回传设备标识的网关重新注册。无法确认归属的通知不能定位对话或提交回执。由于项目执行历史不可变，[托管跨对话场景](../../../../gateway/tests/fixtures/project-thread-messages.mjs)使用独立临时数据库，通过已登录的历史接口核对双方记录，由本地模型端点提供可重复的工具调用。
