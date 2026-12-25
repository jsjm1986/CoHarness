/** Copy owned by the sidebar terminal feature. */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    sidebarTerminal: keyof typeof zh
  }
}

/** Simplified Chinese terminal copy. */
export const zh = {
  agentTitle: '智能体终端', agentNone: '此会话暂无可交互的智能体终端。', agentRefresh: '刷新输出',
  agentInput: '发送到现有终端', agentTake: '接管并发送', agentSend: '发送', handBack: '交还给智能体',
  agentNotice: '输出对智能体可见，请勿输入密码。关闭此窗口不会交还控制权。', agentDenied: '操作未确认，请先刷新并检查终端状态。',

  recoveryFailed: '恢复终端失败：{message}', retryRecovery: '重试恢复终端',
  shell: '选择 Shell', shellLoading: '正在读取 Shell…', shellEmpty: '没有可用的 Shell', description: '在会话工作区运行命令',
  title: '终端', new: '新建终端', loading: '正在读取终端环境…', creating: '正在启动…',
  connecting: '正在连接…', disconnected: '连接已断开。', reconnect: '重新连接',
  inputUnconfirmed: '部分输入的送达状态未确认。没有自动重发，请先查看终端输出。',
  dismissNotice: '关闭提示',
  renameFailed: '终端改名失败，请重新改名。',
  readonly: '此页面当前只读。', control: '接管输入',
  closed: '终端已关闭。', exited: '进程已退出（{code}）', failed: '终端错误：{message}',
  forbidden: '此账户没有终端使用所需的用户资格或可写项目权限。',
  rename: '终端名称', renameAction: '重命名终端', unavailable: '不可用', retry: '重试',
  copyOutput: '复制输出', paste: '粘贴', exportOutput: '导出输出 (.txt)', saveOutput: '保存输出到我的文档',
  cleanupFailed: '终端「{title}」未能结束：{message}',
  pendingCreation: '上次创建终端的结果尚未确认。', continueCreation: '继续创建',
  missingTerminal: '此终端已不存在，请新建终端。',
  inputFull: '输入缓冲区已满，请重新连接后重试。',
  attachmentEnded: '终端连接已结束，请重新连接。',
  invalidOutput: '终端画面传输异常，请重新连接。',
  terminalLimit: '终端数量已达上限，请关闭不用的终端后重试。已退出的终端也计入数量。',
} satisfies Record<string, string>

/** English terminal copy. */
export const en = {
  agentTitle: 'Agent terminals', agentNone: 'No interactive Agent terminals in this Session.', agentRefresh: 'Refresh output',
  agentInput: 'Send to this terminal', agentTake: 'Take control and send', agentSend: 'Send', handBack: 'Hand back to Agent',
  agentNotice: 'The Agent can read output. Do not enter passwords. Closing this window keeps control with you.',
  agentDenied: 'Operation unconfirmed. Refresh and check the terminal before continuing.',

  recoveryFailed: 'Terminal recovery failed: {message}', retryRecovery: 'Retry terminal recovery',
  shell: 'Choose shell', shellLoading: 'Loading shells…', shellEmpty: 'No shells available', description: 'Run commands in the Session workspace',
  title: 'Terminal', new: 'New terminal', loading: 'Reading terminal environment…', creating: 'Starting…',
  connecting: 'Connecting…', disconnected: 'Disconnected.', reconnect: 'Reconnect',
  inputUnconfirmed: 'Delivery of some input is unconfirmed. It was not resent. Check the terminal output first.',
  dismissNotice: 'Dismiss notice',
  renameFailed: 'Could not rename the terminal. Try renaming it again.',
  readonly: 'This view is read-only.', control: 'Take control',
  closed: 'Terminal closed.', exited: 'Process exited ({code})', failed: 'Terminal error: {message}',
  forbidden: 'This account lacks the user qualification or a writable project permission required for terminal access.',
  rename: 'Terminal name', renameAction: 'Rename terminal', unavailable: 'Unavailable', retry: 'Retry',
  copyOutput: 'Copy output', paste: 'Paste', exportOutput: 'Export output (.txt)', saveOutput: 'Save output to My Documents',
  cleanupFailed: 'Terminal “{title}” could not be ended: {message}',
  pendingCreation: 'Terminal creation was not confirmed.', continueCreation: 'Continue creation',
  missingTerminal: 'This terminal no longer exists. Open a new terminal.',
  inputFull: 'The input buffer is full. Reconnect and try again.',
  attachmentEnded: 'The terminal connection ended. Reconnect to continue.',
  invalidOutput: 'The terminal screen could not be received. Reconnect to recover it.',
  terminalLimit: 'The terminal limit has been reached. Close unused terminals and try again. Exited terminals also count toward the limit.',
} satisfies Record<keyof typeof zh, string>
