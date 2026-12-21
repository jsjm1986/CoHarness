/** Simplified Chinese copy for account collaboration settings. */
export const zh = {
  nav: '跨对话通信',
  loading: '正在加载…',
  retry: '重试',
  enabled: '启用跨对话通信',
  enabledHint: '在当前对话中直接告诉智能体要找哪个对话协作。默认仅限同一项目中自己的其他对话。',
  crossProject: '允许跨项目',
  crossProjectHint: '允许智能体联系自己在其他项目中的对话。',
  collaborators: '允许协作者',
  collaboratorsHint: '双方开启后，允许智能体联系同一共享项目中有写入权限的协作者对话。',
  saving: '正在保存…',
  readFailed: '无法加载跨对话通信设置，请重试。',
  saveFailed: '无法确认设置是否已保存，请重新加载以查看当前设置。',
  reload: '重新加载',
} satisfies Record<string, string>

/** Keys installed under the thread messaging locale namespace. */
export type MessagingKey = keyof typeof zh

/** English copy for the same controls. */
export const en = {
  nav: 'Cross-chat messaging',
  loading: 'Loading…',
  retry: 'Retry',
  enabled: 'Enable cross-chat messaging',
  enabledHint: 'Ask your agent to work with a named chat. By default, only your other chats in this project are eligible.',
  crossProject: 'Allow other projects',
  crossProjectHint: 'Allow your agent to contact your chats in other projects.',
  collaborators: 'Allow collaborators',
  collaboratorsHint: 'Both people must opt in. Your agent can contact writable chats in the same shared project.',
  saving: 'Saving…',
  readFailed: 'Could not load cross-chat messaging settings. Try again.',
  saveFailed: 'Could not confirm that the settings were saved. Reload to check the current values.',
  reload: 'Reload',
} satisfies Record<MessagingKey, string>
