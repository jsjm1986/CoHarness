# Agent Note: 回收无人使用的文件 Preset 代际

Status: implemented

[English](2026-12-02-retire-file-preset-generations.md) | 中文

## 问题

被替代的文件 Preset 可能持有活跃插件和目录监听器。运行中的 Agent 可能在异步清理期间继续使用这些资源。冷操作也可能等待同一个已挂载组合完成读取。

## 决策

注册表为已加入的 Agent 和带作用域的读取方持有已就绪的常驻代际。文件标记变化、创作删除和 realm 失效会让当前挂载退役。直接加入会共用替代代际的激活过程。继承活跃父 Agent 本地组合的子 Agent 可以持有父级代际，并在父级离开前取得自己的引用。

宿主的历史和技能读取在工作结束前持有作用域租约。Agent 在所属 Cordis 作用域结束后才释放绑定，使并发清理函数仍能使用这些资源。最后一个引用释放后，注册表释放已退役的作用域。当前挂载即使没有活跃读取方或 Agent 也可供后续使用。

## 考虑过的替代方案

**将每次成功校验的挂载保留到 Host 退出。** 即使没有使用者，文件编辑仍会不断创建带有独立监听器的挂载。

**在 Agent 作用域开始清理时释放资源。** Cordis 并发运行同级清理函数。作用域仍可能有清理函数调用 Preset 的注册服务。

## 后果

编辑 Preset 后，如果 Agent 仍依赖不同版本，可能有多个代际同时运行。没有使用者的替代前挂载可以在 Host 运行期间关闭监听器。

## 验证

[挂载回归测试](../../../../packages/preset/agent-preset-registry/tests/mount.spec.ts)使用真实目录监听器和一个暂停完成的 Agent 清理函数。[API Proxy 回归测试](../../../../packages/host/apiproxy/tests/api-proxy-agent-preset.spec.ts)验证读取方在取消期间继续持有租约。
