---
kind: upgrade-guide
description: "在标准共享项目部署支持停机答复的 Gateway 和 Session 读取端。"
---

# 升级共享项目以支持停机答复

[English](guide.md) | 中文

## 变更

共享项目新提出的业务问题记录原会话和工具调用。当前有写权限的成员可以在 Runtime 停机时作答。当前写入者将答复提交到原会话后，模型即可读取。已有前台提问、工具审批、计划审阅、个人工作区和管家项目沿用原交互规则。

Session 读取端须识别必读事件 `project-question/opened` 和 `project-question/continuation`。采纳后的 `user/message` 标识决定版本和答复者。兼容版本仍可读取原有的会话代次。旧读取端遇到未知必读事件会拒绝载入该会话。

## 迁移

1. 滚动升级期间设置 `HGW_PROJECT_QUESTIONS=off`。在每个项目所属节点部署配套的 Gateway、Runtime 插件、Web 客户端和 Session 读取端。按各存储布局用现有迁移命令应用治理库的 `150_project_decisions.sql` 和节点内容库的 `019_project_decisions.sql`。
2. 每种布局各选一个已升级的验证节点，设置 `HGW_PROJECT_QUESTIONS=on`，按常规流程更新其 Runtime。提出问题，停止 Runtime，提交答复，再显式启动 Runtime。检查原会话只有一条署名答复，并核对项目显示已采纳。
3. 正常服务设为 `HGW_PROJECT_QUESTIONS=on`，按常规流程更新 Runtime。暂停登记新题时改为 `off`，为已登记问题保留兼容的 Gateway、写入端和读取端。回退和恢复须保留所有已提交的 Session 代次。

见 [Gateway 运维参考](../../../../gateway/README.zh.md#project-handoff)。
