/** Copy owned by the remote-desktop sidebar feature. */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    remoteDesktop: keyof typeof zh
  }
}

/** Simplified Chinese remote-desktop copy. */
export const zh = {
  title: '远程桌面', connecting: '正在读取桌面状态…', retry: '重试',
  consentTitle: '确认远程桌面访问',
  consentView: '你将实时查看 {node} 的桌面画面。',
  consentControl: '你将实时查看并操控 {node} 的桌面。',
  consentRecording: '此会话将被管理员录制。',
  consentAction: '确认并连接', attaching: '正在建立连接…',
  viewOnly: '仅查看', control: '可操控', disconnect: '断开连接', reconnect: '重新连接',
  zoom: '缩放', zoomFit: '适应', zoomActual: '1:1', zoomActualHint: '原始像素，超出视口可拖动平移',
  quality: '画质', quality_sharp: '清晰', quality_balanced: '均衡', quality_smooth: '流畅',
  ctrlAltDel: 'Ctrl+Alt+Del', ctrlAltDelHint: '向远端发送 Ctrl+Alt+Delete',
  fullscreen: '全屏', exitFullscreen: '退出全屏',
  desktop: '桌面', unavailable: '此桌面当前不可连接。请确认目标提供图形桌面且 VNC 服务已配置并运行；无 GUI 的服务器不能直接共享本机屏幕。',
  forbidden: '你没有此远程桌面的访问授权，请联系管理员开通。',
  consentRequired: '授权已变更，请重新确认。',
  stale: '此桌面目标已失效，请刷新后重试。',
  failed: '远程桌面失败：{message}',
  closed: '连接已断开。',
  credentialsTitle: '输入桌面登录凭证', username: '用户名', password: '密码',
  credentialsAction: '登录',
  connectTitle: '连接远程桌面', connectDescription: '选择一个已授权的目标',
  targetsLoading: '正在读取已授权的目标…', targetsEmpty: '暂无可用目标，请联系管理员开通。',
  targetsFailed: '无法读取授权目标，请稍后重试。', recording: '录制',
  screenshot: '截屏', screenshotDownload: '下载截屏 (.png)', screenshotSave: '保存截屏到我的文档',
  screenshotFailed: '未能获取桌面画面，请稍后重试',
  clipboard: '剪贴板', clipboardPlaceholder: '输入要发送到远程桌面的文本…', clipboardSend: '发送到远端',
  clipboardReceived: '远端剪贴板', clipboardEmpty: '尚未收到远端剪贴板内容',
  clipboardCopy: '复制', clipboardCopied: '已复制', clipboardClose: '关闭剪贴板',
} satisfies Record<string, string>

/** English remote-desktop copy. */
export const en = {
  title: 'Remote desktop', connecting: 'Reading desktop status…', retry: 'Retry',
  consentTitle: 'Confirm remote desktop access',
  consentView: 'You will view the desktop of {node} in real time.',
  consentControl: 'You will view and control the desktop of {node} in real time.',
  consentRecording: 'This session will be recorded by an administrator.',
  consentAction: 'Confirm and connect', attaching: 'Establishing the connection…',
  viewOnly: 'View only', control: 'Control', disconnect: 'Disconnect', reconnect: 'Reconnect',
  zoom: 'Zoom', zoomFit: 'Fit', zoomActual: '1:1', zoomActualHint: 'Native pixels; drag to pan beyond the viewport',
  quality: 'Quality', quality_sharp: 'Sharp', quality_balanced: 'Balanced', quality_smooth: 'Smooth',
  ctrlAltDel: 'Ctrl+Alt+Del', ctrlAltDelHint: 'Send Ctrl+Alt+Delete to the remote session',
  fullscreen: 'Fullscreen', exitFullscreen: 'Exit fullscreen',
  desktop: 'Desktop', unavailable: 'This desktop cannot be connected now. Check that the target provides a graphical desktop and a configured, running VNC service; a server without a GUI cannot share a local screen.',
  forbidden: 'You have no access grant for this remote desktop; ask an administrator.',
  consentRequired: 'The grants changed; confirm again.',
  stale: 'This desktop target is stale; refresh and try again.',
  failed: 'Remote desktop failed: {message}',
  closed: 'The connection closed.',
  credentialsTitle: 'Enter the desktop credentials', username: 'Username', password: 'Password',
  credentialsAction: 'Sign in',
  connectTitle: 'Connect to a remote desktop', connectDescription: 'Pick an authorized target',
  targetsLoading: 'Reading your authorized targets…', targetsEmpty: 'No targets available; ask an administrator.',
  targetsFailed: 'Could not read your authorized targets; retry later.', recording: 'Recording',
  screenshot: 'Screenshot', screenshotDownload: 'Download screenshot (.png)', screenshotSave: 'Save screenshot to My Documents',
  screenshotFailed: 'Could not capture the desktop frame; try again',
  clipboard: 'Clipboard', clipboardPlaceholder: 'Enter text to send to the remote desktop…', clipboardSend: 'Send to remote',
  clipboardReceived: 'Remote clipboard', clipboardEmpty: 'No remote clipboard text received yet',
  clipboardCopy: 'Copy', clipboardCopied: 'Copied', clipboardClose: 'Close clipboard',
} satisfies Record<keyof typeof zh, string>
