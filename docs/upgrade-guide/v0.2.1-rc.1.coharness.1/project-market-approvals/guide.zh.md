---
kind: upgrade-guide
description: 受管项目只能选择运维批准的插件市场索引 URL。
---

# 批准项目插件市场来源

[English](guide.md) | 中文

## 变更

项目管理者可选择并排序已批准的来源。Host 读取时核对索引最终 URL 的批准记录。已有未获批准的记录可查看和移除。个人和独立配置继续使用 URL 编辑器。

## 迁移

1. 在每个提供服务的 Gateway 设置 `HGW_PLUGIN_MARKET_INDEXES`，内容为已审核 URL 的 JSON 数组，例如 `["https://market.example/index.json"]`。使用镜像的最终 URL，并核验其网络和发布方。空数组允许零个来源。
2. 一起激活匹配的 Gateway、Runtime 和 Web 包。批准清单变化后，排空并替换受影响的项目代次，以便在启动凭据中载入新清单。
3. 以项目管理者打开**索引源**，保留或添加已批准的来源，并移除过时项。
