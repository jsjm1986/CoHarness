---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-attachment-local

[English](README.md) | 中文

这是 [`@deepseek-ai/dsh-attachment`](../attachment) 的私有本地实现。对象存放在 `<DSH_HOME>/attachments/v1/objects/<sha256-prefix>/<sha256>`，并通过不透明的 `sha256:` 标识符寻址。每次发布都会验证当前 home 及祖先目录项已持久化。写入使用私有暂存、经过同步的临时文件和原子排他硬链接，并在 POSIX 上同步目录。Windows 依赖文件系统元数据日志。

每条消息最多准入 20 张图片，源图编码字节总量不超过 200 MiB。每张源图上限为 50 MiB、64,000,000 像素、单边 65,535 像素。规范化应用 EXIF 方向、移除元数据和色彩配置文件，生成单帧 8-bit sRGB/sRGBA 图片。先应用 `normalizedImageMaxPixels`（默认 2048 × 2048 像素），再应用 `normalizedImageMaxDimension`（默认长边 8192 像素）。同时满足这些限制与 `normalizedImageMaxBytes`（默认 4 MiB）的干净 PNG、JPEG 或 WebP 可按原字节保留。重新编码时，带 alpha 的源图用 WebP，不透明源图用 JPEG，均依次尝试质量 85、75 和 60。达不到字节目标时保留其中最小的结果。`saveImages` 先准备并验证全部图片，再按顺序发布。

使用默认缓存位置时，请求版本保存在 `<DSH_HOME>/cache/attachments/request-images/`。`readImageRequest` 接受路由指定的尺寸与字节目标，缩放时不放大。请求版本身份包含附件 ID、尺寸、变换版本、字节目标和编码选项。重新编码使用固定的质量档位，读取缓存版本时检查元数据。同一个提供方里的并发调用共享同一变体的工作。调用方可以取消自己的等待，最后一个等待方取消时才会停止共享任务。缓存命中时还须在选定范围内成功解码，否则由提供方从原图重新生成。

每个请求版本都有编码目标和字节硬上限。各档质量都超过硬上限时，编码器按原始宽高比缩小分辨率并重试。若 1×1 像素的结果仍超限，则返回 `IMAGE_REQUEST_TOO_LARGE`。

`DSH_HOME` 按共享路径策略解析：显式配置、`$DSH_HOME`，最后是 `~/.dsh`。会话日志只包含引用和经过校验的元数据，绝不包含这个宿主路径。`readImage` 会把可选取消信号传入文件系统读取、在校验前后观察该信号，并保留取消语义，而不会将其包装成 `ATTACHMENT_READ_FAILED`。

FIFO 压缩限流器按提供方限制同时执行的规范化和请求变换。`imageCompressionConcurrency` 范围为 1 至 8，默认值为 2。卸载时关闭图片处理准入，等待已接收的准备、发布和缓存工作完成。通用文件读取不会交付超出记录长度的分块，并在到达文件末尾时校验摘要。

## 概述

在运行 DSH 的机器上，把图片与通用文件附件持久存储到 `DSH_HOME` 下。图片经过校验、针对模型请求完成规范化并按路由缓存；通用文件不设准入限制，按字节原样保存。即使上传时使用不同显示名称，相同字节也只存储一次；读取会校验文件长度与内容，之后收紧限制也不会让已接纳的图片不可读。随附的 `dsh` 组合无需配置即可使用本包。对象仅限本机，并且永远不会自动删除。

## 目录

- [模型体验](#model-experience)
- [已知限制与待完成工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

本包通过请求描述符间接影响模型。执行文件系统可以映射宿主对象时，模型会随请求字节看到每张图片的身份、尺寸、媒体类型、只读进程路径、可写副本扩展名与规范化警告。通用文件会投影为指出文件身份与只读进程路径的文本句柄；无法映射时，句柄会说明当前执行环境不能读取该文件。

#### KV Cache 影响

规范化和请求投影都是确定性的。附件和路由策略不变时，之后各轮会复用相同的缓存请求字节；执行世界路径映射可以改变描述符文本，而不会改变这些字节或其 `variantId`。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待完成工作

- 设置 `DSH_MANAGED_DATA_MANIFEST` 的受管启动会在写入数据前登记实际解析后的 `attachments/v1` 目录。清单无效时拒绝初始化；保留旧根和部署批准遵循[清单与备份规则](../../util/managed-data/README.zh.md)。
- 请求缓存默认最多 128 MiB、512 个条目，闲置保留七天。可通过 `requestImageCacheMaxBytes`、`requestImageCacheMaxEntries` 和 `requestImageCacheTtlMs` 配置。共用缓存的提供方串行发布，优先淘汰最久未使用的变体。`requestImageCacheSweepIntervalMs` 控制闲置清理，默认每 15 分钟执行一次。缓存不可用或变体超出磁盘预算时，仍可使用变体。
- 本地后端假定宿主与提供方适配器共享同一个文件系统服务。
- 动态 GIF 源图只保留首帧；动画在版本一图片契约之外。
- 规范化和请求版本编码器由安装的 sharp/libvips 构建钉定；编码器或变换策略版本升级会让未来的规范化附件或请求变体产生新地址，已有对象保持有效。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
