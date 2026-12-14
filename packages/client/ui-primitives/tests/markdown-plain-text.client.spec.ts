import { describe, expect, it } from 'vitest'
import { extractMarkdownPlainText } from '@deepseek-ai/dsh-client-ui-primitives'

const MARKDOWN = [
  '# Release notes',
  '',
  'First **paragraph** with [a link](https://example.com) and ![diagram](diagram.png).',
  '',
  '- shipped',
  '- `verified`',
  '',
  '```ts',
  'const ready = true',
  '```',
].join('\n')

describe('extractMarkdownPlainText', () => {
  it('projects the complete GFM document without presentation syntax', () => {
    expect(extractMarkdownPlainText(MARKDOWN)).toBe([
      'Release notes',
      '',
      'First paragraph with a link and diagram.',
      '',
      'shipped',
      'verified',
      '',
      'const ready = true',
    ].join('\n'))
  })

  it('selects the first visible line or first semantic paragraph', () => {
    expect(extractMarkdownPlainText(MARKDOWN, { mode: 'first-line' })).toBe('Release notes')
    expect(extractMarkdownPlainText(MARKDOWN, { mode: 'first-paragraph' }))
      .toBe('First paragraph with a link and diagram.')
  })

  it('ends a title at a hard break but folds soft wraps and paragraph summaries', () => {
    const source = 'Soft\nwrap with **bold**  \nnext'
    expect(extractMarkdownPlainText(source, { mode: 'first-line' })).toBe('Soft wrap with bold')
    expect(extractMarkdownPlainText('> first\\\n> second', { mode: 'first-line' })).toBe('first')
    expect(extractMarkdownPlainText(source, { mode: 'first-paragraph' })).toBe('Soft wrap with bold next')
  })

  it('retains empty outer columns of GFM tables', () => {
    const source = '| | name | |\n|---|---|---|\n| | middle | |'
    expect(extractMarkdownPlainText(source)).toBe('\tname\t\n\tmiddle\t')
  })

  it('preserves fenced indentation and blank lines within code', () => {
    const code = '  if (ready) {\n    go()\n\n\n  }'
    expect(extractMarkdownPlainText(['~~~ts', code, '~~~'].join('\n'))).toBe(code)
  })

  it('preserves raw HTML while removing Markdown presentation markup', () => {
    const block = [
      '<background-job-complete id="trajectory-ui-watch">',
      'Command: pnpm test',
      'Exit code: 0',
      '</background-job-complete>',
    ].join('\n')
    expect(extractMarkdownPlainText(block)).toBe(block)
    expect(extractMarkdownPlainText('**Status:** <span data-state="ok">ready</span>'))
      .toBe('Status: <span data-state="ok">ready</span>')
    expect(extractMarkdownPlainText(block, { mode: 'first-paragraph' }))
      .toBe('<background-job-complete id="trajectory-ui-watch">')
    expect(extractMarkdownPlainText(block, { omitHtml: true })).toBe('')
    expect(extractMarkdownPlainText('Use <span>the</span> `Box<T>` when x < y and z > y', { omitHtml: true }))
      .toBe('Use the Box<T> when x < y and z > y')
  })

  it('projects GFM tables, references, hard breaks, and block structure', () => {
    const markdown = [
      '> first\\',
      '> second with ![diagram][asset] and <span>visible</span>',
      '',
      '---',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| alpha | `1` |',
      '',
      '[asset]: diagram.png',
    ].join('\n')
    expect(extractMarkdownPlainText(markdown)).toBe([
      'first second with diagram and <span>visible</span>',
      '',
      'Name\tValue',
      'alpha\t1',
    ].join('\n'))
  })
})
