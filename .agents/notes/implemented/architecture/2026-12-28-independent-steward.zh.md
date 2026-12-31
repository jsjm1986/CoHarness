# Agent Note: 每台电脑共用一个独立的运维与救援 Runtime

Status: implemented

[English](2026-12-28-independent-steward.md) | 中文

## Problem

入口、登录、路由或模型访问依赖 Gateway 时，即使 Host 进程还在，Gateway 故障也会中断对话。故障后另开救援对话会丢失此前的运维上下文。

## Decision

电脑的系统服务管理器常驻运行[独立 Web 配置](../../../../apps/cli/config/examples/steward-rescue/cordis.patch.yml)。HTTPS 入口、凭据、历史、模型连接和终端独立工作。[Gateway 登记流程](../../../../gateway/src/index.ts)保留运维项目用于在线入口和授权。普通 Runtime 的选择、启动和接管都排除这个项目。

[协作插件](../../../../packages/client/ui-collaboration/src/index.ts)声明对 Web 服务器和 Connection 的依赖，在激活期间等待本机登录初始化完成。[Web 启动器](../../../../packages/bundle/web-app/src/index.ts)等待 Loader 的各个条目完成启动。若把登录初始化交给单独的子插件，启动器公布地址时子插件可能仍在读取密钥，首次登录请求就会落到静态文件处理器。

[本机登录](../../../../packages/client/ui-collaboration/src/rescue-login.ts)用每台电脑独立的密钥换取现有 Connection 签发的 Cookie，原生启动地址留在进程内。[静态目录](../../../../gateway/src/steward-rescue-portal.ts)展示默认地址并在无凭据的情况下检查连通性。离线副本保留通往同一台电脑的备用线路。独立的主站代理可以提示救援入口，保留已经打开的对话。

运维人员可通过另行登录的浏览器窗口请求[在线报告](../../../../gateway/src/steward-diagnostics.ts)。Gateway 在读取前后核对电脑授权并记录审计。两端都检查消息来源和窗口。摘要追加到发起请求的对话草稿，只有发送后才进入对话。

每台电脑可选择信任本机 Gateway 的公钥，用于[在线审批](../../../../gateway/src/steward-credentials.ts)。浏览器将签名决定送到[独立服务](../../../../packages/client/ui-collaboration/src/rescue-admin.ts)。服务的随机值使用一次即更换，重启或并发使用会让尚未处理的审批失效。Gateway 审计审批决定，独立服务在本机报告执行结果。无需集中密钥库，也无需 Gateway 主动连接独立服务。撤销在线权限会阻止后续审批。收回已交付的密钥需要另行重新生成。

## Alternatives considered

健康检查失败后再创建替代进程，需要仍可用的启动器和历史交接机制。把管理员凭据复制到独立服务，会让本地登录绕过主站的权限撤销。

## Consequences

运维人员需要在主站之外取得[直连地址与救援凭据](../../../../docs/user/guide/steward-rescue.zh.md)。本地凭据和在线授权分别撤销。旧受管历史仍存于原处。Gateway 的审批不会转移给本地工具。电脑或独立模型服务不可用时仍需其他恢复安排。
