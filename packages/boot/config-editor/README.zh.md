---
description: "保存当前 profile 配置，并通过 Loader 应用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-config-editor

[English](README.md) | 中文

## 概述

将当前插件配置保存到 profile 或已有的主目录覆盖项。编辑器在 profile 和主目录文件锁保护下验证候选配置并通过 Loader 应用。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

在具有 Loader 和 `profileContext` 的 profile 应用中挂载此服务。它没有配置字段。

```yaml
- id: config-editor
  name: '@deepseek-ai/dsh-config-editor'
```

使用 [settings](../../settings/settings/README.zh.md) 提供只编辑即时字段的表单。编辑完整配置的调用方可使用 `ctx.configEditor.edit()`；普通字段保留 Loader 的正常生命周期。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

[编辑器](src/index.ts) 在写入前再次核对各配置层，保留无关的 YAML 注释、表达式及主目录文件的符号链接。激活失败时恢复旧文件。若其他写入方已替换该文件，则保留外部更改。

继承值由移除目标文件中匹配的配置覆盖项后重新组合得到。清除主目录覆盖项后显示 profile 中的值。其他模块的同名条目和插入声明保持不变。

</details>

<a id="further-exploration"></a>
## 进一步探索

- [Profile 加载](../app-boot/README.zh.md)——patch 组合。
- [HMR](../hmr/README.zh.md)——重载协调。
- [设置](../../settings/settings/README.zh.md)——schema 派生表单。

<a id="model-experience"></a>
## 模型体验

通过面向模型的插件读取的配置值间接影响模型。

#### KV Cache 影响

改变请求前缀的消费者决定缓存影响。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 只有覆盖 profile 或组合包已有条目配置时才能写入共享的主目录文件。主目录新增的条目和命令行覆盖项只读。
- 完整覆盖会将普通字段固定在所选配置层。
- 仅可编辑 profile 根 Include 拥有且可唯一定位的条目。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
