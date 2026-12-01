---
kind: upgrade-guide
description: Gateway 普通改密要求输入当前密码。
---

# Gateway 浏览器改密确认

[English](guide.md) | 中文

## 变更

普通的 `POST /account/password` 表单要求 `currentPassword` 和新密码 `password`。当前密码验证沿用登录限制。首次强制改密使用有效登录和新密码。

登录队列已满时，Gateway 返回带 `Retry-After` 的 503。账号或来源触发锁定仍返回 429。改密成功后保留发起会话并撤销该账号的其他会话。

## 迁移

1. 更新普通改密的调用方，由当前登录用户提供 `currentPassword`。当前密码和新密码各自使用对应的浏览器自动填充提示。
2. Gateway 容量暂时耗尽时，按 `Retry-After` 重试登录。按部署容量核对 `HGW_LOGIN_MAX_ACTIVE` 和 `HGW_LOGIN_MAX_QUEUED`。
3. 验证首次强制改密、输入当前密码后的普通改密，以及撤销该账号的另一条登录会话。
