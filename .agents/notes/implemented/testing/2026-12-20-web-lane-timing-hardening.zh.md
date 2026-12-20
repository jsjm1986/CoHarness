# Agent Note: 将 Web lane 的轮询预算绑定到 lane 预算、原子化发布 fixture 状态并捕获 focus 刷新失败证据

Status: implemented

[English](2026-12-20-web-lane-timing-hardening.md) | 中文

## 问题

Web verification lane——约 1,250 个浏览器测试共享两个 Vitest worker，每个都驱动 Chromium 加 Node 服务器——在 master 上每次全量运行恰好随机挂一个时序敏感测试，且在零代码变更的重跑之间失败文件会迁移。一周 CI 交替中出现的三个受害者并没有单一机制，而聚合门禁 `all checks passed` 是必需检查，lane 不绿就无法合并。

1. 全 lane 1,526 处 `expect.poll` 调用中，1,510 处继承 Vitest 的一秒默认超时。当第二个浏览器 lane 竞争同一运行器时，一秒的服务器往返或渲染器调度并不是现实预算；coverage lane 早已把轮询预算绑定到测试预算，而 Web lane 从未这样做。
2. [内置二进制 HMR 测试](../../../../apps/cli/tests/built-bin.e2e.ts) 的 fixture 用截断式 `writeFileSync` 发布其 `config-echo` 状态。任何在"截断—写入"窗口内被调度的读者都会读到空文件，这是 fixture 的发布缺陷，而非产品缺陷。
3. [focus 刷新测试](../../../../apps/web/tests/personal-navigation-resume.e2e.ts) 为 rows 请求等待三十秒，而失败时请求从不到达。对健康运行的请求级追踪表明，扇出门控于 IntersectionObserver 维护的可见性状态和目录刷新的完成，因此永久落空意味着一次性触发那一刻某个状态门不成立——但测试没有记录任何能区分是哪个门的证据。

## 决策

[Web lane 配置](../../../../vitest.web.config.ts) 将 `expect.poll` 的默认超时绑定为 30 秒，即 lane 中每个 Playwright 等待对同类往返早已携带的预算。已落定的条件仍在首次求值即返回，因此通过的运行零成本；只有失败的断言会消耗更大预算，而在 CI 拥有的 lane 中失败诊断比失败速度更重要，这是正确的取舍。

HMR fixture 通过临时文件加 rename 写入 `config-echo`，读者只会观察到前一个或后一个完整值，永远不会观察到截断窗口。

focus 刷新测试按其同文件 `[offline-restore evidence]` 先例的形态捕获失败证据：focus 派发后的 account API 流量、逐计算机 rows 增量、几何可见 section、页面 console 输出。下一次 CI 失败将能区分候选门控，而不是引发猜测；根因修复在证据指明门控后落地。

## 考虑过的替代方案

**按受害测试逐个恢复预算。** 否决，因为纪律崩塌是 lane 级的；修三个调用点会留下 1,507 个其他一秒预算继续当彩票。**在 CI 中重试失败测试。** 否决，因为重试会掩盖 lane 本应运出的同步缺陷，且仓库的 test-honesty 门禁将其视为隐性失败。**串行化 lane 或提高运行器数量。** 否决，lane 时长代价与三个受害者不成比例。**盲目根修 focus 刷新触发。** 否决，因为各候选（陈旧可见性状态、前提条件门、在途刷新合并）各自隐含不同修法，猜测有可能用大超时掩盖真实缺陷。

## 后果

Web lane 中失败的断言在报告前最多消耗三十秒，此代价只在已经失败的运行上支付。轮询配置现在与 coverage lane 的既有先例一致，预算策略跨 lane 统一。fixture 发布修复为 echo 模式的所有未来消费者消除了整类空读失败。证据捕获意味着 focus 刷新缺陷最多再有一次未诊断的失败；此后门控即被指明。同文件两个无关测试的本地 Windows 运行在 private-sqlite 宿主子进程中确定性失败——这是本地环境的既有平台限制，不在本次范围内。

## 测试

内置二进制套件在原子写就位后 32/33 通过（跳过项为环境性）。focus 刷新测试在证据捕获就位后本地通过。两个失败断言所属的类别——响应到达轮询——正是受害者一的签名，CI 上相同的零差异重跑现在要么通过，要么带着证据失败。