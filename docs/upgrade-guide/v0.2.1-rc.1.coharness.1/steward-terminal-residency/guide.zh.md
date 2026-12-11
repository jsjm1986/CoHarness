---
kind: upgrade-guide
description: 维护中枢禁止普通停止，重启要求确认不兼容的代次，节点排空报告保留的代次。
---
# 维护中枢终端授权与 Runtime 保留

[English](guide.md) | 中文

## 变更

维护中枢用户终端使用当前管理员身份、节点的 Steward 资格与用户终端资格，不使用普通项目成员身份和项目终端策略。普通项目规则保持不变。

管理员停止和数据变更操作以 `steward-reserved` 拒绝维护中枢 Runtime。管理员可重启启动指纹与 Gateway 构建不兼容的指定就绪代次。退出排空用 `state: retained` 报告维护中枢代次，不提供进程停止或检查点证据。

## 迁移

1. 保持管理员在维护电脑上的 Steward 资格与用户终端资格启用。不要为绕过终端授权而创建普通项目成员。
2. 更新 Runtime 排空报告的消费者，识别 `retained`。不要等待维护中枢停止，也不要把保留当作删除其在线发布目录的许可。
3. 部署 Gateway 变更后，重试保留终端的关闭请求，并确认节点排空保留该代次。升级仍在运行的不兼容实例时，等任务到达安全停止点，读取当前代次，并提交 `POST /admin/api/runtimes/<runtimeId>/restart`，请求体为 `{ "generation": <reviewedGeneration> }`。确认替代实例已就绪且进入新代次。
4. 保留带外恢复路径。受管浏览器访问、模型代理与授权仍要求 Gateway 和 PostgreSQL 可用；保留 Runtime 不会提供独立救援入口。可另行配置可选的[独立服务](../../../user/guide/steward-rescue.zh.md)。`HGW_STEWARD_RESCUE_URLS` 可按计算节点 UUID 发布不含凭据的 HTTPS 根地址，不搬动现有历史，也不停止受管 Runtime。
