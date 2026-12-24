// @vitest-environment jsdom
/** The compaction-position plugin over the production slot renderer and a scripted Host. */
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { FixtureSession, SlotTestRuntime, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { CompactionBudget, CompactionThresholdProjection } from '@deepseek-ai/dsh-compaction-threshold/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, inject } from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'

usePinnedBrowserLanguages('zh-CN')
const runtimes: SlotTestRuntime[] = []
afterEach(async () => {
  // One at a time: each disposal unmounts inside its own React act.
  for (const runtime of runtimes.splice(0)) await runtime.dispose()
  cleanup()
})

const at = (percent: number) => ({ percent, tokens: Math.floor(262_144 * percent / 100), replyTokens: 51_119 })
const BUDGET: CompactionBudget = {
  contextWindow: 262_144, current: at(70), automatic: at(70),
  positions: Array.from({ length: 41 }, (_, index) => at(45 + index)),
  afterTokens: 68_767, paused: false, writable: true, personalDefault: { percent: null },
}

type Result<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string; details: object } }
const failed = (code: string, message = code): Result<never> => ({ ok: false, error: { code, message, details: {} } })

/** Publish a projection value the way a session event would. */
async function project(runtime: SlotTestRuntime, value: CompactionThresholdProjection): Promise<void> {
  const session = runtime.sessions.binding('s1')?.session
  if (!(session instanceof FixtureSession)) throw new Error('the bench must seed session s1')
  await act(async () => { session.projections.set('compactionThreshold', value) })
}

/** Mount the plugin beside a Host that answers from `host.budget` and commits like the real one. */
async function bench(options: {
  budget?: Partial<CompactionBudget> | null
  selection?: CompactionThresholdProjection
  used?: number
  running?: boolean
} = {}) {
  const runtime = await SlotTestRuntime.create()
  runtimes.push(runtime)
  const host = {
    answer: (options.budget === null
      ? { ok: true, value: null }
      : { ok: true, value: { ...BUDGET, ...options.budget } }) as Result<CompactionBudget | null>,
    write: undefined as Result<never> | undefined,
  }
  const budget = vi.fn(() => Promise.resolve(host.answer))
  const select = vi.fn(async (_sessionId: SessionId, percent: number | null): Promise<Result<'now'>> => {
    if (host.write !== undefined) return host.write
    if (host.answer.ok && host.answer.value !== null) {
      host.answer = { ok: true, value: { ...host.answer.value, current: percent === null ? at(70) : at(percent) } }
    }
    await project(runtime, { percent, next: null })
    return { ok: true, value: 'now' }
  })
  const saveDefault = vi.fn((percent: number | null): Promise<Result<undefined>> => {
    if (host.write !== undefined) return Promise.resolve(host.write)
    if (host.answer.ok && host.answer.value !== null) {
      host.answer = { ok: true, value: { ...host.answer.value, personalDefault: { percent } } }
    }
    return Promise.resolve({ ok: true, value: undefined })
  })
  const remote = { compactionThreshold: { budget, select, saveDefault } }
  runtime.provide('remote', remote as never)
  runtime.provide('remote.compactionThreshold', remote.compactionThreshold)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.sessions.add({ id: 's1', snapshot: { running: options.running ?? false } }, { current: true })
  await project(runtime, options.selection ?? { percent: null, next: null })
  await runtime.declare({
    'conversation.context.marker': { kind: 'list', scope: 'session' },
    'conversation.context.control': { kind: 'list', scope: 'session' },
    'conversation.chat.node': { kind: 'keyed', scope: 'session', inject: {} as never },
  })
  const feature = await runtime.mount({ inject: [...inject], apply })
  const usage = { usedTokens: options.used ?? 92_100, contextWindow: 262_144 }
  const control = runtime.renderSlot('conversation.context.control', usage)
  const marker = runtime.renderSlot('conversation.context.marker', usage)
  await runtime.flush()
  const slider = (): HTMLInputElement => control.view.getByRole<HTMLInputElement>('slider')
  return {
    runtime, feature, host, budget, select, saveDefault, control, usage, slider,
    tick: () => marker.container.querySelector('[data-compaction-marker]')?.getAttribute('data-compaction-marker'),
    drag: (percent: number) => { fireEvent.change(slider(), { target: { value: String(percent) } }) },
    release: async () => { await act(async () => { fireEvent.pointerUp(slider()) }) },
    click: async (name: string) => {
      await act(async () => { fireEvent.click(control.view.getByRole('button', { name })) })
    },
  }
}

describe('reading the position', () => {
  it('shows the position in effect, its reply room, and the matching tick', async () => {
    const b = await bench()
    expect(b.slider().valueAsNumber).toBe(70)
    expect([b.slider().min, b.slider().max]).toEqual(['45', '85'])
    expect(b.control.view.getByRole('status').textContent).toBe('~184K（70%）')
    expect(b.control.container.textContent).toContain('单次回复最多约 51.1K自动')
    expect(b.tick()).toBe('70')
    // Nothing is selected, so there is nothing to reset or to make a default.
    expect(b.control.view.queryAllByRole('button')).toEqual([])
  })

  it('omits the reply room of a route without a declared cap', async () => {
    const b = await bench({ budget: { current: { percent: 60, tokens: 157_286, replyTokens: null } } })
    expect(b.control.container.textContent).not.toContain('单次回复')
  })

  it('shows nothing for a session without a position, and nothing on a shared link', async () => {
    const none = await bench({ budget: null })
    expect(none.control.container.textContent).toBe('')
    expect(none.tick()).toBeUndefined()

    const shared = await bench()
    shared.host.answer = failed('collaboration-forbidden')
    await project(shared.runtime, { percent: 50, next: null })
    expect(shared.control.container.textContent).toBe('')
  })

  it('says when the position cannot be read, and recovers with the next answer', async () => {
    const b = await bench()
    const answer = b.host.answer
    b.host.answer = failed('gateway/internal')
    await project(b.runtime, { percent: 50, next: null })
    expect(b.control.container.textContent).toBe('暂时无法读取自动压缩位置。')
    b.host.answer = answer
    await project(b.runtime, { percent: 60, next: null })
    expect(b.slider().valueAsNumber).toBe(70)
  })

  it('reads again when the route capacity changes, keeping only the latest answer', async () => {
    const b = await bench()
    const late = Promise.withResolvers<Result<CompactionBudget | null>>()
    b.budget.mockReturnValueOnce(late.promise)
    b.control.update({ ...b.usage, contextWindow: 1_000_000 })
    b.host.answer = { ok: true, value: { ...BUDGET, current: at(80) } }
    b.control.update({ ...b.usage, contextWindow: 200_000 })
    await b.runtime.flush()
    late.resolve({ ok: true, value: { ...BUDGET, current: at(50) } })
    await b.runtime.flush()
    expect(b.slider().valueAsNumber).toBe(80)
  })

  it.each([
    { current: { percent: 24, tokens: 30_464, replyTokens: 32_000 }, text: '当前模型的上下文太小，无法调节，约 30.5K 时自动压缩。' },
    { current: null, text: '当前模型的上下文太小，无法调节，用满后才会压缩。' },
  ])('explains a window too small to adjust: $text', async ({ current, text }) => {
    const b = await bench({ budget: { positions: [], current, automatic: current } })
    expect(b.control.container.textContent).toBe(text)
    expect(b.tick()).toBe(current === null ? undefined : '24')
  })

  it('locks the slider for members who cannot write', async () => {
    const b = await bench({ budget: { writable: false, personalDefault: null }, selection: { percent: 60, next: null } })
    expect(b.slider().disabled).toBe(true)
    expect(b.control.container.textContent).toContain('你在此会话中没有修改权限。')
    expect(b.control.view.queryAllByRole('button')).toEqual([])
  })

  it('reports a pause after repeated failures', async () => {
    const b = await bench({ budget: { paused: true } })
    expect(b.control.container.textContent).toContain('多次压缩失败，已暂停。')
  })
})

describe('moving the position', () => {
  it('previews while dragging and saves once on release', async () => {
    const b = await bench()
    b.drag(60)
    b.drag(55)
    expect(b.control.container.textContent).toContain('~144K（55%）')
    expect(b.tick()).toBe('55')
    expect(b.select).not.toHaveBeenCalled()
    await b.release()
    fireEvent.blur(b.slider())
    expect(b.select).toHaveBeenCalledExactlyOnceWith('s1', 55)
    expect(b.slider().valueAsNumber).toBe(55)
    expect(b.control.view.getByRole('button', { name: '恢复自动' })).toBeTruthy()
  })

  it('writes nothing when the slider returns to the selected position', async () => {
    const b = await bench({ budget: { current: at(60) }, selection: { percent: 60, next: null } })
    b.drag(65)
    b.drag(60)
    await b.release()
    expect(b.select).not.toHaveBeenCalled()
  })

  it('asks before a position that compacts the current context, and snaps back when cancelled', async () => {
    const b = await bench({ used: 180_000 })
    b.drag(50)
    await b.release()
    expect(b.select).not.toHaveBeenCalled()
    expect(b.control.view.getByRole('alertdialog').textContent)
      .toContain('下次发送时会压缩，约 180K → 68.8K，较早内容将变成摘要。')
    fireEvent.blur(b.slider())
    await b.click('取消')
    expect(b.slider().valueAsNumber).toBe(70)
    expect(b.tick()).toBe('70')

    b.drag(50)
    await b.release()
    await b.click('确定')
    expect(b.select).toHaveBeenCalledExactlyOnceWith('s1', 50)
    expect(b.control.view.queryByRole('alertdialog')).toBeNull()
  })

  it('words the confirmation for a running task, and shows the position waiting behind it', async () => {
    const b = await bench({ used: 180_000, running: true })
    b.drag(50)
    await b.release()
    expect(b.control.view.getByRole('alertdialog').textContent).toContain('当前任务结束后，下次发送时会压缩')
    await b.click('取消')
    await project(b.runtime, { percent: null, next: { percent: 50 } })
    expect(b.control.container.textContent).toContain('当前任务结束后改为 50%')
    await project(b.runtime, { percent: 80, next: { percent: null } })
    expect(b.control.container.textContent).toContain('当前任务结束后改为 自动位置')
  })

  it('shows the position in effect when the route stops offering the dragged one', async () => {
    const b = await bench()
    b.drag(45)
    b.host.answer = { ok: true, value: { ...BUDGET, positions: BUDGET.positions.slice(10) } }
    await project(b.runtime, { percent: null, next: null })
    expect(b.slider().valueAsNumber).toBe(70)
    expect(b.slider().min).toBe('55')
  })

  it('returns to the automatic position', async () => {
    const b = await bench({ budget: { current: at(60) }, selection: { percent: 60, next: null } })
    await b.click('恢复自动')
    expect(b.select).toHaveBeenCalledExactlyOnceWith('s1', null)
    expect(b.slider().valueAsNumber).toBe(70)
    expect(b.control.container.textContent).toContain('自动')
  })

  it('snaps back and explains a refused change', async () => {
    const b = await bench()
    b.host.write = failed('gateway/internal', '连接已断开')
    b.drag(60)
    await b.release()
    expect(b.control.view.getByRole('alert').textContent).toBe('没有保存成功：连接已断开')
    expect(b.slider().valueAsNumber).toBe(70)
    b.drag(65)
    expect(b.control.view.queryByRole('alert')).toBeNull()
  })

  it('shows only the outcome of the latest of two quick changes', async () => {
    const b = await bench()
    const first = Promise.withResolvers<Result<'now'>>()
    b.select.mockReturnValueOnce(first.promise)
    b.drag(60)
    await b.release()
    b.drag(65)
    await b.release()
    first.resolve(failed('gateway/internal', 'late'))
    await b.runtime.flush()
    expect(b.control.view.queryByRole('alert')).toBeNull()
    expect(b.slider().valueAsNumber).toBe(65)
  })
})

describe('personal default', () => {
  it('saves the current position for new chats and then says so', async () => {
    const b = await bench({ budget: { current: at(60) }, selection: { percent: 60, next: null } })
    await b.click('设为我的默认')
    expect(b.saveDefault).toHaveBeenCalledExactlyOnceWith(60)
    await waitFor(() => { expect(b.control.container.textContent).toContain('新对话也用这个位置') })
    expect(b.control.view.queryByRole('button', { name: '设为我的默认' })).toBeNull()
  })

  it('is absent in a project conversation', async () => {
    const b = await bench({ budget: { personalDefault: null }, selection: { percent: 60, next: null } })
    expect(b.control.view.getAllByRole('button').map(button => button.textContent)).toEqual(['恢复自动'])
  })
})

it('withdraws both panel entries with the plugin', async () => {
  nodeApply()
  const b = await bench()
  await b.feature.dispose()
  expect(b.runtime.slots.entries('conversation.context.control')).toEqual([])
  expect(b.runtime.slots.entries('conversation.context.marker')).toEqual([])
  expect(b.runtime.slots.entries('conversation.chat.node')).toEqual([])
})
