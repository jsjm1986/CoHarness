/** Browser text for the side conversation command, activity and menu. */
export const NS = 'sidechat'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Labels used by the side conversation controls. */
    'sidechat': keyof typeof zh
  }
}

/** Chinese labels. */
export const zh = {
  title: '侧边对话',
  command: '新建侧边对话',
  description: '从最近完成的轮次分支，在右侧栏继续',
  noSession: '请先打开一个已完成首轮的会话',
  unavailable: '当前运行环境未启用侧边对话，或当前会话尚未完成首轮对话。',
  failed: '无法完成操作，请检查会话状态和权限。',
  openFailed: '侧边对话已存在，请从会话列表打开。',
  copy: '复制会话 ID',
  copied: '已复制会话 ID',
  archive: '归档',
  confirm: '确认归档',
  undo: '撤销归档',
  rename: '重命名',
  save: '保存',
  cancel: '取消',
  close: '关闭',
  insert: '引用到主对话',
  inserted: '已加入主对话草稿',
}

/** English labels. */
export const en: Record<keyof typeof zh, string> = {
  title: 'Side conversations',
  command: 'New side conversation',
  description: 'Branch from the last completed turn and continue in the right sidebar',
  noSession: 'Open a conversation with a completed turn first',
  unavailable: 'Side conversations are unavailable on this runtime or before a completed turn.',
  failed: 'Could not complete the action. Check the conversation and your permissions.',
  openFailed: 'Open this side conversation from the session list.',
  copy: 'Copy session ID',
  copied: 'Copied session ID',
  archive: 'Archive',
  confirm: 'Confirm archive',
  undo: 'Undo archive',
  rename: 'Rename',
  save: 'Save',
  cancel: 'Cancel',
  close: 'Close',
  insert: 'Quote in main conversation',
  inserted: 'Added to the main conversation draft',
}
