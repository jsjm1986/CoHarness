# Agent Note:Web 捕获等待可选条目就绪

Status: implemented

[English](2026-12-01-web-optional-settle-capture-determinism.md) | 中文

## 问题

启动隔离改造把客户端条目挪到 idle 回调激活之后,Web e2e 套件继承了一个 golden 文件看不见的就绪竞争:可选插件贡献——横幅标签行、设置区块、侧边栏条目——在渲染器挂载之后才弹入,时机取决于浏览器 idle 任务与动态 chunk 导入何时完成。`captureStableAria` 的稳定性轮询只能证明连续两次捕获一致;当捕获发生在可选启动就绪之前,两次轮询会在错误的内容上达成一致,而 golden 记录的是就绪后的状态,缺失了哪些贡献就在哪里错位。dependabot 链上的 CI 证据清楚展示了离散性:每一轮挂的都是不同的测试(`lifecycle-chrome` 整个 tablist 缺失、`recovery-read-only` 与 `workbench` 缺区块行、roster 计数差一),而同样的套件在安静的开发机上通过,因为就绪以秒级优势赢得竞争。

损坏不限于 aria 捕获。横幅标签行是位于对话流上方的浏览器边框,它的弹入会把对话流几何推移约一个标签高度;`chat-scroll-contract` 的位置锚定测量跨越这次弹入,观测到行在没有任何滚动输入的情况下移动了二十一像素。

更早的一次尝试让 `captureStableAria` 无条件等待就绪,后来不得不回退:`boot-page-accessibility` 故意捕获启动进度页,其场景的 fixture 插件永不激活,应用永不挂载,就绪信号永不触发——等待在每次捕获上耗尽整个超时。

## 决策

就绪等待现在住在导出的 `awaitOptionalEntrySettlement(page)` 辅助函数中,每种测量方式都能共享它。`captureStableAria` 在稳定性轮询之前等待启动自己的就绪信号——document 的 `data-dsh-optional-settled` 属性——除非文档仍呈现 `[data-dsh-boot]` 启动页,或者根本不是 Web 客户端 shell。复合条件把各类捕获分开,且不需要改动任何调用点:挂载后的捕获等待就绪;启动态捕获——其场景可能永远不会挂载——因启动元素存在而放行;Admin 应用——共享此辅助函数但既没有启动页也没有可选条目——因 shell 的 `__DSH_BOOT__` 全局缺失而放行,该全局自文档创建起就存在于服务的 HTML 中。信号本身在构造上可靠:挂载效果通过 `requestIdleCallback` 调度可选启动并带四百毫秒超时兜底,属性在 `finally` 中设置,单个条目的失败无法扣留它。

`chat-scroll-contract` 的 world 设置在导航之后、任何位置测量之前等待同一就绪信号,横幅边框在第一次锚定读取前即定型。任何不经过 aria 捕获而硬断言可选贡献的测试,其直接测量需要同样的纪律:`settings-pages-responsive` 在共享导航辅助函数中等待就绪,然后才数 Settings 导航分区的个数——五个贡献行,它们的弹入原本与对话框打开赛跑。跨越同文档重挂载捕获的测试不在本次加固范围内:该属性每文档只设置一次,重挂载的新可选周期不会清除它——如果这样的场景加入套件,这是需要补上的接缝。

## 否决的备选

- **产品侧同步可选启动**——违背 idle 激活所服务的启动隔离性能设计;就绪归测试基建所有,不归产品。
- **`captureStableAria` 上加显式豁免参数**——可行,但把一个区分传播进数百个调用点,而这个区分文档本身已经携带:启动态捕获恰好是 `[data-dsh-boot]` 存在的那些。
- **有界不失败的等待**——静默过期的等待在就绪慢于该界限时重新引入竞争,而这正是要修复的托管 runner 条件。

## 后果

本地验证覆盖两个方向:`boot-page-accessibility` 十一秒通过(豁免通道不停滞),Admin 豁免在没有 shell 全局的文档上几十毫秒内返回,`lifecycle-chrome`、`recovery-read-only`、`workbench`、`account-preferences-startup`、`settings-pages-responsive` 在等待生效下通过。相关:[Web e2e 竞争加固笔记](2026-11-25-web-e2e-contention-hardening.zh.md)负责姊妹就绪预算;本笔记负责这些预算无法表达的就绪维度,因为两次一致的连续捕获仍可能早于弹入。
