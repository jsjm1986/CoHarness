# Agent Note: Creating a plugin draft from a conversation

Status: implemented

[English](2026-12-28-plugin-draft-from-chat.md) | 中文

## Problem

工作流程可能经过多轮纠正才跑通。另开对话会丢失这些依据，复用已有草稿则可能覆盖别人的工作。日常运维空间依赖 Gateway，受管服务故障时还要能直接进入救援服务。

## Decision

[预设界面](../../../../packages/client/ui-agent-preset/README.zh.md)在普通会话菜单提供「从对话创建插件」。沿用原 Runtime 的工作区创建流程，指定创造模式。独立会话使用该 Runtime 的默认工作区。需要项目写权限时先核对身份，再请求私密对话。保留原会话、预设及未发送的草稿。

点击只准备输入。发送时，[会话引用](../../../../packages/context/session-reference/README.zh.md)按原编号取得有界、只读的已保存上下文。长对话可能省略部分内容。对话私密性不改变工作区文件权限。安装和发布仍须各自授权。

[运维工具](../../../../plugins/dsh-steward-tools/README.zh.md)按需查询已有清单。只把当前进程报告的重启要求作为提示。独立[救援服务](../../../../docs/user/guide/steward-rescue.zh.md)保留自己的入口、终端、模型和历史，不加载受管插件管理器或运维查询插件。

## Alternatives considered

复制会话分支会继承无关历史。自动安装会影响共享配置。依赖主站的救援入口在主站不可用时无法访问。

## Consequences

用户可检查或修改要求后再生成草稿。管理员应独立保存救援直达地址和访问凭据。电脑、网络或救援服务自身的故障仍可能影响访问。
