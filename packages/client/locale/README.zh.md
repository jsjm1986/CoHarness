---
description: "客户端语言选择、偏好持久化和翻译字典注册"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-locale

[English](README.md) | 中文

locale 插件：LocaleRuntime——偏好以 `locale.preference` 存储在 `$DSH_HOME/settings.yaml` 中；若没有显式 Host 值，全新浏览器会暂时使用 `navigator` 请求的第一个已注册语言（先匹配完整标签，再匹配主子标签；若都不匹配，则使用 `en`）。Host 读取在插件激活后执行，因此 settings 服务不可用不会阻塞页面；读取结果会实时替换浏览器暂定值。已保存但尚未注册定义的外部 locale 会等待该定义注册，不会在不可用时成为当前语言。经已认证 Gateway 提供服务的浏览器使用账户级 transport 保存认证成员的选择；只有账户路由明确不支持时才回退到 Host。`locale/change` 仅在切换语言时触发；插件会在激活时以及每次切换时把 `<html lang>` 指向外部语言 id 或内置语言的文档标签。该服务还拥有 ns×locale 字典注册表，实现 slot 系统的 `LocaleFace`，并经 `ctx.slots.installLocale` 自行安装，支撑框架注入的 `t` 标准席位（`Translate`／`TranslateNS` 是 ui-slots 的类型；请从那里导入——本包的再导出仅为字典所有者提供便利）。该持久化边界由[Host settings 支撑的偏好决策](../../../.agents/notes/implemented/bug-fix/2026-08-06-host-backed-web-preferences.zh.md)拥有。偏好保存期间，页面保留已选语言，等账号请求结束后再同步。

本包只内置 `zh` 与 `en`。外部 client 插件通过 `ctx.effect(() => ctx.locale.addLanguage({ id, label, fallback }))` 增加可选语言，并通过 `register(ns, locale, dict)` 增加该语言的字典；定义与字典可以按任意顺序注册。定义卸载后会从选择器移除，正在使用的选择回落到当前可用的浏览器语言或默认语言。外部 id 是 ASCII BCP 47 风格标签。其 fallback 必须已注册，形成的链必须终止于 `en`；未知目标、重复 id 和循环会在注册时失败。每个 key 先在当前语言的命名空间沿链查找，再在 `common` 中重复该链，最后显示 key。类型化 `register(ns, { zh, en })` 形式仍按 `LocaleNamespaceMap` 检查。

## 概述

使用 `dsh-client-locale` 可在 web GUI 中切换内置的英文和中文 locale，或 client 插件添加的语言。用户选择会立即生效。经认证的 Gateway 按账户保存偏好。账户路由不支持时，本地 Host 可将偏好保存在 `$DSH_HOME/settings.yaml` 中。全新浏览器会使用浏览器请求的第一个受支持语言，直到允许读取的已存储偏好到达。插件作者可添加类型化命名空间字典，并通过公开 locale API 翻译；经 slot 渲染的文案无需重新加载即可随语言切换更新。

## 目录

- [语言包注册](#language-pack-registration)
- [设置权限](#settings-authority)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="language-pack-registration"></a>
## 语言包注册

同一命名空间中的语言标识不区分大小写。一批字典中出现重复标识，或标识与已注册字典冲突时，整批注册失败，订阅者不会收到变更通知。

中英文资源错误提示区分资源准入延迟和模型输出超时，并引导用户等待、检查权限或联系管理员。

语言包插件把语言定义和每个已翻译命名空间注册为自身拥有的 effect：

```js
export const inject = ['locale']

export function apply(ctx) {
  ctx.effect(
    () => ctx.locale.addLanguage({ id: 'ja', label: '日本語', fallback: 'en' }),
    'my-locale: language',
  )
  ctx.effect(
    () => ctx.locale.register('common', 'ja', { cancel: 'キャンセル' }),
    'my-locale: common dictionary',
  )
}
```

<a id="settings-authority"></a>
## 设置权限

Language 行跟随绑定的账户级 settings scope；首次视图仍在 loading、scope 不可用或提供方只读时，选择器会禁用。项目运行时不会接管账户偏好，认证成员的选择通过账户 transport 保存，只有账户路由明确不支持时才回退到 Host。`LocaleRuntime.setLocale` 也执行相同的可写视图检查，因此程序化调用无法绕过禁用行发起 mutation；写入失败时会从恢复后的值重新采用状态。字典查询和参数插值仅读取传入对象自身的键。

<a id="model-experience"></a>
## 模型体验

无。locale 服务属于浏览器侧 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **部分界面仍保留内联文案**——设置行、侧边栏、问题作答器和模型选择使用 locale seat；其他包仍直接拥有静态文本。
- **注册表持有的文本只读取一次翻译**——在 slot 渲染路径之外于注册时捕获的文案（例如 command 注册表中的 `/model` 命令描述）在重新注册前保持注册时的语言；slot 渲染的文案随切换实时更新。
- **语言包负责语言特有行为**——注册表提供选择、持久化、浏览器匹配、逐 key 回退和 `<html lang>`；它不增加复数规则或双向布局。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
