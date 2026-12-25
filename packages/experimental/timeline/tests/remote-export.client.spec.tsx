// @vitest-environment jsdom
/** Remote Web Markdown export/copy/save for Timeline reports and Save to My Documents for task trees. */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { SaveToDocumentsSource } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { annotationSchema, reportSchema, treeSchema, type TimelineView } from '../src/records.ts'
import { formatReportMarkdown, ReportDetails } from '../src/client/ReportDetails.tsx'
import { TaskTree } from '../src/client/TaskTree.tsx'
import { buildTreeCheckpoint } from '../src/client/TreeTransfer.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const now = Date.parse('2026-10-21T12:00:00Z')
const report = reportSchema.parse({
  id: 'rep-1',
  level: 0,
  start: now - 60_000,
  end: now,
  policy: '[60000,2,12,24]',
  children: [],
  source: 'model',
  toolCount: 2,
  covered: 1,
  contextSeq: 1,
  summary: {
    progress: ['Completed stage one'],
    uncertainties: ['Latency spike'],
    userActions: ['Approve deploy'],
  },
})

const tree = treeSchema.parse({
  id: 'tree-1',
  title: 'Release / Checklist',
  description: 'Final checks',
  createdAt: now,
  tasks: [
    {
      id: 't1',
      parent: null,
      title: 'Ship release',
      description: 'Deploy build',
      status: 'active',
      done: [0, 1],
      timeShare: 1,
      remaining: 10,
      mode: 'serial',
      note: '',
      details: '',
      priority: 'P1',
      createdAt: now,
      updatedAt: now,
    },
  ],
})

const annotation = annotationSchema.parse({
  id: 'note-0123456789abcdef',
  target: { kind: 'report', report: report.id },
  text: 'Looks good',
  createdAt: now,
  reply: { text: 'Acknowledged', createdAt: now + 1000 },
})

const view: TimelineView = {
  annotations: [annotation],
  trees: [tree],
  activeTreeId: tree.id,
  error: null,
  reports: [report],
}

describe('timeline remote Web exports', () => {
  it('formats Markdown reports with sections and annotations and supports copy/download/save', async () => {
    const t = makeTranslate(en)
    const md = formatReportMarkdown(report, view.annotations, 'en', t)
    expect(md).toContain('Completed stage one')
    expect(md).toContain('Latency spike')
    expect(md).toContain('Approve deploy')
    expect(md).toContain('Looks good')
    expect(md).toContain('Acknowledged')

    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:timeline-report')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const saved: SaveToDocumentsSource[] = []

    const rendered = render(
      <ReportDetails
        view={view}
        locale="en"
        reportId={report.id}
        openReport={vi.fn()}
        back={vi.fn()}
        annotate={vi.fn(async () => ({ notified: false }))}
        canSaveToDocuments
        saveToDocuments={(source) => { saved.push(source) }}
        t={t}
      />,
    )

    fireEvent.click(rendered.getByRole('button', { name: en.copyReport }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith(md) })
    expect(rendered.getByText(en.markdownCopied)).toBeTruthy()

    // Rejected clipboard write does not throw or break the report view.
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(rendered.getByRole('button', { name: en.markdownCopied }))
    await Promise.resolve()

    fireEvent.click(rendered.getByRole('button', { name: en.exportReport }))
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(click).toHaveBeenCalledOnce()

    fireEvent.click(rendered.getByRole('button', { name: en.saveReportToDocuments }))
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ kind: 'text', mediaType: 'text/markdown; charset=utf-8', text: md })
  })

  it('builds safe task-tree checkpoints and saves them to My Documents from the tree menu', () => {
    const t = makeTranslate(en)
    const built = buildTreeCheckpoint(tree, view.annotations, 'sess-1')
    expect(built.fileName).toBe('Release - Checklist.timeline.json')
    expect(built.content).toContain('"Release / Checklist"')

    const saved: SaveToDocumentsSource[] = []
    const rendered = render(
      <TaskTree
        view={view}
        state={{
          tree: tree.id,
          collapsed: {},
          zoom: null,
          level: null,
          scrollMs: 0,
          scrollLeft: 0,
          anchor: null,
          historyReport: undefined,
          tab: 'tasks',
          historyOpen: false,
          details: { tasks: [], timeline: [] },
          drafts: {},
        }}
        decimals={0}
        now={now}
        sessionId="sess-1"
        update={vi.fn()}
        toggle={vi.fn()}
        openTask={vi.fn()}
        requestTask={vi.fn(async () => {})}
        playback={{ annotations: view.annotations, trees: view.trees, now }}
        running={false}
        importTree={vi.fn(async () => ({ action: 'import' as const, tree: tree.id, reused: false, notified: true }))}
        removeTree={vi.fn(async () => ({ action: 'remove' as const, removed: true, notified: true, draft: false }))}
        canSaveToDocuments
        saveToDocuments={(source) => { saved.push(source) }}
        t={t}
      />,
    )
    fireEvent.click(rendered.getByRole('button', { name: en.treeActions }))
    fireEvent.click(rendered.getByRole('menuitem', { name: en.saveTreeToDocuments }))
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      kind: 'text',
      fileName: 'Release - Checklist.timeline.json',
      mediaType: 'application/json; charset=utf-8',
    })

    // Save errors (both Error and non-Error) surface in the tree transfer message.
    const failingSave = vi.fn()
      .mockImplementationOnce(() => { throw new Error('Save failed') })
      .mockImplementationOnce(() => { throw 'raw-err' })
    rendered.rerender(
      <TaskTree
        view={view}
        state={{
          tree: tree.id,
          collapsed: {},
          zoom: null,
          level: null,
          scrollMs: 0,
          scrollLeft: 0,
          anchor: null,
          historyReport: undefined,
          tab: 'tasks',
          historyOpen: false,
          details: { tasks: [], timeline: [] },
          drafts: {},
        }}
        decimals={0}
        now={now}
        sessionId="sess-1"
        update={vi.fn()}
        toggle={vi.fn()}
        openTask={vi.fn()}
        requestTask={vi.fn(async () => {})}
        playback={{ annotations: view.annotations, trees: view.trees, now }}
        running={false}
        importTree={vi.fn(async () => ({ action: 'import' as const, tree: tree.id, reused: false, notified: true }))}
        removeTree={vi.fn(async () => ({ action: 'remove' as const, removed: true, notified: true, draft: false }))}
        canSaveToDocuments
        saveToDocuments={failingSave}
        t={t}
      />,
    )
    fireEvent.click(rendered.getByRole('button', { name: en.treeActions }))
    fireEvent.click(rendered.getByRole('menuitem', { name: en.saveTreeToDocuments }))
    expect(rendered.getByText('Save failed')).toBeTruthy()
    fireEvent.click(rendered.getByRole('button', { name: en.treeActions }))
    fireEvent.click(rendered.getByRole('menuitem', { name: en.saveTreeToDocuments }))
    expect(rendered.getByText(en.treeTransferFailed)).toBeTruthy()
  })
})
