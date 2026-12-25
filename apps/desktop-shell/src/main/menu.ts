/** Application menu: server management entries plus the clipboard roles the web content relies on. */
import { app, Menu, type MenuItemConstructorOptions } from 'electron'

export interface MenuDeps {
  readonly openLauncher: (focusAddForm?: boolean) => void
  readonly isZh: boolean
}

function t(isZh: boolean, zh: string, en: string): string {
  return isZh ? zh : en
}

/** Install the application menu. The Edit menu is load-bearing: without its roles macOS
 *  gives web content no working copy/paste accelerators. */
export function installMenu(deps: MenuDeps): void {
  const zh = deps.isZh
  const template: MenuItemConstructorOptions[] = []

  if (process.platform === 'darwin') {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: t(zh, '服务器列表', 'Server List'), accelerator: 'CmdOrCtrl+Shift+L', click: () => { deps.openLauncher(false) } },
        { label: t(zh, '添加服务器…', 'Add Server…'), accelerator: 'CmdOrCtrl+Shift+A', click: () => { deps.openLauncher(true) } },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  }

  const serverEntries: MenuItemConstructorOptions[] = [
    { label: t(zh, '服务器列表', 'Server List'), accelerator: 'CmdOrCtrl+Shift+L', click: () => { deps.openLauncher(false) } },
    { label: t(zh, '添加服务器…', 'Add Server…'), accelerator: 'CmdOrCtrl+Shift+A', click: () => { deps.openLauncher(true) } },
  ]
  // macOS carries the entries in the application menu; other platforms file them under File.
  template.push({
    label: t(zh, '文件', 'File'),
    submenu: process.platform === 'darwin'
      ? [{ role: 'close' }]
      : [...serverEntries, { type: 'separator' }, { role: 'quit', label: t(zh, '退出', 'Exit') }],
  })

  template.push({
    label: t(zh, '编辑', 'Edit'),
    submenu: [
      { role: 'undo', label: t(zh, '撤销', 'Undo') },
      { role: 'redo', label: t(zh, '重做', 'Redo') },
      { type: 'separator' },
      { role: 'cut', label: t(zh, '剪切', 'Cut') },
      { role: 'copy', label: t(zh, '拷贝', 'Copy') },
      { role: 'paste', label: t(zh, '粘贴', 'Paste') },
      { role: 'selectAll', label: t(zh, '全选', 'Select All') },
    ],
  })

  template.push({
    label: t(zh, '视图', 'View'),
    submenu: [
      { role: 'reload', label: t(zh, '重新加载', 'Reload') },
      { role: 'toggleDevTools', label: t(zh, '开发者工具', 'Developer Tools') },
      { type: 'separator' },
      { role: 'resetZoom', label: t(zh, '实际大小', 'Actual Size') },
      { role: 'zoomIn', label: t(zh, '放大', 'Zoom In') },
      { role: 'zoomOut', label: t(zh, '缩小', 'Zoom Out') },
      { type: 'separator' },
      { role: 'togglefullscreen', label: t(zh, '全屏', 'Full Screen') },
    ],
  })

  template.push({
    label: t(zh, '窗口', 'Window'),
    role: 'windowMenu',
  })

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
