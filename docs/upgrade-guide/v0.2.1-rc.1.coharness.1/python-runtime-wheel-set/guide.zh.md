---
kind: upgrade-guide
description: "离线安装 SDK 时保留整套平台 Runtime wheel。"
---

# 携带整套 Python Runtime wheel

[English](guide.md) | 中文

## 变更

每个平台现有四个 Runtime wheel。SDK 锁定可执行程序包，后者锁定匹配的 Office、工具和 Python wheel。从索引安装时会自动解析这些依赖。

## 迁移

准备离线 wheelhouse 或私有镜像时，将 SDK wheel 和所需平台的四个同版本 Runtime wheel 一并复制。照常包含 SDK 的第三方 Python 依赖，再从完整的 wheelhouse 安装。

```sh
python -m pip install --no-index --find-links ./wheelhouse deepseek-harness-sdk
```
