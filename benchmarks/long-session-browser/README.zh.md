# 长会话浏览器基准

[English](README.md) | 中文

[long-session.bench.ts](long-session.bench.ts) 中必需的 Chromium 工作流测量打开包含 240 个轮次的合成会话、加载所有较早页面、访问 Trajectory，以及在有节奏的流式回复期间输入下一条草稿。随产品维护的 Web scaffold 拥有隔离的主目录、持久化、回放适配器和回环监听器；Chromium 加载构建后的 Web 产物，而非替代开发服务器。

## 运行

`pnpm run test:bench` 先构建 library、worker 和 Web 产物，再串行运行基准清单。产物已构建时，通过 `pnpm exec vitest run --config vitest.bench.config.ts benchmarks/long-session-browser` 选择此目录。首次运行前，通过 benchmark workspace 安装 Chromium。

## 测量

每种负载使用三个全新的浏览器进程和隔离的 scaffold 环境，输出原始样本和中位数。打开和分页的测量在预期对话状态出现并经过两个动画帧后结束。基准记录每一页的耗时，并核验各样本最慢一页的中位数。回复探针读取最新 Assistant 步骤中的可见文本。Enter 从已聚焦的输入框提交，Chromium 在回复期间发送受信任的输入事件。仅最后一个回放文本块可等待输入，最长 30 秒。完整回复耗时扣除该等待时间，计至 Host 正常完成且新的 turn-tail 渲染。最终标记出现后，受信任按键必须无法通过同一重叠检查。打开、最慢一页和首次激活 Trajectory 的耗时上限分别为 1250、1313 和 1375 毫秒。经过校准的预算还覆盖首段可见回复、输入、完整回复和 Chromium 主线程任务耗时。强制 GC 后的堆大小和 DOM 节点数量用于诊断。

额外诊断会测量从导航到新页面的会话目录可见，以及从 Trajectory 切回完整已加载 Chat 窗口的耗时。这些终点没有新增计时预算。原始样本与首次历史打开、模型回复延迟分别记录。

fixture（测试前置数据）在首条用户消息前保留空 system 头节点，每条用户消息都位于其步骤内。它包含混合语言提示词、正文、推理（reasoning）、20 个围栏代码块和 40 个合成工具结果。每条历史 Assistant 都含紧凑流，由生产 accumulator 从匹配的推理、文本、工具参数、usage 和 finish 分片构建。其内容不来自模型、工具、外部网络、录制会话或私有 Harness 主目录。两种流都经过真实输入框、agent loop（智能体循环）、传输与持久化。240 轮历史以 16 ms 间隔接收 120 个正文分片。24 轮历史以相同间隔接收 256 个等大的分片，共 16 KiB TypeScript 围栏代码。12 KiB 后的注释出现时，代码场景输入草稿并选中末尾两个字符。后续代码显示后，用真实按键替换该选区。断言覆盖草稿、焦点、光标及最终显示的完整代码。浏览器诊断记录事件派发延时、真实按键从 keydown 到 input 的耗时、受控输入框文本更新，以及随后两个动画帧之间的渲染机会。原有输入预算继续计量驱动端操作直至两个动画帧结束的耗时。

[决策记录](../../.agents/notes/implemented/testing/2026-09-06-frontend-performance-budgets.zh.md)拥有校准、排除项与替代方案。更大规模的[手动诊断](../../apps/web/tests/complex-history.perf.ts)保持独立。
