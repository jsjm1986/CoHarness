# Agent Note: Operator preview follows screenshots the driver writes to files

Status: implemented

[English](2026-12-23-desktop-preview-file-capture.md) | 中文

## Problem

操作者预览搭车 Agent 自己已经请求的窗口截图：`ObservedWindows` 重新发布每个 `get_window_state` 结果的内联图像块，因为复用 Agent 自己的截取永远不会与该快照上建立的坐标簿记产生竞态。Cua Driver 还提供第二种截取模式 `screenshot_out_file`，它把截图写入本地文件而不内联返回——针对已安装驱动的对照探针确认文件输出会完全抑制内联图像。模型采用文件模式有正当理由：视觉 Agent 以编程方式裁剪缩放截图，且仅供像素比对的帧经文件路径可避免支付图像 token。当 Agent 专门用文件模式截取时，每个结果都不带内联图像，观察器一无所获，浮窗在 Agent 正密集检视桌面的时候永远停在占位文案——而那正是预览存在的意义。实机验证端到端复现了这一点：一个视觉模型会话连续发出十四次文件模式截取，浮窗全程没有显示过一帧。

## Decision

当 `get_window_state` 结果不带内联图像、但其结构化内容报告了有效的 `screenshot_file_path` 时，[该提供者的预览](../../../../packages/experimental/computer-use-cua-driver-mcp/src/preview.ts) 中的 `ObservedWindows` 改为读回该文件生成帧，而不是放弃。该文件持有的正是 Agent 建立坐标依据的同一份快照，因此[申请、排队与操作者预览笔记](../feature/2026-12-22-desktop-application-queue-and-operator-preview.zh.md) 的根本约束保持不变：没有任何预览路径会截取屏幕。与既有的惰性编码一样，读取也是惰性的，只在操作者确实观看时发生；从不报告该字段的驱动行为与此前完全一致，读取或解码失败退化为无帧，警告与无法解码的内联图像相同。

该路径跨越线缆边界，因此读取按共享宿主的要求加固：描述符以 `O_NOFOLLOW | O_NONBLOCK` 打开，拒绝常规文件以外的一切，内容以部署的 `previewMaxFileBytes` 为上限，并遵从预览契约贯入的操作信号，敌对或病态的路径无法卡住操作者轮询或宿主拆除。由于读取是惰性的，文件可能在观察与首次轮询之间被改写；观察器因此在驱动结果到达时同步记录文件的标识、大小与纳秒级修改时间，读取时任一项不同便退化为无帧，而不是在旧帧的身份下重新发布 Agent 从未见过的像素。文件时间只与文件时间相互比较：在 Windows 上以及系统休眠后，宿主的高精度时钟可能落后于文件时间戳，从而误弃有效截图。

## Alternatives considered

**在 harness 侧剥离 `screenshot_out_file` 并用内联图像自己写文件。** 这确实能同时为模型恢复内联图像，但它颠覆了驱动刻意设计的省 token 模式：每次截取在视觉模型上都要付图像 token，即使 Agent 明确选择退出；运行时还会获得在 Agent 指定路径写文件的表面，而这今天完全属于驱动。

**上游修复驱动同时返回两种输出。** 这种抑制可能是驱动有意的设计——文件模式的存在就是为了让图像字节退出 token 经济——况且 harness 无论如何都不能把操作者体验押在上游发布节奏上。本笔记不排除驱动日后同时返回两者；内联路径在存在时仍然优先。

**独立的预览截取管线。** [操作者预览笔记](../feature/2026-12-22-desktop-application-queue-and-operator-preview.zh.md) 已经否决：独立截取按帧按观看者各付一次截图，并且每次截取都写入点击坐标所依赖的驱动最近截图状态。

## Consequences

操作者画面不再取决于模型选择哪种截取模式，预览因此在恰恰最复杂的截取工作流——裁剪缩放像素验证、顾及 token 的文件输出——下存活，而这些工作流过去会让它失明。搭车在一个新维度上是尽力而为的：Agent 在首次操作者轮询前改写、替换或删除其截图文件会损失该帧——但永远不会是错标的帧——下一次截取会重新发布。fixture 驱动现在仿真已安装驱动的文件模式——包括规范化报告路径——预览测试套件以经红绿验证的用例固定该行为并断言不发生任何额外的驱动截取，外加覆盖已删除、已替换、超尺寸、已覆盖与已中止读取的负向用例。

## Related decisions

[申请、排队与操作者预览笔记](../feature/2026-12-22-desktop-application-queue-and-operator-preview.zh.md) 继续拥有预览通道、其隐私作用域以及不单独截取的约束；本笔记只扩展驱动的哪些输出算值得重新发布的观察。
