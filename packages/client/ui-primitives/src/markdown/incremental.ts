/**
 * Incremental block-level markdown parsing for an append-only text stream.
 *
 * Re-parsing the whole accumulated document on every streaming chunk is
 * quadratic in the final reply length. CommonMark block parsing is line-based
 * and appended text can only reshape the parse frontier — the last top-level
 * block (a paragraph becoming a setext heading or a table, a list continuing
 * after a blank line, an unclosed fence swallowing lines) — so earlier blocks
 * are final. This parser therefore freezes all but the trailing
 * {@link UNSTABLE_TAIL_BLOCKS} blocks and re-parses only the source tail
 * behind them. A confirmed top-level CommonMark fence accepts literal content
 * until a possible closing delimiter or a source replacement requires a parse.
 *
 * The freeze boundary comes from the parser's own `position` offsets, never
 * from custom source scanning. The cut sits at the *end offset* of the last
 * frozen block (not the next block's start): a following block's start offset
 * excludes up to three spaces of insignificant leading indentation, which is
 * harmless to drop, but cutting at the previous end also keeps the
 * inter-block blank lines in the tail so the sliced source stays verbatim.
 *
 * Known deviation, shared with any prefix-freeze scheme: micromark resolves
 * reference-style links and footnotes document-wide at parse time, so a
 * reference whose definition lands on the other side of the freeze boundary
 * renders literally until the settled full parse self-heals it.
 */

import type { Code, Root, RootContent } from 'mdast'

/**
 * Trailing blocks kept unstable. Appended text reshapes at most the last
 * block; the second-to-last is retained as safety margin so a freeze decision
 * never has to reason about the parse frontier.
 */
const UNSTABLE_TAIL_BLOCKS = 2

/** A top-level mdast block plus a render key that is stable across chunks. */
export interface PositionedBlock {
  /** The parsed block. Positions inside it are relative to its parse slice. */
  readonly node: RootContent
  /**
   * The block's start offset in the full source text. Stable from the frame
   * a block first appears through freezing, so React reconciles rather than
   * remounts when a block crosses the freeze boundary.
   */
  readonly key: number
}

/** One {@link IncrementalMarkdownParser.update} result. */
export interface IncrementalBlocks {
  /** Blocks that can no longer change; grows monotonically per generation. */
  readonly frozen: readonly PositionedBlock[]
  /** The re-parsed unstable tail (at most {@link UNSTABLE_TAIL_BLOCKS} blocks plus growth). */
  readonly tail: readonly PositionedBlock[]
  /** Bumped whenever non-append input discards the frozen prefix; callers drop caches keyed on it. */
  readonly generation: number
}

/**
 * A block's render key: its absolute source start offset. A position-less
 * node (a grammar is free to omit positions) falls back to a negative
 * list-index key — unique within one update's tail, which is the only place
 * the fallback can occur: freezing requires the cut block's position, so a
 * position-less parse keeps every block in the tail (real grammars always
 * stamp positions and never take this path).
 * @param node - Top-level mdast block.
 * @param base - Source offset of the parsed slice within the full document.
 * @param index - Sibling index used when the grammar omits positions.
 * @returns Stable numeric render key shared between streaming and settled renders.
 */
export function blockKey(node: RootContent, base: number, index: number): number {
  const offset = node.position?.start.offset
  return offset === undefined ? -(index + 1) : base + offset
}

interface OpenFence {
  readonly bodyStart: number
  readonly possibleCloser: RegExp
  readonly code: Code & { position: NonNullable<Code['position']> }
}

/** A flush-left top-level fence whose literal body runs to the current end of input. */
function openFence(text: string, base: number, last: PositionedBlock | undefined): OpenFence | undefined {
  const node = last?.node
  if (node?.type !== 'code') return
  const position = node.position
  if (position?.start.column !== 1 || position.start.offset === undefined || position.end.offset !== text.length - base) return
  const start = base + position.start.offset
  const delimiter = text[start]
  if (delimiter !== '`' && delimiter !== '~') return
  const lineEnd = text.indexOf('\n', start)
  if (lineEnd < 0) return
  const bodyStart = lineEnd + 1
  const body = text.slice(bodyStart)
  const possibleCloser = delimiter === '`' ? /\n {0,3}`/u : /\n {0,3}~/u
  // A closed fence's source includes its delimiter, which the mdast value omits.
  // A partial delimiter on the final line can still close on the next append.
  if (node.value !== (body.endsWith('\n') ? body.slice(0, -1) : body)
    || /[\r\t\0]/u.test(text.slice(start))
    || possibleCloser.test(text.slice(text.lastIndexOf('\n')))) return
  return { bodyStart, possibleCloser, code: { ...node, position } }
}

/** Continue the mdast literal and its source range while every appended line is inside the fence. */
function extendFence(fence: OpenFence, text: string, previousLength: number, base: number): OpenFence['code'] | undefined {
  const delta = text.slice(previousLength)
  // Four preceding characters cover LF plus the three spaces permitted before a closer.
  if (/[\r\t\0]/u.test(delta) || fence.possibleCloser.test(text.slice(previousLength - 4))) return
  const { start, end } = fence.code.position
  const lines = delta.split('\n').length
  return {
    ...fence.code,
    value: text.slice(fence.bodyStart, text.endsWith('\n') ? -1 : undefined),
    position: { start, end: {
      line: end.line + lines - 1,
      column: lines === 1 ? end.column + delta.length : delta.length - delta.lastIndexOf('\n'),
      offset: text.length - base,
    } },
  }
}

/**
 * Append-only incremental parser over a caller-supplied grammar. One instance
 * accumulates one streaming document; non-append input resets it.
 */
export class IncrementalMarkdownParser {
  private prevText = ''
  private tailStart = 0
  private frozen: PositionedBlock[] = []
  private generation = 0
  private cached: IncrementalBlocks | null = null
  private fence: OpenFence | undefined

  /**
   * @param parse - Grammar shared with the renderer.
   * @param fencedCode - Enable literal continuation for a parser with CommonMark fenced-code semantics.
   */
  constructor(private readonly parse: (text: string) => Root, private readonly fencedCode?: 'commonmark') {}

  /**
   * Fold the current accumulated text and return the frozen/tail split.
   * Idempotent for identical input (the previous result is returned as-is),
   * so callers may invoke it from render paths that re-execute.
   * @param text - The full accumulated markdown source.
   * @returns Frozen and tail blocks with stream-stable render keys.
   */
  update(text: string): IncrementalBlocks {
    if (this.cached !== null && text === this.prevText) return this.cached
    // Deliberate O(prefix) memcmp per update: sound divergence detection has
    // to verify the whole retained prefix, and startsWith compares bytes two
    // orders of magnitude faster than parsing them — the cost this class
    // exists to remove. Passing append/reset deltas instead would push
    // append bookkeeping across the session-projection update boundary for a check
    // that stays sub-millisecond at realistic reply sizes.
    if (!text.startsWith(this.prevText)) {
      this.prevText = ''
      this.tailStart = 0
      this.frozen = []
      this.generation += 1
    } else if (this.cached !== null && this.fence !== undefined) {
      const code = extendFence(this.fence, text, this.prevText.length, this.tailStart)
      if (code !== undefined) {
        this.fence = { ...this.fence, code }
        const tail = [...this.cached.tail.slice(0, -1), { node: code, key: blockKey(code, this.tailStart, 0) }]
        this.cached = { ...this.cached, tail }
        this.prevText = text
        return this.cached
      }
    }
    this.prevText = text
    const base = this.tailStart
    const blocks = this.parse(text.slice(base)).children
    let firstUnstable = Math.max(0, blocks.length - UNSTABLE_TAIL_BLOCKS)
    if (firstUnstable > 0) {
      const cutEnd = blocks[firstUnstable - 1]?.position?.end.offset
      if (cutEnd === undefined) {
        // A grammar that omits positions leaves nothing to cut at; keep the
        // whole parse in the tail rather than guessing a boundary.
        firstUnstable = 0
      } else {
        for (const node of blocks.slice(0, firstUnstable)) {
          this.frozen.push({ node, key: blockKey(node, base, this.frozen.length) })
        }
        this.tailStart = base + cutEnd
      }
    }
    const tail = blocks.slice(firstUnstable).map((node, index) => ({
      node,
      key: blockKey(node, base, index),
    }))
    // A freeze changes the origin of positions in the next grammar slice.
    this.fence = this.fencedCode === 'commonmark' && base === this.tailStart
      ? openFence(text, base, tail.at(-1)) : undefined
    this.cached = { frozen: [...this.frozen], tail, generation: this.generation }
    return this.cached
  }
}
