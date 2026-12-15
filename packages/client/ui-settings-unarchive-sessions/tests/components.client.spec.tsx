// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  SessionId, SessionListState, SessionSummary, WorkspaceListState, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import { ArchivedSessionsSection } from '../src/client/ArchivedSessionsSection.tsx'
import type { ArchivedSessionsSectionProps } from '../src/client/ArchivedSessionsSection.tsx'
import { en, type ArchivedSessionsLocaleKey } from '../src/client/locales.ts'

afterEach(cleanup)

const DAY = 86_400_000
const sid = (id: string): SessionId => id as SessionId

const t = ((key: ArchivedSessionsLocaleKey, params?: Record<string, string | number>): string =>
  Object.entries(params ?? {}).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    en[key],
  )) as ArchivedSessionsSectionProps['t']

function summary(id: string, title: string, updatedAt: number): SessionSummary {
  return { id: sid(id), displayTitle: title, running: false, blank: false, updatedAt }
}

function sessionState(
  sessions: readonly SessionSummary[],
  phase: SessionListState['phase'] = 'ready',
  archived: readonly SessionSummary[] = [],
): SessionListState {
  return {
    ids: sessions.map(session => session.id),
    byId: Object.fromEntries(sessions.map(session => [session.id, session])),
    archivedById: Object.fromEntries(archived.map(session => [session.id, session])),
    current: undefined,
    phase,
    state: 'idle', error: null,
    subagentsByParent: {},
    jobsBySession: {}, observedJobs: {},
    currentAddress: undefined,
  }
}

function workspaceState(archivedSessionIds: readonly string[], items: readonly WorkspaceView[] = []): WorkspaceListState {
  return {
    items,
    archivedSessionIds: archivedSessionIds.map(sid),
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
    baselinesReady: true,
    recentWorkspaceId: undefined,
  }
}

function workspace(title: string, sessionIds: readonly string[]): WorkspaceView {
  return {
    workspaceId: title as WorkspaceView['workspaceId'],
    path: `/work/${title}`,
    title,
    sessionIds: sessionIds.map(sid),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function props(options: {
  sessions: SessionListState
  workspaces: WorkspaceListState
  unarchive?: (sessionId: SessionId) => Promise<void>
}): ArchivedSessionsSectionProps {
  return {
    t,
    unarchive: options.unarchive ?? (async () => {}),
    useSessions: ((select: (state: SessionListState) => unknown) => select(options.sessions)),
    useWorkspaces: ((select: (state: WorkspaceListState) => unknown) => select(options.workspaces)),
  } as unknown as ArchivedSessionsSectionProps
}

/** Two archived sessions in one Workspace, archived oldest first. */
function twoRows(): ArchivedSessionsSectionProps {
  return props({
    sessions: sessionState([
      summary('older', 'Older session', Date.now() - 2 * DAY),
      summary('newer', 'Newer session', Date.now()),
    ]),
    workspaces: workspaceState(['older', 'newer'], [workspace('Project', ['older', 'newer'])]),
  })
}

describe('ArchivedSessionsSection', () => {
  it('orders by the archive registry when summaries arrive in the opposite order', () => {
    render(<ArchivedSessionsSection {...props({
      sessions: sessionState([], 'ready', [
        summary('newer', 'Newer', 1), summary('older', 'Older', 2), summary('extra', 'Extra', 3),
      ]),
      workspaces: workspaceState(['older', 'newer']),
    })} />)
    expect(screen.getAllByRole('button').map(row => row.getAttribute('aria-label')))
      .toEqual(['Unarchive Newer', 'Unarchive Older', 'Unarchive Extra'])
  })

  it('lists the newest archive first with its Workspace and last activity', () => {
    render(<ArchivedSessionsSection {...twoRows()} />)

    expect(screen.getAllByRole('listitem').map(row => row.textContent)).toEqual([
      'Newer sessionProject · nowUnarchive',
      'Older sessionProject · 2dUnarchive',
    ])
    expect(screen.getAllByRole('button', { name: /^Unarchive/ }).map(button => button.getAttribute('aria-label')))
      .toEqual(['Unarchive Newer session', 'Unarchive Older session'])
  })

  it('labels a session outside every Workspace and hides an entry whose session is gone', () => {
    render(<ArchivedSessionsSection {...props({
      sessions: sessionState([summary('loose', 'Loose session', Date.now())]),
      workspaces: workspaceState(['gone', 'loose']),
    })} />)

    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Loose session')).toBeTruthy()
    expect(screen.getByText('Ungrouped · now')).toBeTruthy()
  })

  it('reads sessions until the list arrives, then reports an empty archive', () => {
    const pending = render(<ArchivedSessionsSection {...props({
      sessions: sessionState([], 'pending'),
      workspaces: workspaceState([]),
    })} />)
    expect(screen.getByText(en.loading)).toBeTruthy()
    expect(screen.queryByRole('searchbox')).toBeNull()
    pending.unmount()

    render(<ArchivedSessionsSection {...props({ sessions: sessionState([]), workspaces: workspaceState([]) })} />)
    expect(screen.getByText(en.empty)).toBeTruthy()
    expect(screen.queryByRole('listitem')).toBeNull()
  })

  it('lists an archived session whose summary survives only in the archive view', () => {
    render(<ArchivedSessionsSection {...props({
      sessions: sessionState([], 'ready', [summary('cold', 'Cold session', Date.now())]),
      workspaces: workspaceState(['cold'], [workspace('Vault', ['cold'])]),
    })} />)

    expect(screen.getByText('Cold session')).toBeTruthy()
    expect(screen.getByText('Vault · now')).toBeTruthy()
    expect(screen.queryByText(en.unavailable)).toBeNull()
  })

  it('does not report an empty archive while every entry lacks a Session summary', () => {
    render(<ArchivedSessionsSection {...props({
      sessions: sessionState([]),
      workspaces: workspaceState(['gone', 'vanished']),
    })} />)

    expect(screen.getByText(en.unavailable)).toBeTruthy()
    expect(screen.queryByText(en.empty)).toBeNull()
    expect(screen.queryByText(en.emptySearch)).toBeNull()
  })

  it('filters by title and Workspace and reports a query with no match', () => {
    render(<ArchivedSessionsSection {...twoRows()} />)
    const search = screen.getByRole('searchbox', { name: en.search })

    fireEvent.change(search, { target: { value: 'older' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Older session')).toBeTruthy()

    fireEvent.change(search, { target: { value: 'project' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(2)

    fireEvent.change(search, { target: { value: 'absent' } })
    expect(screen.getByText(en.emptySearch)).toBeTruthy()
    expect(screen.queryByRole('listitem')).toBeNull()
    expect(screen.queryByText(en.empty)).toBeNull()
  })

  it('unarchives the clicked row and offers a visible retry on rejection', async () => {
    const unarchive = vi.fn(async () => {})
    render(<ArchivedSessionsSection {...twoRows()} unarchive={unarchive} />)
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive Newer session' }))
    expect(unarchive).toHaveBeenCalledWith('newer')

    cleanup()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failure = new Error('transport down')
    const retry = vi.fn(async () => {}).mockRejectedValueOnce(failure)
    render(<ArchivedSessionsSection {...props({
      sessions: sessionState([summary('older', 'Older session', Date.now())]),
      workspaces: workspaceState(['older']),
      unarchive: retry,
    })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive Older session' }))
    await waitFor(() => { expect(warn).toHaveBeenCalledWith('session unarchive rejected:', failure) })
    warn.mockRestore()
    expect(screen.getByRole('alert').textContent).toContain('Older session')
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive Older session' }))
    expect(retry).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
