---
description: "在专用验证主机上使用选定的会话改动执行管理员预设任务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-tool-verify-host

[English](README.md) | 中文

## 概述

`verify_on_host` 提交选定的改动，执行一次前台验证。工具默认关闭，使用时需要独立的验证授权、已登记的验证主机和在线用户。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

仅在具备工作区改动跟踪、交互式审批和沙箱策略的受管部署中开启插件。选取改动前，先返回会话创建时的项目根目录。调用时提供正整数 `target_id`、预设 `task`、改动文件的相对路径列表 `files` 和可选的 `timeoutMs`。检查首次连接提示。每次执行前，核对仓库提交、临时目录、完整命令参数、文件名、字节数、SHA-256 摘要及删除操作，再决定是否批准。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

Host 每次调用 `verificationAuthorization.resolveForTool()` 获取授权，核验专用主机身份，保存合格会话改动的快照，在批准后复查并将已确认的字节写入临时副本。执行要求文件沙箱完整生效，清理后关闭连接。会话工作目录和常规 SSH 选择保持不变。传输绑定到报告该提交的 SSH 连接。选择文件时更换连接或工作区审阅服务会中止验证。验证工具从注册到卸载期间必须始终有独立授权服务。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[SSH 传输](../../ssh/ssh/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

### 专用验证

#### 模型看到的内容

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-experimental-tool-verify-host)描述 `verify_on_host`。结果包含成功标识、进程状态、限长输出和截断标记。

#### 令牌影响

工具启用且获得授权时提供参数定义。参数、退出状态、输出与失败信息写入常规工具历史。

#### KV 缓存影响

工具可用性会改变参数定义前缀。每次调用向已有历史末尾追加记录。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 验证机需要 Linux 上能够完整强制执行文件策略的 bubblewrap 或 Landlock。只能部分执行策略的环境（包括 macOS Seatbelt）无法运行验证。
- 验证账户应专用且不持有生产凭据。文件沙箱限制写入，无法隔离读取和网络访问。管理员应在验证主机上限制网络和敏感文件访问。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
