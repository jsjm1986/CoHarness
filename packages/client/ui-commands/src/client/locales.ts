/** `command` namespace dictionaries (popupSelect shell and composer menu copy). */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'section.add': '添加',
  'section.commands': '指令',
  'label.goal': '目标',
  'label.plan': '计划',
  'label.compact': '压缩',
  'label.permission': '权限',
  'label.export': '下载日志',
  'description.goal': '设置或查看长期任务目标',
  'description.plan': '进入或退出计划模式',
  'description.compact': '压缩以上对话内容',
  'description.permission': '切换权限预设（沙箱模式与审批策略）',
  'description.export': '将当前会话内容导出为 ZIP',
  'token.goal': '目标',
  'token.plan': '计划',
  'token.compact': '压缩',
  'token.permission': '权限',
  'token.export': '导出',
  'search.placeholder': '搜索…',
  'search.aria': '筛选选项',
  'status.loading': '正在加载选项…',
  'status.applying': '正在应用…',
  'status.empty': '无选项',
  'overlay.aria': '/{command} 选项',
  'listbox.aria': '/{command} 匹配项',
  'notice.forbidden': '你没有权限执行 /{command}。',
  'notice.imagesUnsupported': '/{command} 不接受图片附件，请先移除图片',
} satisfies Record<string, string>

/** The command namespace key union. */
export type CommandKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'section.add': 'Add',
  'section.commands': 'Commands',
  'label.goal': 'Goal',
  'label.plan': 'Plan',
  'label.compact': 'Compact',
  'label.permission': 'Permission',
  'label.export': 'Export log',
  'description.goal': 'Set or view the goal for a long-running task',
  'description.plan': 'Enter or leave plan mode',
  'description.compact': 'Compact older conversation history',
  'description.permission': 'Switch the permission preset (sandbox mode and approval policy)',
  'description.export': 'Download this Session log as a ZIP archive',
  'token.goal': 'goal',
  'token.plan': 'plan',
  'token.compact': 'compact',
  'token.permission': 'permission',
  'token.export': 'export',
  'search.placeholder': 'Search…',
  'search.aria': 'Filter options',
  'status.loading': 'Loading options…',
  'status.applying': 'Applying…',
  'status.empty': 'No options',
  'overlay.aria': '/{command} options',
  'notice.forbidden': 'You do not have permission to run /{command}.',
  'listbox.aria': '/{command} matches',
  'notice.imagesUnsupported': '/{command} does not accept image attachments; remove them first',
} satisfies Record<CommandKey, string>
