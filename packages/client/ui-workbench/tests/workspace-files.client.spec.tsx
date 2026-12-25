// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceFileBrowser, type InsertWorkspaceFile } from '../src/client/components/WorkspaceFileBrowser.tsx'
import type { WorkspaceBrowserOwner } from '../src/client/stores.ts'
import type { WorkspaceFileEntry } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'

afterEach(cleanup)
const sessionId = 's-1' as SessionId
const labels = {
  close: 'Close', title: 'Workspace files', root: 'Workspace root', up: 'Up', loading: 'Loading',
  empty: 'Empty', directory: 'Directory ', truncated: 'Truncated', error: 'Error', reload: 'Reload',
}
const entry = (path: string, type: 'file' | 'directory'): WorkspaceFileEntry => ({ name: path.split('/').pop()!, path, type, version: 'v1', ...(type === 'file' ? { bytes: 3 } : {}) })

describe('WorkspaceFileBrowser', () => {
  it('loads the root, navigates directories, and opens a file with its explicit target', async () => {
    const list = vi.fn(async (_owner: WorkspaceBrowserOwner, path: string) => ({ entries: path === '.' ? [entry('src', 'directory')] : path === 'src' ? [entry('src/nested', 'directory'), entry('src/index.ts', 'file')] : [entry('src/nested/file.ts', 'file')], truncated: false }))
    const open = vi.fn<(request: WorkspaceResourceOpenRequest) => void>()
    const { getByRole, getByText } = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'project', projectId: 4 }} list={list} open={open} close={() => {}} labels={labels} />)
    await waitFor(() => { expect(getByRole('button', { name: 'Directory src' })).toBeTruthy() })
    fireEvent.click(getByRole('button', { name: 'Directory src' }))
    await waitFor(() => { expect(getByText('index.ts')).toBeTruthy() })
    fireEvent.click(getByRole('button', { name: 'Directory nested' }))
    await waitFor(() => { expect(getByText('file.ts')).toBeTruthy() })
    expect(getByRole('button', { name: 'src' })).toBeTruthy()
    fireEvent.click(getByRole('button', { name: 'src' }))
    await waitFor(() => { expect(getByText('index.ts')).toBeTruthy() })
    fireEvent.click(getByRole('button', { name: 'index.ts' }))
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ sessionId, path: 'src/index.ts', runtimeTarget: { kind: 'project', projectId: 4 }, address: 'dsh-resource://file/session/s-1/src/index.ts' }))
    expect(list).toHaveBeenCalledWith({ sessionId, runtimeTarget: { kind: 'project', projectId: 4 } }, 'src', expect.any(AbortSignal))
  })

  it('returns to the root and reports bounded directory results and failures', async () => {
    const list = vi.fn(async (_owner: WorkspaceBrowserOwner, path: string) => {
      if (path === '.') return { entries: [entry('src', 'directory')], truncated: true }
      throw new Error('directory unavailable')
    })
    const view = render(
      <WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }}
        list={list} open={() => {}} close={() => {}} labels={labels} />,
    )
    await waitFor(() => { expect(view.getByText('Truncated')).toBeTruthy() })
    expect(list).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button', { name: 'Reload' }))
    await waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    fireEvent.click(view.getByRole('button', { name: 'Directory src' }))
    await waitFor(() => { const alert = view.getByRole('alert'); expect(alert.textContent).toBe('directory unavailable') })
    fireEvent.click(view.getByRole('button', { name: 'Up' }))
    await waitFor(() => { expect(within(view.getByRole('list')).getByRole('button', { name: 'Directory src' })).toBeTruthy() })
  })
})

describe('WorkspaceFileBrowser edge paths', () => {
  it('renders an empty directory, handles non-Error failures, and closes', async () => {
    const list = vi.fn(async () => ({ entries: [] as readonly WorkspaceFileEntry[], truncated: false }))
    const view = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }} list={list} open={() => {}} close={vi.fn()} labels={labels} />)
    await waitFor(() => { expect(view.getByText('Empty')).toBeTruthy() })
    expect(within(view.getByRole('list')).queryByRole('button')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Close' }))
  })

  it('omits the footer when no reload label is provided', async () => {
    const list = vi.fn(async () => ({ entries: [entry('a.txt', 'file')], truncated: false }))
    const { reload: _reload, ...noReload } = labels
    const view = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }} list={list} open={() => {}} close={() => {}} labels={noReload} />)
    await waitFor(() => { expect(view.getByText('a.txt')).toBeTruthy() })
    expect(view.queryByRole('button', { name: 'Reload' })).toBeNull()
  })

  it('uses the fallback error copy for a non-Error open failure', async () => {
    const list = vi.fn(async () => ({ entries: [entry('a.txt', 'file')], truncated: false }))
    const open = vi.fn<(request: WorkspaceResourceOpenRequest) => void>(() => { throw 'open denied' })
    const view = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }} list={list} open={open} close={() => {}} labels={labels} />)
    await waitFor(() => { expect(view.getByText('a.txt')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'a.txt' }))
    await waitFor(() => { expect(view.getByRole('alert').textContent).toBe('Error') })
    expect(open).toHaveBeenCalledOnce()
  })

  it('uses the fallback error copy for a non-Error directory failure', async () => {
    const list = vi.fn(async () => { throw 'bad directory response' })
    const view = render(
      <WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }}
        list={list} open={() => {}} close={() => {}} labels={labels} />,
    )
    await waitFor(() => { expect(view.getByRole('alert').textContent).toBe('Error') })
  })

  it('orders same-type entries by name and marks only the active breadcrumb current', async () => {
    const list = vi.fn(async (_owner: WorkspaceBrowserOwner, path: string) => ({
      entries: path === '.'
        ? [entry('z.txt', 'file'), entry('a10.txt', 'file'), entry('a2.txt', 'file'), entry('dir', 'directory')]
        : [entry('dir/x.txt', 'file')],
      truncated: false,
    }))
    const view = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }} list={list} open={() => {}} close={() => {}} labels={labels} />)
    await waitFor(() => { expect(within(view.getByRole('list')).getAllByRole('button')).toHaveLength(4) })
    expect(view.getAllByRole('listitem')).toHaveLength(4)
    expect(view.queryByRole('tree')).toBeNull()
    const names = within(view.getByRole('list')).getAllByRole('button').map(item => item.textContent ?? '')
    expect(names[0]).toContain('dir')
    expect(names[1]).toContain('a2.txt')
    expect(names[2]).toContain('a10.txt')
    expect(names[3]).toContain('z.txt')
    const root = view.getByRole('button', { name: 'Workspace root' })
    expect(root.getAttribute('aria-current')).toBe('page')
    fireEvent.click(view.getByRole('button', { name: 'Directory dir' }))
    await waitFor(() => { expect(view.getByText('x.txt')).toBeTruthy() })
    expect(root.getAttribute('aria-current')).toBeNull()
    fireEvent.click(root)
    await waitFor(() => { expect(view.getByText('z.txt')).toBeTruthy() })
    expect(root.getAttribute('aria-current')).toBe('page')
  })
})

describe('Workspace file insertion', () => {
  const file = entry('guide.md', 'file')
  const runtimeTarget = { kind: 'project' as const, projectId: 7 }
  const list = async () => ({ entries: [entry('src', 'directory'), file], truncated: false })
  const copy = { ...labels, insert: 'Insert' }

  it('inserts a listed file once for its owning directory and closes only on confirmation', async () => {
    const pending = Promise.withResolvers<boolean>()
    const insert = vi.fn<InsertWorkspaceFile>(() => pending.promise)
    const close = vi.fn()
    const ui = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={runtimeTarget} cwd="/project"
      list={list} open={vi.fn()} insert={insert} close={close} labels={copy} />)
    const button = await ui.findByRole('button', { name: 'Insert guide.md' })
    expect(ui.queryByRole('button', { name: 'Insert src' })).toBeNull()
    act(() => { button.click(); button.click() })
    expect(insert).toHaveBeenCalledExactlyOnceWith({ sessionId, runtimeTarget, cwd: '/project' }, file, expect.any(AbortSignal))
    expect(button).toHaveProperty('disabled', true)
    expect(close).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(true) })
    expect(close).toHaveBeenCalledOnce()
  })

  it('allows retry after denial and translates transport errors without exposing a remote path', async () => {
    const insert = vi.fn<InsertWorkspaceFile>().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('/private'))
    const close = vi.fn()
    const open = () => { throw new Error('The preview is unavailable') }
    const browser = (insertFailure?: string) => <WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={runtimeTarget}
      list={list} open={open} insert={insert} close={close} labels={{ ...copy, ...(insertFailure && { insertFailure }) }} />
    const ui = render(browser())
    const button = await ui.findByRole('button', { name: 'Insert guide.md' })
    fireEvent.click(button)
    expect((await ui.findByRole('alert')).textContent).toBe(labels.error)
    expect(insert.mock.calls[0]![0]).toStrictEqual({ sessionId, runtimeTarget })
    ui.rerender(browser('Cannot insert'))
    fireEvent.click(button)
    await ui.findByText('Cannot insert')
    fireEvent.click(ui.getByRole('button', { name: 'guide.md' }))
    expect(ui.getByRole('alert').textContent).toBe('The preview is unavailable')
    expect(close).not.toHaveBeenCalled()
  })

  it.each(['success', 'denied', 'failure'])('cancels the old directory and ignores late %s after replacement', async (outcome) => {
    const old = Promise.withResolvers<boolean>()
    const current = Promise.withResolvers<boolean>()
    const insert = vi.fn<InsertWorkspaceFile>().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const close = vi.fn()
    const browser = (cwd: string) => <WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={runtimeTarget}
      cwd={cwd} list={list} open={vi.fn()} insert={insert} close={close} labels={copy} />
    const ui = render(browser('/first'))
    const action = () => ui.findByRole('button', { name: 'Insert guide.md' })
    fireEvent.click(await action())
    ui.rerender(browser('/second'))
    expect(insert.mock.calls[0]![2].aborted).toBe(true)
    const button = await action()
    fireEvent.click(button)
    await act(async () => {
      if (outcome === 'failure') old.reject(new Error('old channel'))
      else old.resolve(outcome === 'success')
    })
    expect(button).toHaveProperty('disabled', true)
    expect(ui.queryByRole('alert')).toBeNull()
    expect(close).not.toHaveBeenCalled()
    await act(async () => { current.resolve(true) })
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('WorkspaceFileBrowser cancellation', () => {
  it('ignores a resolved directory promise after unmount', async () => {
    let resolve!: (value: { entries: readonly WorkspaceFileEntry[]; truncated: boolean }) => void
    const list = vi.fn(() => new Promise<{ entries: readonly WorkspaceFileEntry[]; truncated: boolean }>((yes) => { resolve = yes }))
    const view = render(<WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }} list={list} open={() => {}} close={() => {}} labels={labels} />)
    await waitFor(() => { expect(list).toHaveBeenCalled() })
    view.unmount()
    resolve({ entries: [entry('late', 'file')], truncated: false })
    await Promise.resolve()
  })

  it('ignores a rejected directory promise after unmount', async () => {
    let reject!: (error: unknown) => void
    const list = vi.fn(() => new Promise<{ entries: readonly WorkspaceFileEntry[]; truncated: boolean }>(
      (_resolve, yes) => { reject = yes },
    ))
    const view = render(
      <WorkspaceFileBrowser sessionId={sessionId} runtimeTarget={{ kind: 'base' }}
        list={list} open={() => {}} close={() => {}} labels={labels} />,
    )
    await waitFor(() => { expect(list).toHaveBeenCalled() })
    view.unmount()
    reject(new Error('late failure'))
    await Promise.resolve()
  })
})
