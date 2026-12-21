/**
 * PartialAccumulator: six-variant chunk folding, sparse-index compaction, and
 * the block/snapshot reference discipline (a delta swaps only that block).
 */

import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-api-remotes/client'
import { emptyAssistantBlock, IncrementalAssistantBlocks, isVisibleAssistantChunk, PartialAccumulator } from '../src/client/sessions/partial.ts'

const chunk = (c: Record<string, unknown>): StreamChunk => c as unknown as StreamChunk

describe('PartialAccumulator', () => {
  it('coalesces unchanged text snapshots until a split tagged prefix releases its answer', () => {
    const blocks = new IncrementalAssistantBlocks()
    blocks.textDelta(0, '  ')
    expect(blocks.snapshot()).toEqual([{ kind: 'text', text: '  ' }])
    blocks.textDelta(0, '\n<Thi')
    const hidden = blocks.snapshot()
    expect(hidden).toEqual([{ kind: 'text', text: '' }])
    for (const fragment of ['nking>', 'private', '</think', 'ing>']) {
      blocks.textDelta(0, fragment)
      expect(blocks.snapshot()).toBe(hidden)
    }
    blocks.textDelta(0, 'answer')
    const first = blocks.snapshot()
    blocks.textDelta(0, ' suffix')
    expect(blocks.snapshot()).toEqual([{ kind: 'text', text: 'answer suffix' }])
    expect(first).toEqual([{ kind: 'text', text: 'answer' }])
    expect(hidden).toEqual([{ kind: 'text', text: '' }])
  })

  it('keeps empty deltas off the snapshot path and classifies a reused block independently', () => {
    const blocks = new IncrementalAssistantBlocks()
    blocks.textDelta(2, '正文')
    blocks.reasoningDelta(0, 'step')
    const first = blocks.snapshot()
    blocks.textDelta(2, '')
    blocks.reasoningDelta(0, '')
    expect(blocks.snapshot()).toBe(first)
    blocks.textDelta(2, ' <think>example</think>')
    expect(blocks.snapshot()[1]).toEqual({ kind: 'text', text: '正文 <think>example</think>' })
    blocks.start(2, 'text')
    blocks.textDelta(2, '<analysis>private')
    expect(blocks.snapshot()[1]).toEqual({ kind: 'text', text: '' })
    expect(blocks.snapshot()[0]).toBe(first[0])
    blocks.end(2, { type: 'text', text: 'final' })
    expect(blocks.snapshot()[1]).toEqual({ kind: 'text', text: 'final' })
  })

  it('coalesces repeated empty tool deltas and preserves late identity, arguments and replacement', () => {
    const blocks = new IncrementalAssistantBlocks()
    blocks.start(0, 'tool-call')
    const opening = blocks.snapshot()
    blocks.toolCallDelta(0, '', undefined, '')
    expect(blocks.snapshot()).toBe(opening)
    blocks.toolCallDelta(0, 'first', undefined, '')
    blocks.toolCallDelta(0, 'second', 'read', '')
    const named = blocks.snapshot()
    expect(named).toEqual([{ kind: 'tool-call', callId: 'first', name: 'read', argsRaw: '' }])
    blocks.toolCallDelta(0, 'second', 'read', '')
    expect(blocks.snapshot()).toBe(named)
    blocks.replace([{ kind: 'reasoning', text: 'a' }, ...named])
    blocks.reasoningDelta(0, 'b')
    blocks.toolCallDelta(1, 'second', undefined, '{}')
    expect(blocks.snapshot()).toEqual([
      { kind: 'reasoning', text: 'ab' }, { kind: 'tool-call', callId: 'first', name: 'read', argsRaw: '{}' },
    ])
  })

  it('keeps long reasoning and tool prefixes incremental while snapshots stay stable', () => {
    const blocks = new IncrementalAssistantBlocks()
    blocks.start(0, 'reasoning')
    for (let index = 0; index < 1_000; index += 1) blocks.reasoningDelta(0, 'x')
    const first = blocks.snapshot()
    expect(first).toEqual([{ kind: 'reasoning', text: 'x'.repeat(1_000) }])
    expect(blocks.snapshot()).toBe(first)
    blocks.start(1, 'tool-call')
    blocks.toolCallDelta(1, 'call-1', 'read', '{')
    blocks.toolCallDelta(1, 'call-2', undefined, '}')
    expect(blocks.snapshot()).toEqual([
      { kind: 'reasoning', text: 'x'.repeat(1_000) },
      { kind: 'tool-call', callId: 'call-1', name: 'read', argsRaw: '{}' },
    ])
  })

  it('builds empty blocks per block-start type, unknown type falls to other', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'block-start', index: 0, blockType: 'text' }))
    acc.push(chunk({ type: 'block-start', index: 1, blockType: 'reasoning' }))
    acc.push(chunk({ type: 'block-start', index: 2, blockType: 'tool-call' }))
    acc.push(chunk({ type: 'block-start', index: 3, blockType: 'no-such' }))
    expect(acc.toPartial().blocks).toEqual(['text', 'reasoning', 'tool-call', 'no-such'].map(emptyAssistantBlock))
    expect(acc.toPartial().blocks).toEqual([
      { kind: 'text', text: '' },
      { kind: 'reasoning', text: '' },
      { kind: 'tool-call', callId: '', name: '', argsRaw: '' },
      { kind: 'other', block: null },
    ])
  })

  it('accumulates text deltas, starting from empty when prev is missing or another kind', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'text-delta', index: 0, text: '无 start ' })) // prev missing
    acc.push(chunk({ type: 'text-delta', index: 0, text: '也累积' }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'text', text: '无 start 也累积' }])
    acc.push(chunk({ type: 'reasoning-delta', index: 0, text: '换型重起' })) // prev is text → restart
    expect(acc.toPartial().blocks).toEqual([{ kind: 'reasoning', text: '换型重起' }])
  })

  it('does not publish a tagged thinking prefix while it is streaming', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'block-start', index: 0, blockType: 'text' }))
    acc.push(chunk({ type: 'text-delta', index: 0, text: '<thi' }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'text', text: '' }])
    acc.push(chunk({ type: 'text-delta', index: 0, text: 'nking>private</thinking>answer' }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'text', text: 'answer' }])
    acc.push(chunk({ type: 'block-end', index: 0, block: { type: 'text', text: '<thinking>private</thinking>answer' } }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'text', text: 'answer' }])
  })

  it('accumulates reasoning deltas on the reasoning lane', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'block-start', index: 0, blockType: 'reasoning' }))
    acc.push(chunk({ type: 'reasoning-delta', index: 0, text: '思' }))
    acc.push(chunk({ type: 'reasoning-delta', index: 0, text: '考' }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'reasoning', text: '思考' }])
  })

  it('continues from a materialized history prefix', () => {
    const acc = new PartialAccumulator(1, 0, [{ kind: 'text', text: '已有' }])
    acc.push(chunk({ type: 'text-delta', index: 0, text: '增量' }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'text', text: '已有增量' }])
  })

  it('folds tool-call deltas: first id pins callId, late name overrides, argsRaw concatenates', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: '{"a"' }))
    acc.push(chunk({ type: 'tool-call-delta', index: 0, id: 'c2-late', name: 'echo', argumentsDelta: ':1}' }))
    expect(acc.toPartial().blocks).toEqual([
      { kind: 'tool-call', callId: 'c1', name: 'echo', argsRaw: '{"a":1}' },
    ])
  })

  it('replaces the accumulated block wholesale on block-end', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'text-delta', index: 0, text: '中间态' }))
    acc.push(chunk({ type: 'block-end', index: 0, block: { type: 'text', text: '定稿全文' } }))
    expect(acc.toPartial().blocks).toEqual([{ kind: 'text', text: '定稿全文' }])
  })

  it('returns false (no notification) for usage/finish/unknown variants and keeps blocks', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'text-delta', index: 0, text: 'x' }))
    const before = acc.toPartial()
    acc.push(chunk({ type: 'text-delta', index: 0, text: '' }))
    expect(acc.toPartial()).toBe(before)
    expect(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end'].every(isVisibleAssistantChunk)).toBe(true)
    expect(['usage', 'finish', 'future-variant'].some(isVisibleAssistantChunk)).toBe(false)
    expect(acc.push(chunk({ type: 'usage', usage: {} }))).toBe(false)
    expect(acc.push(chunk({ type: 'finish', reason: 'stop' }))).toBe(false)
    expect(acc.push(chunk({ type: 'future-variant' }))).toBe(false)
    expect(acc.toPartial()).toBe(before) // unchanged: same snapshot reference
  })

  it('compacts sparse indexes into a dense render-order array', () => {
    const acc = new PartialAccumulator(1, 0)
    acc.push(chunk({ type: 'block-start', index: 2, blockType: 'text' }))
    acc.push(chunk({ type: 'text-delta', index: 2, text: '先到的高位' }))
    acc.push(chunk({ type: 'block-start', index: 0, blockType: 'reasoning' }))
    const { blocks } = acc.toPartial()
    expect(blocks).toHaveLength(2) // no undefined holes
    expect(blocks[0]).toEqual({ kind: 'reasoning', text: '' })
    expect(blocks[1]).toEqual({ kind: 'text', text: '先到的高位' })
  })

  it('keeps the snapshot reference stable without changes and swaps it once per mutation', () => {
    const acc = new PartialAccumulator(3, 1)
    const first = acc.toPartial()
    expect(first).toMatchObject({ turn: 3, step: 1, blocks: [] })
    expect(acc.toPartial()).toBe(first)
    acc.push(chunk({ type: 'text-delta', index: 0, text: 'a' }))
    const second = acc.toPartial()
    expect(second).not.toBe(first)
    expect(acc.toPartial()).toBe(second)
  })
})
