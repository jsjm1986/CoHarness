import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import css from './ChatView.module.css'

interface Choice {
  left: number
  top: number
  text: string
}

function choice(root: HTMLElement): Choice | undefined {
  const selection = root.ownerDocument.getSelection()
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const start = range.startContainer
  const body = (start instanceof Element ? start : start.parentElement)?.closest('[data-quote-source]')
  if (!body || !root.contains(body)) return
  for (const excluded of body.querySelectorAll('[data-quote-exclude]')) {
    if (range.intersectsNode(excluded)) return
  }
  if (!body.contains(range.endContainer)) {
    // Triple-click may put the end immediately after the final paragraph.
    // Accept that empty suffix only. Never combine unrelated messages.
    const extra = range.cloneRange()
    extra.setStartAfter(body)
    if (extra.toString().trim() !== '') return
  }
  const text = selection.toString().replace(/\r\n?/g, '\n').trim()
  if (!text) return
  const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
  const edge = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
    ? rects[0] : rects.at(-1)
  if (!edge || edge.bottom < 0 || edge.top > window.innerHeight) return
  const left = Math.max(8, Math.min(window.innerWidth - 160, edge.left))
  const top = edge.top >= 44 ? edge.top - 40 : edge.bottom + 4
  return { left, top, text }
}

/**
 * Offer a quote for a selection within one visible message. Native Selection
 * preserves visual line breaks and inline code across nested Markdown nodes.
 * @param props - transcript root, scoped draft writer and translated action.
 * @returns an action anchored to the final selected rectangle.
 */
export function SelectionQuote({ root, append, label }: {
  root: RefObject<HTMLElement | null>
  append: (value: string) => boolean
  label: string
}) {
  const [picked, setPicked] = useState<Choice>()
  useEffect(() => {
    const update = () => { if (root.current) setPicked(choice(root.current)) }
    const hide = () => { setPicked(undefined) }
    document.addEventListener('selectionchange', update)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      document.removeEventListener('selectionchange', update)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [root])
  if (!picked) return null
  return createPortal(<button type="button" className={css.quote} data-quote-action=""
    style={{ left: picked.left, top: picked.top }}
    onMouseDown={(event) => { event.preventDefault() }}
    onClick={() => {
      const current = root.current && choice(root.current)
      if (!current || current.text !== picked.text) return
      const quoted = current.text.split('\n').map(line => `> ${line}`).join('\n')
      if (append(quoted + '\n\n')) {
        document.getSelection()?.removeAllRanges()
        setPicked(undefined)
      }
    }}>{label}</button>, document.body)
}
