/** Contrast-aware styling for xterm's DOM cursor, independent of its ANSI palette. */
import type { IDisposable, Terminal } from '@xterm/xterm'

/* oxlint-disable typescript/no-non-null-assertion -- The mounted xterm DOM supplies elements and sRGB channels. */

/**
 * Keep the cursor visible on default, indexed, true-color and inverse cell backgrounds.
 * @param terminal - opened DOM-rendered emulator.
 * @param node - screen root containing the emulator and scoped cursor CSS variables.
 * @param palette - current cursor color and effective palette revision.
 * @returns listener disposer; no terminal input or palette changes are emitted.
 */
export function observeTerminalCursor(
  terminal: Terminal, node: HTMLElement, palette: { readonly cursor: string; readonly revision: number },
): IDisposable {
  let lastCursor: HTMLElement | null = null
  let lastClassName = ''
  let lastCssText = ''
  let lastRevision = -1
  let lastFill = ''
  let lastAccent = ''
  let lastBg = ''
  let lastFg = ''
  let scrollableEl: Element | null = null
  return terminal.onRender(() => {
    const cursor = node.querySelector<HTMLElement>('.xterm-cursor')
    if (cursor === null) {
      lastCursor = null
      return
    }
    const rawPreferred = palette.cursor
    if (cursor === lastCursor
      && cursor.className === lastClassName
      && cursor.style.cssText === lastCssText
      && palette.revision === lastRevision) {
      return
    }
    lastCursor = cursor
    lastCssText = cursor.style.cssText
    lastRevision = palette.revision
    // Removing only the cursor marker exposes the cell's rendered colors, including reverse video.
    cursor.classList.remove('xterm-cursor')
    let background: string
    let foreground: string
    try {
      const style = getComputedStyle(cursor)
      foreground = style.color
      background = opaqueColor(style.backgroundColor, () => {
        if (scrollableEl === null || !node.contains(scrollableEl)) {
          scrollableEl = node.querySelector('.xterm-scrollable-element')
        }
        return getComputedStyle(scrollableEl!).backgroundColor
      })
    } finally { cursor.classList.add('xterm-cursor') }
    lastClassName = cursor.className
    const preferred = opaqueColor(rawPreferred, () => background)
    const backgroundLuminance = luminance(background)
    const preferredLuminance = luminance(preferred)
    // WCAG contrast is 3:1 for the cursor and 4.5:1 for the character inside it.
    const contrast = (Math.max(backgroundLuminance, preferredLuminance) + 0.05) / (Math.min(backgroundLuminance, preferredLuminance) + 0.05)
    const fill = contrast >= 3 ? preferred : backgroundLuminance > 0.179 ? '#000000' : '#ffffff'
    const accent = luminance(fill) > 0.179 ? '#000000' : '#ffffff'
    if (fill !== lastFill) {
      lastFill = fill
      node.style.setProperty('--terminal-cursor', fill)
    }
    if (accent !== lastAccent) {
      lastAccent = accent
      node.style.setProperty('--terminal-cursor-accent', accent)
    }
    if (background !== lastBg) {
      lastBg = background
      node.style.setProperty('--terminal-cursor-cell-background', background)
    }
    if (foreground !== lastFg) {
      lastFg = foreground
      node.style.setProperty('--terminal-cursor-cell-foreground', foreground)
    }
  })
}

// xterm emits sRGB colors; OSC values are normalized to six-digit hex by TerminalTheme.
function luminance(color: string): number {
  const [r, g, b] = colorChannels(color).map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function colorChannels(color: string): number[] {
  return color.startsWith('#')
    ? [color.slice(1, 3), color.slice(3, 5), color.slice(5, 7)].map(value => Number.parseInt(value, 16))
    : color.match(/[\d.]+/gu)!.map(Number)
}

function opaqueColor(color: string, background: () => string): string {
  const channels = colorChannels(color)
  const alpha = channels[3] ?? 1
  if (alpha === 1) return color
  const surface = colorChannels(background())
  const rgb = channels.slice(0, 3).map((channel, index) => Math.round(channel * alpha + surface[index]! * (1 - alpha)))
  return `rgb(${rgb.join(', ')})`
}
