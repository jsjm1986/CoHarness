# Agent Note: 保留远程授权结果并为受管环境选择兼容的桌面工具

Status: implemented

[English](2026-12-28-remote-permissions-and-managed-desktop-startup.md) | 中文

## Problem

修改节点使用资格后，数据库可能已提交，权限变更通知却取消了管理员本人的转发请求。界面因此把授权成功显示成拒绝。受管 Mac 启动时还可能出现两个独立问题。调试后端拒绝受管执行，Cua Driver 默认套接字路径也可能超出 Darwin 的长度限制。

## Decision

[转发器](../../../../gateway/src/node-service-proxy.ts)和[管理接口](../../../../gateway/src/admin-api.ts)共用六条带版本校验的权限路由。收到指定用户和节点的资格变更通知时，允许这些路由的 POST 请求完成。所属 Gateway 校验管理员身份和版本，记录决策并返回结果。账号失效、节点失效和要求重启 Runtime 的通知仍会取消匹配的请求。

[开发者工具组合包](../../../../packages/experimental/inspector-profile/cordis.patch.yml)在所有启动方式下均保留会话数据诊断。进程继承了 Gateway 凭据通道时，加载器在启动前禁用调试组件。Inspector 仍会独立检查执行权限。

[Cua Driver 提供者](../../../../packages/experimental/computer-use-cua-driver-mcp/src/index.ts)按 UTF-8 字节数衡量默认套接字路径。Darwin 的 104 字节字段需要预留结尾符。受管路径过长时，MCP 子进程使用根据 Runtime 主目录确定的短目录，仅当前系统用户可访问。驱动守护进程可以在客户端退出后继续运行，所以发现、服务和重连共用此目录。

## Alternatives considered

用旧版本重试已提交的授权会产生真正的版本冲突。忽略插件错误会掩盖其他启动故障。所有空间共用驱动目录可能把请求发给另一个 Runtime 的守护进程。

## Consequences

版本过期仍要重新读取。项目环境文件无法在受管启动时开启调试。显式驱动参数和 Host 环境保持不变。
