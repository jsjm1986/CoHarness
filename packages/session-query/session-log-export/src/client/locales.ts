/** Locale namespace owned by Session export browser feedback. */
export const NS = 'session-log-download'

/** Simplified-Chinese Session export strings. */
export const zh = {
  'button.desktop': 'Session 日志',
  'button.confirmDownload': '确认下载？',
  'button.mobile': '导出 Session 日志',
  'menu.trigger': '更多导出方式',
  'menu.downloadMarkdown': '下载 Markdown (.md)',
  'menu.saveMarkdown': '保存 Markdown 到我的文档',
  'menu.downloadZip': '下载完整日志 (.zip)',
  'menu.saveZip': '保存完整日志到我的文档',
  'dialog.preparingTitle': '正在导出 Session',
  'dialog.preparingDescription': '正在准备包含当前 Session、子 Session 和附件的 ZIP 文件。',
  'dialog.successTitle': 'Session 导出已开始下载',
  'dialog.successDescription': '浏览器正在下载 Session ZIP 文件。',
  'dialog.errorTitle': 'Session 导出失败',
  'dialog.exportMarkdown': '导出 Markdown',
  'dialog.saveMarkdown': '保存到我的文档',
  'dialog.close': '关闭',
  'dialog.commandFailed': '无法启动 Session 导出。',
} as const

/** English Session export strings. */
export const en: Record<keyof typeof zh, string> = {
  'button.desktop': 'Session log',
  'button.confirmDownload': 'Confirm download?',
  'button.mobile': 'Export Session log',
  'menu.trigger': 'More export options',
  'menu.downloadMarkdown': 'Download Markdown (.md)',
  'menu.saveMarkdown': 'Save Markdown to My Documents',
  'menu.downloadZip': 'Download full log (.zip)',
  'menu.saveZip': 'Save full log to My Documents',
  'dialog.preparingTitle': 'Exporting Session',
  'dialog.preparingDescription': 'Preparing a ZIP containing this Session, its sub-Sessions, and attachments.',
  'dialog.successTitle': 'Session download started',
  'dialog.successDescription': 'The browser is downloading the Session ZIP.',
  'dialog.errorTitle': 'Session export failed',
  'dialog.exportMarkdown': 'Export Markdown',
  'dialog.saveMarkdown': 'Save to My Documents',
  'dialog.close': 'Close',
  'dialog.commandFailed': 'Could not start the Session export.',
}

/** Stable locale keys consumed by the shared modal. */
export type SessionLogDownloadKey = keyof typeof zh
