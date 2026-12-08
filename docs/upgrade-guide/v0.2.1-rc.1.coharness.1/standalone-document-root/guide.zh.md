---
kind: upgrade-guide
description: "独立模式 Web 文档存储根目录现默认固定在 $DSH_HOME/documents，不再使用 ~/documents。"
---

# 升级独立模式 Web 文档存储根目录

[English](guide.md) | 中文

## 变化

Web 打包配置 [`cordis.patch.yml`](../../../../packages/bundle/web-app/cordis.patch.yml) 现在为 `userdoc-local` 显式配置了 `uploadRoot: !!js dshHomePath('documents')`。此前独立模式未设置 `uploadRoot`，会解析到 `~/documents`，在大小写不敏感的 macOS APFS 卷上直接与用户个人目录 `~/Documents` 重叠。由于现在显式指定了 `uploadRoot`，[`LocalUserDocStore`](../../../../packages/attachment/userdoc-local/src/index.ts) 不会自动从 `~/uploads` 或 `~/documents` 迁移旧文件。受管 Gateway 模式不受影响。

## 迁移

1. 移动文件前先停止正在运行的独立模式 `dsh web` 进程。
2. 将原有独立模式上传文档（仅复制 `dsh` 创建的按日期命名的子目录，不要迁移 macOS `~/Documents` 中的其他个人文件）复制到 `$DSH_HOME/documents`（默认为 `~/.dsh/documents`）。
3. 如需保留自定义文档目录，可在本地 overlay 中覆盖 `userdoc-local.config.uploadRoot`。
4. 重新启动 `dsh web`，确认原有文档在文档面板中正常显示。
