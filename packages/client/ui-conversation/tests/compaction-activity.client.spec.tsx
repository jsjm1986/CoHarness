// @vitest-environment jsdom
/** The row an automatic compaction shows before, or instead of, its checkpoint. */
import { cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { afterEach, expect, it } from 'vitest'
import { CompactionActivityNodeView } from '../src/client/chat/MessageItem.tsx'
import type { CompactionActivityChatData } from '../src/client/contract/chat-nodes.ts'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

function row(data: CompactionActivityChatData) {
  const node: ComponentProps<typeof CompactionActivityNodeView>['node'] = {
    key: 'k', kind: 'compaction-activity', id: 'auto', target: 'chat', anchorSeq: 2,
    location: { kind: 'session' }, visibility: 'visible', data,
  }
  return render(<CompactionActivityNodeView node={node} t={makeTranslate(zh, commonZh)} />).getByRole('status')
}

it('announces a running compaction', () => {
  expect(row({ status: 'running' }).textContent).toBe('正在压缩…')
})

it.each([
  { status: 'failed', title: '自动压缩失败' },
  { status: 'paused', title: '自动压缩多次失败，已暂停，可用 /compact 手动压缩' },
] as const)('keeps the reason beside a $status compaction', ({ status, title }) => {
  const view = row({ status, error: '429 rate limited' })
  expect(view.textContent).toBe(`${title}429 rate limited`)
  expect(view.querySelector('[title]')?.getAttribute('title')).toBe('429 rate limited')
})
