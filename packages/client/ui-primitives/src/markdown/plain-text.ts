/**
 * Markdown-to-plain-text projection for compact summaries and labels.
 * Parsing shares the renderer's streaming GFM grammar ({@link parseGfm}), so
 * the projection strips the markup the renderer would draw. By default, raw HTML
 * stays literal, links keep their labels, images keep alt text, and code
 * keeps its source text.
 */

import { parseGfm } from './parse.ts'

/** Amount of parsed Markdown content returned by the extractor. */
export type MarkdownPlainTextMode = 'all' | 'first-line' | 'first-paragraph'

/** Options for {@link extractMarkdownPlainText}. */
export interface MarkdownPlainTextOptions {
  /** Projection boundary; defaults to the complete document. */
  mode?: MarkdownPlainTextMode
  /** Omit raw HTML nodes while retaining code and plain text, as in a review comment. */
  omitHtml?: boolean
}

interface MarkdownNode {
  type: string
  value?: string
  alt?: string
  children?: MarkdownNode[]
}

function omitRawHtml(node: MarkdownNode): void {
  if (node.type === 'html') node.value = ''
  node.children?.forEach(omitRawHtml)
}

function inlineText(node: MarkdownNode): string {
  switch (node.type) {
    case 'text':
      return node.value?.replace(/\r?\n/g, ' ') ?? ''
    case 'inlineCode':
    case 'code':
      return node.value ?? ''
    case 'image':
    case 'imageReference':
      return node.alt ?? ''
    case 'break':
      return '\n'
    case 'html':
      return node.value ?? ''
    default:
      return node.children?.map(inlineText).join('') ?? ''
  }
}

function compactInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function blockText(node: MarkdownNode, preserveBreaks: boolean): string {
  const children = () => node.children?.map(child => blockText(child, preserveBreaks)) ?? []
  switch (node.type) {
    case 'root':
    case 'blockquote':
      return children().filter(Boolean).join('\n\n')
    case 'paragraph':
    case 'heading':
    case 'tableCell': {
      const text = inlineText(node)
      return preserveBreaks ? text.split('\n').map(compactInline).join('\n') : compactInline(text)
    }
    case 'code':
      return node.value ?? ''
    case 'list':
    case 'table':
      return children().filter(Boolean).join('\n')
    case 'listItem':
      return children().filter(Boolean).join(' ')
    case 'tableRow':
      return children().join('\t')
    case 'html':
      return node.value ?? ''
    case 'thematicBreak':
    case 'definition':
      return ''
    default:
      return compactInline(inlineText(node))
  }
}

function findFirstParagraph(node: MarkdownNode): string | undefined {
  if (node.type === 'paragraph') {
    const text = compactInline(inlineText(node))
    if (text !== '') return text
  }
  for (const child of node.children ?? []) {
    const text = findFirstParagraph(child)
    if (text !== undefined) return text
  }
  return undefined
}

function firstVisibleLine(root: MarkdownNode): string {
  return blockText(root, true).split('\n').find(line => line.trim() !== '') ?? ''
}

/**
 * Parse GFM Markdown and remove presentation markup. Raw HTML stays literal unless omitHtml is set.
 * Titles stop at hard breaks. Complete summaries keep code indentation and empty table columns.
 * @param markdown - Markdown source.
 * @param options - How much text to return and whether to omit raw HTML.
 * @returns Plain text for the whole document, first visible line, or first semantic paragraph.
 */
export function extractMarkdownPlainText(
  markdown: string,
  options: MarkdownPlainTextOptions = {},
): string {
  const { mode = 'all' } = options
  const root = parseGfm(markdown) as MarkdownNode
  if (options.omitHtml) omitRawHtml(root)
  switch (mode) {
    case 'all':
      return blockText(root, false)
    case 'first-line':
      return firstVisibleLine(root)
    case 'first-paragraph':
      return findFirstParagraph(root) ?? firstVisibleLine(root)
  }
}
