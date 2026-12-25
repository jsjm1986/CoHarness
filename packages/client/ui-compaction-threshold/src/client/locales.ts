/** `compactionThreshold` namespace dictionaries. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'title': '自动压缩位置',
  'position': '~{tokens}（{percent}%）',
  'reply': '单次回复最多约 {tokens}',
  'automatic': '自动',
  'pending': '当前任务结束后改为 {position}',
  'pending.automatic': '自动位置',
  'reset': '恢复自动',
  'setDefault': '设为我的默认',
  'isDefault': '新对话也用这个位置',
  'confirm.idle': '下次发送时会压缩，约 {from} → {to}，较早内容将变成摘要。',
  'confirm.running': '当前任务结束后，下次发送时会压缩，约 {from} → {to}，较早内容将变成摘要。',
  'confirm.apply': '确定',
  'confirm.cancel': '取消',
  'fixed': '当前模型的上下文太小，无法调节，约 {tokens} 时自动压缩。',
  'fixed.none': '当前模型的上下文太小，无法调节，用满后才会压缩。',
  'readOnly': '你在此会话中没有修改权限。',
  'paused': '多次压缩失败，已暂停。可用 /compact 手动压缩，或换一个位置重试。',
  'error.read': '暂时无法读取自动压缩位置。',
  'error.write': '没有保存成功：{message}',
  'change.percent': '{name} 将自动压缩位置改为 {percent}%',
  'change.automatic': '{name} 将自动压缩位置恢复为自动',
  'change.afterTurn': '当前任务结束后生效',
} satisfies Record<string, string>

/** The compaction-position namespace key union. */
export type CompactionThresholdKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'title': 'Compact at',
  'position': '~{tokens} ({percent}%)',
  'reply': 'Replies up to ~{tokens}',
  'automatic': 'Automatic',
  'pending': 'Changes to {position} when this task ends',
  'pending.automatic': 'automatic',
  'reset': 'Use automatic',
  'setDefault': 'Make my default',
  'isDefault': 'New chats use this too',
  'confirm.idle': 'Your next message will compact the context, ~{from} → {to}. Earlier content becomes a summary.',
  'confirm.running': 'After this task ends, your next message will compact the context, ~{from} → {to}. Earlier content becomes a summary.',
  'confirm.apply': 'Confirm',
  'confirm.cancel': 'Cancel',
  'fixed': 'This model\'s context is too small to adjust. It compacts at ~{tokens}.',
  'fixed.none': 'This model\'s context is too small to adjust. It compacts only when full.',
  'readOnly': 'You cannot change this conversation.',
  'paused': 'Paused after repeated failures. Run /compact, or pick another position to try again.',
  'error.read': 'The compaction position is unavailable right now.',
  'error.write': 'Not saved: {message}',
  'change.percent': '{name} set automatic compaction to {percent}%',
  'change.automatic': '{name} set automatic compaction back to automatic',
  'change.afterTurn': 'takes effect when this task ends',
} satisfies Record<CompactionThresholdKey, string>
