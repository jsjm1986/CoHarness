# Agent Note: Web 对话中的触控区域与阅读空间

Status: implemented

[English](2026-12-21-web-touch-reading-and-controls.md) | 中文

## Problem

覆盖整张卡片的预览按钮会与文件操作区重叠。即使各按钮都足够大，用户仍可能误触。横屏时，悬浮输入区遮挡了滚动容器的一部分，可供阅读的空间比容器报告的高度小。单凭宽度无法识别宽屏触控设备和低矮窗口。

## Decision

[交付卡片](../../../../packages/client/ui-deliverables/src/client/Deliverables.module.css)为操作区单独预留一列。标题栏换行时，文件选择器和审阅按钮仍保留触控尺寸。新增和删除行数分别采用主题中的成功和错误文字颜色。

[轮次导航栏](../../../../packages/client/ui-conversation/src/client/chat/TurnNavigator.tsx)根据主要指针类型确定行距。绘制、指针定位和将当前轮次滚动到可见区域都使用这一行距。触屏上每个按钮直接接收点按，导航栏为宽度调节柄留出空间。[展开的上下文](../../../../packages/client/ui-conversation/src/client/chat/ContextInjectionRow.module.css)按输入区实测遮挡高度设置高度上限与底部滚动边距。

切换模型时，选中行可能已经被禁用，仍保留为零的 tabIndex。每次按 Tab 时，对话框都会重新确定可循环聚焦的首尾控件，跳过禁用控件和 tabIndex 为负的控件。请求期间和请求完成后，键盘焦点都留在设置面板内。

## Alternatives considered

只放大按钮会使相邻行重叠。输入区回到普通文档流后，固定底部边距会浪费空间。为遍历各个视口而延长停止确认时间，还会改变用户可取消操作的时限。[后台任务场景](../../../../apps/web/tests/background-job-list.e2e.ts)等待确认过期，再单独发起一次会被拒绝的停止请求。

## Consequences

鼠标操作保留紧凑行距。触屏用户可能需要滚动较长的导航栏，侧边留白不足时导航栏会隐藏。审阅工具栏可能多占一行。这些布局选择不改变已记录的文件、会话事件或任务权限。
