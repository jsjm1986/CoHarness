---
description: "English | 中文"
kind: "package-group"
---

# host/ — Web GUI 宿主侧

[English](README.md) | 中文

dsh Web GUI 的宿主侧：所有客户端形态共享的 API 网关，以及承载它的 HTTP(S) 服务器。浏览器侧位于 [`client/`](../client/README.zh.md)；组合应用是 [`apps/cli`](../../apps/cli/README.zh.md)，它启动 [`dsh-base` 组合包](../bundle/base/cordis.patch.yml) 来提供 [`apps/web`](../../apps/web/)。这些全是**产品**包。

| 包 | 职责 | ctx key |
|---|---|---|
| [`apiproxy/`](apiproxy/README.zh.md) | 共享宿主 API 网关和协议约定 | `ctx.apiProxy` |
| [`webserver/`](webserver/README.zh.md) | HTTP 路由载体 | `ctx.webServer` |
| [`frontend-static/`](frontend-static/README.zh.md) | 占据 webserver 回退席位的 SPA dist 服务器 | 消费 `ctx.webServer` |
| [`userdoc-http/`](userdoc-http/README.zh.md) | `ctx.userDocs` 的流式上传、列举、下载与删除消费方 | 消费 `ctx.connection`、`ctx.userDocs` |
| [`directory-picker/`](directory-picker/README.zh.md) | 工作区目录选择 seam | `ctx.directoryPicker` |
| [`directory-picker-native/`](directory-picker-native/README.zh.md) | 原生目录选择器后端和浏览器交互 | 注册 `ctx.directoryPicker` |
| [`directory-picker-browse/`](directory-picker-browse/README.zh.md) | 应用内目录浏览器后端和交互 | 注册 `ctx.directoryPicker` |
| [`directory-picker-auto/`](directory-picker-auto/README.zh.md) | 宿主自适应选择器组合 | 挂载一个后端 |
| [`open-in-app/`](open-in-app/README.zh.md) | 应用探测与启动 | 宿主路由 |
| [`plugin-inventory/`](plugin-inventory/README.zh.md) | 当前 Loader 条目的只读投影 | Remote `pluginInventory/list` |

`apiproxy` 保持传输无关；[`client/connection`](../client/connection/README.zh.md) 提供浏览器／HTTP 载体。选择器实现可在共享 seam 后互相替换。

子系统参考：[web-server.md](../../docs/subsystems/web-server.zh.md) 与 [workspace.md](../../docs/subsystems/workspace.zh.md)（选择器 seam）。

## 概述

`host/` 组提供 Web GUI 的 HTTP(S) 服务器、服务已构建 Web 壳的 SPA dist 服务器、带原生／浏览／自适应组合包的工作区目录选择 seam、open-in-app 的应用探测与启动路由，以及只读的插件清单投影。这十个包都是产品包；浏览器传输位于 [`client/`](../client/README.zh.md)，组合应用是 [`apps/cli`](../../apps/cli/README.zh.md)，它启动 [`dsh-base` 组合包](../bundle/base/cordis.patch.yml) 来提供 `apps/web/` 下的 Web 应用。选择器后端可在共享 seam 后互相替换。
