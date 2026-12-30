// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type SessionId, type SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import { en as common } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { SessionPanel } from '../src/client/skeleton/SessionPanel.tsx'
import { SessionPanelActivityHub, type SessionPanelActivityItem } from '../src/client/panel/activities.ts'

const sid = 'active' as SessionId
const t = makeTranslate(en, common)
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('Session activity panel', () => {
  it('shares each observation until the last release and reuses an unchanged item timestamp', () => {
    const hub = new SessionPanelActivityHub()
    const rows = createSnapshotStore<readonly SessionPanelActivityItem[]>([{ id: 'one', text: 'Task', status: 'running' }])
    const subscribe = vi.spyOn(rows, 'subscribe')
    const activity = { id: 'work', title: () => 'Work', observe: () => rows }
    const off = hub.register(activity)
    expect(() => hub.register(activity)).toThrow('already registered')
    const first = hub.hold(sid)
    const second = hub.hold(sid)
    expect(subscribe).toHaveBeenCalledOnce()
    const read = () => hub.items.getSnapshot().get(sid)?.get('work')
    const time = read()?.[0]?.time
    rows.set([{ id: 'one', text: 'Work in progress', status: 'running' }])
    expect(read()?.[0]?.time).toBe(time)
    first()
    first()
    expect(read()).toHaveLength(1)
    second()
    expect(read()).toBeUndefined()
    off()
    off()
    hub.dispose()
  })

  it('preserves explicit folding, offers details, updates the closed count, and never reopens on progress', () => {
    const list = createSnapshotStore<SessionListState>({
      ids: [sid], byId: { [sid]: { id: sid, blank: false, displayTitle: 'Active', running: true, updatedAt: 1 } },
      archivedById: {}, current: sid, state: 'idle', phase: 'ready', error: null, currentAddress: undefined,
      jobsBySession: {}, observedJobs: {}, subagentsByParent: {},
    })
    const hub = new SessionPanelActivityHub()
    const row = { id: '1', status: 'running' as const, text: 'Check', details: { description: ['Details'] } }
    const rows = createSnapshotStore<readonly SessionPanelActivityItem[]>([row])
    hub.register({ id: 'tests', title: () => 'Tests', observe: () => rows })
    const useSessions = bindSnapshotSelector(list)
    const panel = { hub, preferenceKey: 'example' }
    render(<div>
      <header><SessionPanel sessionId={sid} panel={panel} t={t} useSessions={useSessions} compact open={vi.fn()} /></header>
      <div data-conversation-session={sid} />
    </div>)
    const toggle = screen.getByRole('button', { name: /1 active or pending/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByText('Check'))
    expect(screen.getByText('Details')).toBeTruthy()
    fireEvent.click(screen.getByText('Tests'))
    expect(screen.queryByText('Check')).toBeNull()
    const section = screen.getByText('Tests')
    section.addEventListener('keydown', (event) => { event.preventDefault() }, { once: true })
    fireEvent.keyDown(section, { key: 'Escape' })
    fireEvent.keyDown(section, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(section, { key: 'Escape', repeat: true })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(fireEvent.keyDown(section, { key: 'Escape' })).toBe(false)
    expect(document.activeElement).toBe(toggle)
    act(() => { rows.set([row, { ...row, id: '2' }]) })
    expect(toggle.textContent).toBe('2')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.queryByText('Check')).toBeNull()
    expect(localStorage.getItem('example')).toContain('tests')
    expect(localStorage.getItem('example')).not.toContain('Check')
  })
})
