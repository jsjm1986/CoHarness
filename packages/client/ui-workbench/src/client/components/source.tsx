/** A read-only editor owns one authorized page and no document history. */
import { useCallback } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers } from '@codemirror/view'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { search, searchKeymap } from '@codemirror/search'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { python } from '@codemirror/lang-python'
import { css as stylesheet } from '@codemirror/lang-css'

function language(path: string) {
  if (/\.json$/iu.test(path)) return json()
  if (/\.py$/iu.test(path)) return python()
  if (/\.css$/iu.test(path)) return stylesheet()
  return javascript({ typescript: /tsx?$/iu.test(path), jsx: /x$/iu.test(path) })
}

/**
 * Display syntax and line numbers relative to the Host page offset.
 * The view lasts until its container detaches or the path, text or offset changes.
 * @param props - source path, authorized text, and one-based first line.
 * @returns a selectable code viewer with page-local search.
 */
export default function SourcePage({ path, text, offset, className }: {
  path: string
  text: string
  offset: number
  className: string | undefined
}) {
  const mount = useCallback((parent: HTMLDivElement) => {
    const view = new EditorView({
      parent,
      doc: text,
      extensions: [
        EditorState.readOnly.of(true), EditorView.editable.of(false),
        EditorView.contentAttributes.of({ 'aria-label': path, 'aria-readonly': 'true', tabindex: '0' }),
        lineNumbers({ formatNumber: value => String(value + offset - 1) }),
        language(path), syntaxHighlighting(defaultHighlightStyle),
        search({ top: true }), keymap.of(searchKeymap),
        EditorView.theme({
          '&': { maxHeight: '65vh', height: '100%', color: 'inherit' },
          '.cm-scroller': { overflow: 'auto', font: 'inherit' },
          '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--dsw-alias-label-caption)' },
        }),
      ],
    })
    return () => { view.destroy() }
  }, [path, text, offset])
  return <div ref={mount} className={className} data-workspace-file-preview />
}
