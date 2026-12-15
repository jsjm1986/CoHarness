import { expect, it } from 'vitest'
import { TrajectorySearchIndex } from '../src/client/trajectory-search-index.ts'
import type { TrajectoryCellProps } from '../src/client/trajectory-record.ts'
import { t, tZh } from './locale.client.ts'

function row(index: number, recordId: string, previewMarkdown: string): TrajectoryCellProps {
  return { index, recordId, kind: 'message', timeSeconds: null, text: 'response', previewMarkdown }
}

it('searches raw source and rendered Markdown, including decoded entities, Unicode and clipped previews', () => {
  const index = new TrajectorySearchIndex(t)
  const turns = [{ turn: 1, groups: [{ title: '', cells: [
    row(1, 'bold', 'ne**ed**le [title](internal-location)'),
    row(2, 'entity', 'he&#108;lo'),
    row(3, 'unicode', '你**好**呀'),
    row(4, 'long', 'x'.repeat(3_000) + 'full-source-match'),
  ] }] }]
  for (const [term, match] of [
    ['needle', 1], ['internal-location', 1], ['hello', 2], ['你好呀', 3], ['x…', 4], ['full-source-match', 4],
  ] as const) {
    expect([...index.search(turns, [term, 'response'])]).toEqual([match])
  }
  expect([...index.search(turns, ['not-in-this-ledger'])]).toEqual([])
})

it('matches translated row labels and keeps English search terms', () => {
  const index = new TrajectorySearchIndex(tZh)
  const turns = [{ turn: 2, groups: [{ title: '', cells: [row(1, 'message', '')] }] }]
  expect([...index.search(turns, ['助手', '第', '2', '轮'])]).toEqual([1])
  expect([...index.search(turns, ['assistant', 'turn', '2'])]).toEqual([1])
})

it('moves retained matches on prepend and removes replaced text and retired records', () => {
  const index = new TrajectorySearchIndex(t)
  const initial = row(1, 'a', 'existing')
  const slice = (cells: TrajectoryCellProps[]) => [{ turn: 2, groups: [{ title: 'Step', cells }] }]
  expect([...index.search(slice([initial]), ['existing'])]).toEqual([1])
  expect([...index.search(slice([row(1, 'older', 'older'), { ...initial, index: 2 }]), ['existing'])]).toEqual([2])
  const changed = slice([row(1, 'a', 'different'), { ...row(2, 'scaffold', 'existing'), requestOnly: true }])
  expect([...index.search(changed, ['existing'])]).toEqual([])
  expect([...index.search(changed, ['different'])]).toEqual([1])
})
