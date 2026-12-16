/** Current-account desktop confirmation text. */
export const desktopZh = {
  startPreview: '预览当前窗口', stopPreview: '停止预览', previewImage: '仅本人可见的窗口预览',
  previewFailed: '窗口预览已停止，请重新检查桌面权限。',
  title: '桌面使用确认', open: '桌面权限', close: '关闭', refresh: '重新检查', loading: '正在核验桌面权限…',
  description: '确认后，此根会话内的子智能体和 PTC 可以共享你的确认。新增参与者、另一根会话或桌面变化时需要重新确认。',
  root: '根会话', node: '运行节点', desktop: '桌面', account: '当前账户',
  granted: '你已确认此根会话使用该桌面。', unconfirmed: '你尚未确认此根会话使用该桌面。',
  ineligible: '此账户、项目或会话尚不满足桌面使用条件。请联系管理员核验资格。',
  unavailable: '此运行节点尚未配置受管桌面。', failed: '无法完成桌面确认，请刷新状态后重试。',
  headless: '当前服务器未检测到图形桌面，无法使用原生 Computer Use。请由管理员配置可用桌面；文件、终端和无头浏览器可独立使用。',
  disabled: '管理员已在此运行环境的配置中关闭原生 Computer Use。',
  statusConfirmed: '已确认', statusPending: '待确认', statusUnavailable: '不可用',
  disconnected: '连接中断，桌面确认已暂停。', confirm: '确认使用此桌面', withdraw: '撤回我的确认', saving: '正在保存…',
}
/** English keys match the current-account confirmation text. */
export const desktopEn: Record<keyof typeof desktopZh, string> = {
  startPreview: 'Preview current window', stopPreview: 'Stop preview', previewImage: 'Private window preview',
  previewFailed: 'Preview stopped. Check desktop access again.',
  title: 'Desktop confirmation', open: 'Desktop access', close: 'Close', refresh: 'Check again', loading: 'Checking desktop access…',
  description: 'Your confirmation is shared with child agents and PTC within this root session. New participants, another root or a changed desktop require confirmation again.',
  root: 'Root session', node: 'Execution node', desktop: 'Desktop', account: 'Current account',
  granted: 'You confirmed this root session may use this desktop.', unconfirmed: 'You have not confirmed this root session may use this desktop.',
  ineligible: 'This account, project or session is not eligible for desktop access. Ask an administrator to check its permissions.',
  unavailable: 'This runtime has no managed desktop configured.', failed: 'Desktop confirmation could not be completed. Refresh its status and retry.',
  headless: 'No graphical desktop was detected on this server. Native Computer Use is unavailable. Ask an administrator to configure a desktop; files, terminals and headless browsers remain independent.',
  disabled: 'Native Computer Use is disabled in this runtime configuration.',
  statusConfirmed: 'Confirmed', statusPending: 'Pending', statusUnavailable: 'Unavailable',
  disconnected: 'Connection lost. Desktop confirmation is paused.', confirm: 'Confirm this desktop', withdraw: 'Withdraw my confirmation', saving: 'Saving…',
}
/** Keys for the confirmation slot namespace. */
export type DesktopKey = keyof typeof desktopZh
