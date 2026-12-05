# Agent Note：浏览器注册绑定归属于已安装的渲染器

Status: implemented

[English](2026-12-03-client-renderer-registration-lifetimes.md) | 中文

## 问题

槽位注册项的寿命可能长于展示它的渲染器。子槽位渲染函数捕获具体 Host，注入的 actions 来自该 Host 的 store。单凭注册项身份无法确定这两个值。记忆化的调用方也可能在根贡献变化后继续保留已挂载的 [Factory 实例](../architecture/2026-09-10-component-factories-and-local-slots.zh.md)。

## 决策

每个渲染器为它服务的每个 Host 单独持有一组绑定。注册项、会话绑定和数据源在组内保持身份稳定。根贡献统一订阅一次，修订号经 React context 传给普通槽位和 Factory 实例。父组件更新时，名称不变的槽位保留原订阅。

调用方通过 yield 持有[槽位声明注入](../architecture/2026-08-05-slot-declaration-injection.zh.md)后，也持有该槽位后续声明的生命周期及其清理责任。撤回声明会立即启动清理。调用方卸载时，仍然生效的声明会等待控制器在调用方指定的顺序中开始清理。控制器和声明显式选择由 Fiber 最终负责清理。普通清理失败时可以保留依赖，而这些注册会在普通清理结束后回收。详见 [Cordis 入门](../../../../docs/cordis-primer.zh.md)。

## 备选方案

将 Host 加入模块级缓存键，会让同一注册表上的新渲染器继续复用旧的注入 actions。让每个已挂载 Factory 订阅根贡献，则会为每个实例分配一个监听器。

## 影响

替换渲染器会重新构建注入的 props 和具有相应权限的子槽位渲染函数。安装或撤回根贡献会更新已有实例，同时保留组件和 store 的身份。返回给 Cordis 生成器的注册保留原始 effect 句柄。

## 验证

[渲染测试](../../../../packages/client/ui-renderer/tests/scoped-slots.client.spec.tsx)在更换渲染器和 Host 时复用同一注册项，并统计父组件连续更新时的订阅次数。[Factory 测试](../../../../packages/client/ui-renderer/tests/factory-slots.client.spec.tsx)在记忆化父组件下安装和撤回根贡献。[注册表测试](../../../../packages/client/runtime/tests/slots-service.client.spec.ts)延迟消费者清理，检查早期和晚期建立的声明都保留至指定时间。
