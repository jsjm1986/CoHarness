// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { EditorView } from '@codemirror/view'
import { language } from '@codemirror/language'
import { getSearchQuery, SearchQuery, setSearchQuery } from '@codemirror/search'
import SourcePage from '../src/client/components/source.tsx'

afterEach(cleanup)

it.each([
  ['data.JSON', 'json', '{"version": 1}'],
  ['script.py', 'python', 'print(1)'],
  ['view.css', 'css', 'body { color: red }'],
  ['card.tsx', 'typescript', 'const el = <div />'],
  ['app.js', 'javascript', 'const app = 1'],
] as const)('shows %s at the authorized line offset as read-only source', (path, syntax, text) => {
  const ui = render(<SourcePage path={path} text={text} offset={71} className={undefined} />)
  const content = ui.getByRole('textbox', { name: path })
  expect(content.getAttribute('aria-readonly')).toBe('true')
  expect(content.getAttribute('contenteditable')).toBe('false')
  const editor = EditorView.findFromDOM(content)!
  expect(editor.state.readOnly).toBe(true)
  expect(editor.state.facet(language)?.name).toBe(syntax)
  expect(editor.state.doc.toString()).toBe(text)
  expect(ui.getByText('71')).toBeTruthy()
})

it('retains the editor on a layout change and releases its search state on a new page', () => {
  const path = 'file.ts', text = 'const selected = 1'
  const ui = render(<SourcePage path={path} text={text} offset={71} className={undefined} />)
  const content = ui.getByRole('textbox', { name: path })
  const editor = EditorView.findFromDOM(content)!
  editor.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'selected' })) })
  ui.rerender(<SourcePage path={path} text={text} offset={71} className="full" />)
  expect(ui.getByRole('textbox', { name: path })).toBe(content)
  expect(getSearchQuery(editor.state).search).toBe('selected')
  ui.rerender(<SourcePage path={path} text="next page" offset={72} className={undefined} />)
  expect(content.isConnected).toBe(false)
  expect(ui.getByText('72')).toBeTruthy()
  expect(ui.queryByText('71')).toBeNull()
  const next = ui.getByRole('textbox', { name: path })
  expect(getSearchQuery(EditorView.findFromDOM(next)!.state).search).toBe('')
  ui.unmount()
  expect(next.isConnected).toBe(false)
})
