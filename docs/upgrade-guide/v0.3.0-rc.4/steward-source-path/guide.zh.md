---
kind: upgrade-guide
description: "Gateway 会拒绝含义不明确的管家 Git 来源路径，来源为空时跳过 Git 准备。"
---
# 管家 Git 来源须使用绝对目录路径

[English](guide.md) | 中文

## 变更

过去，显式设为空字符串的 `HGW_STEWARD_SOURCE` 会被 Gateway 解析为自身的工作目录。现在，空字符串和省略该变量都会跳过 Git 准备。相对路径、纯空白值、控制字符或文件系统根目录会导致 Gateway 启动失败，即使管家已关闭。

## 迁移

1. 检查每个节点启动环境中的 `HGW_STEWARD_SOURCE`。需要 Git 检出时，填写目标仓库的绝对路径，并在重启前确认。
2. 如需独立保护目录，在支持新配置的版本中将其加入 [`HGW_PROJECT_RESERVED_ROOTS`](../../../../gateway/README.zh.md#project-directory-reservations)。先保留原来源。在隔离环境中省略来源，确认直接导入该目录返回 `project-path-reserved`，且无关目录仍可导入。
3. 无需 Git 检出时，省略来源或设为空字符串，确认准备过程不会创建新的 worktree。已有检出和 Git 登记会保留。
4. 旧版本会忽略新配置。降级前，在隔离环境中一并验证原启动配置和工作区，确保保留目录仍受保护。
