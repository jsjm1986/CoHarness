---
description: "在对话中生成和修改图片，使用个人、项目或管理员配置的生图模型。"
kind: "package-group"
---

# image/ — 图片生成

[English](README.md) | 中文

在对话中生成和修改图片，生图模型与聊天模型在同一处配置。

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`image-generation/`](image-generation/README.zh.md) | 模型选择、接口格式，每张图片一次受管控的请求 | `ctx.imageGeneration` |
| [`tool-image-generation/`](tool-image-generation/README.zh.md) | `generate_image` 工具 | 注册到 `ctx.tools` |

[Web 界面](../client/ui-image-generation/README.zh.md)展示图片并编辑模型选择。[子系统参考](../../docs/subsystems/image-generation.zh.md)列出接口格式和类型。

## 概述

`image/` 下的包让对话可以生成图片、在后续消息中继续修改，并参考已有图片。生图模型就是用途为“生成图片”的普通模型条目，因此个人、项目和组织的归属、访问授权、密钥以及用量记录都与聊天模型一致。模型适配器按服务商支持的格式发送请求。
