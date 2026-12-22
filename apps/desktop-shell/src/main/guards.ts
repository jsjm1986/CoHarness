/** Navigation, window-open, and download guards for server content windows. */
import { app, dialog, Notification, shell, type BrowserWindow, type Session, type WebContents } from 'electron'

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

export interface GuardDeps {
  /** Open an additional window for the same server, used for same-origin `_blank` flows. */
  readonly openServerWindow: (targetUrl: string) => void
  /** Browser-window openExternal; injectable for tests. */
  readonly openExternal?: (url: string) => Promise<void>
}

/**
 * Pin one server window to its configured origin.
 * Same-origin top-level navigations proceed; anything else is cancelled and
 * handed to the system browser, so a compromised or malicious server can never
 * march the trusted shell window onto a phishing origin. `_blank` opens with a
 * same-origin target become additional managed windows (the multi-runtime
 * flows rely on this); external targets open in the system browser.
 */
export function attachServerGuards(contents: WebContents, entryOrigin: string, deps: GuardDeps): void {
  const openExternal = deps.openExternal ?? (url => shell.openExternal(url))

  const guard = (targetUrl: string): void => {
    const targetOrigin = originOf(targetUrl)
    if (targetOrigin === entryOrigin) return
    if (targetUrl === 'about:blank') return
    if (targetOrigin !== undefined && (targetOrigin.startsWith('https:') || targetOrigin.startsWith('http:'))) {
      void openExternal(targetUrl)
    }
  }

  contents.on('will-navigate', (event, url) => {
    if (originOf(url) === entryOrigin || url === 'about:blank') return
    event.preventDefault()
    guard(url)
  })
  contents.on('will-redirect', (event, url) => {
    if (originOf(url) === entryOrigin) return
    event.preventDefault()
    guard(url)
  })

  contents.setWindowOpenHandler(({ url }) => {
    if (originOf(url) === entryOrigin) {
      deps.openServerWindow(url)
    } else if (url !== 'about:blank') {
      void openExternal(url)
    }
    return { action: 'deny' }
  })
}

const wiredSessions = new WeakSet<Session>()

/**
 * Give one server partition a download path: every download asks for a save
 * location once, then reports completion through a native notification that
 * reveals the file. Registered once per session even across multiple windows.
 * @param session - the partition session shared by one server's windows.
 * @param parentOf - resolves the window a download item belongs to for the dialog parent.
 */
export function wireDownloadHandling(session: Session, parentOf: (contents: WebContents) => BrowserWindow | undefined): void {
  if (wiredSessions.has(session)) return
  wiredSessions.add(session)
  session.on('will-download', (_event, item, contents) => {
    const parent = parentOf(contents)
    const fileName = item.getFilename() || 'download'
    const options = { defaultPath: `${app.getPath('downloads')}/${fileName}` }
    const picked = parent === undefined
      ? dialog.showSaveDialog(options)
      : dialog.showSaveDialog(parent, options)
    void picked.then(({ filePath, canceled }) => {
      if (canceled || filePath === undefined || filePath === '') {
        item.cancel()
        return
      }
      item.setSavePath(filePath)
      item.once('done', (_doneEvent, state) => {
        if (state !== 'completed') return
        const notification = new Notification({
          title: 'CoHarness',
          body: `${fileName} — 下载完成 / Download complete`,
        })
        notification.on('click', () => shell.showItemInFolder(filePath))
        notification.show()
      })
    }).catch(() => item.cancel())
  })
}
