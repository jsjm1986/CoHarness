/**
 * Scrollback extraction and native xterm.js clickable URL link provider for
 * the right-sidebar terminal without external addon dependencies.
 */

import type { IDisposable, ILink, Terminal } from '@xterm/xterm'

const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/gu
const TRAILING_PUNCTUATION = /[.,;:!?]+$/u

/**
 * Read every visible and scrollback line from an xterm active buffer.
 * @param xterm - mounted xterm.js instance.
 * @returns plain UTF-8 text with trailing blank lines trimmed.
 */
export function readTerminalScrollback(xterm: { readonly buffer?: Terminal['buffer'] }): string {
  const active = xterm.buffer?.active
  if (active === undefined) return ''
  const lines: string[] = []
  for (let index = 0; index < active.length; index += 1) {
    const line = active.getLine(index)
    lines.push(line === undefined ? '' : line.translateToString(true))
  }
  while (lines.length > 0 && lines.at(-1) === '') lines.pop()
  return lines.join('\n')
}

/**
 * Find clickable `http(s)://` ranges in one 1-based terminal buffer line.
 * @param text - plain text of the buffer line.
 * @param lineNumber - 1-based buffer line number expected by xterm.
 * @param open - callback invoked when the user activates a link.
 * @returns xterm link descriptors for that line.
 */
export function findTerminalLinks(
  text: string,
  lineNumber: number,
  open: (url: string) => void,
): ILink[] {
  const links: ILink[] = []
  URL_PATTERN.lastIndex = 0
  let match = URL_PATTERN.exec(text)
  while (match !== null) {
    const cleaned = match[0].replace(TRAILING_PUNCTUATION, '')
    const startX = match.index + 1
    const endX = match.index + cleaned.length
    links.push({
      text: cleaned,
      range: { start: { x: startX, y: lineNumber }, end: { x: endX, y: lineNumber } },
      activate: () => { open(cleaned) },
    })
    match = URL_PATTERN.exec(text)
  }
  return links
}

/**
 * Register a native xterm.js link provider that opens `http(s)://` links in a
 * new browser tab with `noopener,noreferrer`.
 * @param xterm - mounted xterm.js instance.
 * @param open - optional navigation override for tests.
 * @returns disposable detaching the provider.
 */
export function registerTerminalLinkProvider(
  xterm: Partial<Pick<Terminal, 'buffer' | 'registerLinkProvider'>>,
  open: (url: string) => void = (url) => { window.open(url, '_blank', 'noopener,noreferrer') },
): IDisposable {
  if (typeof xterm.registerLinkProvider !== 'function') return { dispose: () => {} }
  return xterm.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const line = xterm.buffer?.active.getLine(bufferLineNumber - 1)
      if (line === undefined) {
        callback(undefined)
        return
      }
      const links = findTerminalLinks(line.translateToString(true), bufferLineNumber, open)
      callback(links.length > 0 ? links : undefined)
    },
  })
}
