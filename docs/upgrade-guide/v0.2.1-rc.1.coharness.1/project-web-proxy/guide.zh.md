---
kind: upgrade-guide
description: 受管项目的 Web 抓取将代理隧道固定到已经校验的 IP 地址。
---

# 核验项目 Web 代理目的地

[English](guide.md) | 中文

## 变更

受管项目的 Web 抓取通过所配置代理向本地已校验的 IP 发起 CONNECT，并保留原始 HTTP Host 和 TLS 身份。部署批准的确切代理 origin 可以依据自身公网地址策略解析主机名。每条路由仍进行本地 DNS 校验。

## 迁移

1. 核对项目使用的代理能向所需 HTTP 和 HTTPS 端口的 IP 地址发起 CONNECT。继续用部署已有的出站代理配置设置两种路由。
2. 若需要经过已有独立目标核验能力的企业代理保留域名路由，将 `HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS` 设置为确切 HTTP(S) origin 的 JSON 数组，例如 `["https://proxy.example:3128"]`。代理必须自行解析、核验，且只连接公网地址。
3. 批准清单变化后滚动受影响的项目 Runtime，使其取得当前启动策略。
