/** Web dictionaries for the chrome around a mod's band; the mods' own content is theirs. */

/** Locale namespace owned by the mods band. */
export const NS = 'claude-code-mods'

/** Simplified Chinese dictionary and key source. */
export const zh = {
  band: 'Claude Code 模组',
  pressing: '正在处理…',
  'press.failed': '按钮操作失败：{message}',
  'press.stale': '操作未执行。面板已刷新，请查看当前按钮。',
} satisfies Record<string, string>

/** Mods band locale key union. */
export type ModsBandKey = keyof typeof zh

/** English dictionary checked against the Chinese key set. */
export const en = {
  band: 'Claude Code mods',
  pressing: 'Working…',
  'press.failed': 'The button failed: {message}',
  'press.stale': 'The action did not run. Check the buttons on the refreshed panel.',
} satisfies Record<ModsBandKey, string>
