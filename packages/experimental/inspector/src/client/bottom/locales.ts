/** Localized labels for the NodeJS Inspector bottom panel and command. */
export const zh = {
  title: 'NodeJS 诊断',
  hostOnlyTitle: 'NodeJS 诊断 · 仅 Host',
  toggle: '展开或收起 NodeJS 诊断',
  hostOnlyToggle: '展开或收起 NodeJS 诊断（仅 Host）',
  close: '收起',
  resize: '调整 NodeJS 诊断面板高度',
  frameTitle: 'NodeJS 诊断',
  stalls: '主线程卡顿',
  refresh: '刷新记录',
  empty: '暂无卡顿记录',
  unavailable: '仅在已认证的本地浏览器中提供卡顿记录。',
  download: '下载 CPU 性能记录',
  duration: '{milliseconds} 毫秒',
}

/** English labels checked against the bottom-panel dictionary. */
export const en: Record<keyof typeof zh, string> = {
  title: 'NodeJS Inspector',
  hostOnlyTitle: 'NodeJS Inspector · Host only',
  toggle: 'Toggle NodeJS Inspector',
  hostOnlyToggle: 'Toggle NodeJS Inspector (Host only)',
  close: 'Collapse',
  resize: 'Resize NodeJS Inspector panel',
  frameTitle: 'NodeJS Inspector',
  stalls: 'Main thread stalls',
  refresh: 'Refresh captures',
  empty: 'No stalls captured',
  unavailable: 'Capture records require an authenticated local browser.',
  download: 'Download CPU profile',
  duration: '{milliseconds} ms',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shared Inspector frontend copy. */
    inspectorPanel: keyof typeof zh
  }
}
