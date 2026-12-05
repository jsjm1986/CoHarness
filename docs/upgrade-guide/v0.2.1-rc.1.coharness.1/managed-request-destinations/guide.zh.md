---
kind: upgrade-guide
description: 受管 Runtime 的模型发现、Web API 设置和插件管理仅使用部署允许的目标地址。
---

# 受管请求的目标地址

[English](guide.md) | 中文

## 变更

受管模型发现使用提供方保存的端点和协议。Gateway Runtime 的 Web API 设置若选择其他端点，需要本地密钥和公网目标。插件检查和安装共用获准的软件包来源和注册表规则。本地压缩包需要不带主机限制的 `tarball` 规则。

## 迁移

1. 在组织设置中保存受管提供方的新端点和协议，再使用已存储的凭据列出模型。测试新的独立端点时使用草稿自备的密钥。
2. 在部署的 `web-deepseek-api.baseURL` 中配置私有 Web API 端点。在 Runtime 设置中选择公网端点时提供本地密钥。项目部署如由校验目标的代理解析域名，请使用 `HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS`。
3. 受管 profile 如使用企业软件包注册表，请在 `HGW_PLUGIN_INSTALL_SOURCES` 中以 `registry:host[:port]` 登记其主机和端口。其他必要形式或主机保留在同一个逗号分隔列表中。启动新一代 Runtime，验证检查和安装均可通过获准的注册表。
