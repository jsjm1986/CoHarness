# Agent Note: 接受部分捕获前排水在途 pwsh 输出

Status: implemented

[English](2026-12-04-pwsh-in-flight-drain-before-partial.md) | 中文

## Problem

持久 pwsh 发送可能在 shell 输出字节仍在途时即以 `stdin_read` 结算：CI 负载下读者落后于写者，静默窗口提前闭合，而大输出命令在瞬态输入等待观测之后仍在产出。[pwsh 工具](../../../../packages/shell/tool-pwsh-persistent/src/index.ts)此前立即接受该截断捕获，返回空或部分命令输出，并将未读洪流留给下一条命令的捕获窗口——`preserves cwd and environment across calls` 套件正是败于此级联。

## Decision

pwsh 工具及其刻意孪生 `dsh-tool-bash-persistent` 在回退部分输出前先行排水。`stdin_read` 结算后若未见 END 标记，现在会重读 scrollback：捕获持续增长说明输出仍在到达，等待继续直到完成真正打印的 END 标记；唯有在排水读取窗口内保持静默的捕获才是中断、shell 被替换或交互式子进程等标记永不到达的情形，仅该情形回退部分输出。命令期限约束排水，无界生产者仍会进入超时路径。

## Alternatives considered

**在 terminal-bash 后端推迟结算。** 后端无从知晓包装器的 END 标记 nonce；完成性是工具层协议事实，强制执行属于拥有标记的工具。

**不设增长检测的固定宽限。** 时钟界限要么截断缓慢洪流，要么无谓拖延交互式子进程的回退；增长性才是在途输出与标记永不到达的真正区分器。

**维持接受截断捕获。** 截断会静默腐化当前结果与同会话后续每一次捕获。

## Consequences

完成的命令在读者饥饿或洪流条件下不再返回截断输出。交互式子进程或被中断的 shell 在部分回退前需支付有界排水读取；真正无界的生产者仍由命令期限而非排水终结。

## Verification

[工具套件](../../../../packages/shell/tool-pwsh-persistent/tests/tools.spec.ts)钉住排水到完成路径、残缺标记回退与期限约束洪流；[Loader 组合套件](../../../../packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts)端到端演练大输出级联。
