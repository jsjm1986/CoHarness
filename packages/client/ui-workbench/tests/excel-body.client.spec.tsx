// @vitest-environment jsdom
/** Excel preview lifecycle and read-only renderer settings. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { Config } from '../src/config.ts'
import { en, zh } from '../src/client/components/excel/locales.ts'
import type { ExcelBodyProps, LoadedExcelBodyProps } from '../src/client/components/excel/viewer.ts'

const mocked = vi.hoisted(() => ({ parse: vi.fn(), workbook: vi.fn((_props: unknown) => null) }))
vi.mock('../src/client/components/excel/parse.ts', () => ({ parseExcel: mocked.parse }))
vi.mock('@fortune-sheet/react', () => ({ Workbook: mocked.workbook }))
import { ExcelBody } from '../src/client/components/excel/excel.tsx'

const props = { data: new Uint8Array([1]), limits: Config({}).excel, t: makeTranslate(en), path: 'book.xlsx' } as ExcelBodyProps
const loadedProps = { ...props, format: 'xlsx', loading: <p role="status">{en.loading}</p> } satisfies LoadedExcelBodyProps
const value = { sheets: [{ name: 'Budget', celldata: [] }], missingResults: 0, unsupportedFeatures: [] }
const formulaValue = { sheets: [{ name: 'Budget', celldata: [{ r: 0, c: 0, v: { f: '=SUM(1,2)', m: '' } }] }], missingResults: 1, unsupportedFeatures: [] }
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('refreshes the existing workbook on pane resize and disconnects on file replacement and unmount', async () => {
  const observers: { callback: ResizeObserverCallback; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = []
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    disconnect = vi.fn()
    constructor(callback: ResizeObserverCallback) { observers.push({ callback, observe: this.observe, disconnect: this.disconnect }) }
  })
  const frames: FrameRequestCallback[] = []
  const cancel = vi.fn()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback) - 1)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const dispatch = vi.spyOn(window, 'dispatchEvent')
  mocked.parse.mockResolvedValue(value)
  const view = render(<ExcelBody {...loadedProps} />)
  await waitFor(() => { expect(observers).toHaveLength(1) })
  const first = observers[0]!
  expect(first.observe).toHaveBeenCalledWith(view.container.querySelector('[data-excel-preview] > div'))
  act(() => {
    first.callback([], {} as ResizeObserver)
    first.callback([], {} as ResizeObserver)
  })
  expect(frames).toHaveLength(1)
  expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'resize' }))
  act(() => { frames.shift()!(0) })
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'resize' }))
  expect(mocked.workbook).toHaveBeenCalledOnce()
  expect(mocked.parse).toHaveBeenCalledOnce()
  view.rerender(<ExcelBody {...loadedProps} data={new Uint8Array([2])} />)
  await waitFor(() => { expect(observers).toHaveLength(2) })
  expect(first.disconnect).toHaveBeenCalledOnce()
  act(() => { observers[1]!.callback([], {} as ResizeObserver) })
  view.unmount()
  expect(cancel).toHaveBeenCalledExactlyOnceWith(0)
  expect(observers[1]!.disconnect).toHaveBeenCalledOnce()
})

it('shows loading then a workbook with editing and recalculation disabled', async () => {
  mocked.parse.mockResolvedValue(formulaValue)
  const view = render(<ExcelBody {...loadedProps} />)
  expect(screen.getByText(en.loading)).toBeDefined()
  await waitFor(() => { expect(mocked.workbook).toHaveBeenCalledOnce() })
  const warning = screen.getByRole('button', { name: en.formulaWarning })
  fireEvent.click(warning)
  const tooltip = screen.getByRole('tooltip', { hidden: true })
  expect(tooltip.textContent).toBe(en.formulaWarning)
  expect(warning.getAttribute('aria-describedby')).toBe(tooltip.id)
  fireEvent.click(warning)
  expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  expect(screen.queryByRole('note')).toBeNull()
  expect(mocked.workbook.mock.calls[0]![0]).toMatchObject({ data: formulaValue.sheets, allowEdit: false, forceCalculation: false, showToolbar: false, showSheetTabs: true, lang: 'en', cellContextMenu: ['copy'] })
  const signal = mocked.parse.mock.calls[0]![3] as AbortSignal
  view.unmount()
  expect(signal.aborted).toBe(true)
})

it.each([en, zh])('lists only detected unsupported content and clears the notice on file replacement', async (dictionary) => {
  const t = makeTranslate(dictionary)
  mocked.parse.mockResolvedValueOnce({ ...formulaValue, unsupportedFeatures: ['charts', 'images', 'shapes', 'conditionalFormatting'] })
    .mockResolvedValueOnce(value)
  const view = render(<ExcelBody {...loadedProps} t={t} />)
  const notice = await screen.findByRole('note')
  expect(screen.getByRole('region', { name: dictionary.title })).toBeDefined()
  expect(notice.textContent).toBe(t('unsupportedNotice', {
    features: [dictionary.charts, dictionary.images, dictionary.shapes, dictionary.conditionalFormatting].join(dictionary.featureSeparator),
  }))
  expect(screen.getByRole('button', { name: dictionary.formulaWarning })).toBeDefined()
  view.rerender(<ExcelBody {...loadedProps} t={t} data={new Uint8Array([2])} />)
  await waitFor(() => { expect(mocked.workbook).toHaveBeenCalledTimes(2) })
  expect(screen.queryByRole('note')).toBeNull()
})

it('does not list undetected unsupported features', async () => {
  mocked.parse.mockResolvedValueOnce({ ...value, unsupportedFeatures: ['charts'] })
  render(<ExcelBody {...loadedProps} />)
  expect((await screen.findByRole('note')).textContent).toBe(makeTranslate(en)('unsupportedNotice', { features: en.charts }))
})

it('ignores a retired file result and cancels parsing when the bytes change', async () => {
  let finish!: (value: unknown) => void
  mocked.parse.mockReturnValueOnce(new Promise((resolve) => { finish = resolve })).mockResolvedValueOnce(value)
  const view = render(<ExcelBody {...loadedProps} />)
  const signal = mocked.parse.mock.calls[0]![3] as AbortSignal
  view.rerender(<ExcelBody {...loadedProps} data={new Uint8Array([2])} />)
  await waitFor(() => { expect(mocked.workbook).toHaveBeenCalledTimes(1) })
  expect(signal.aborted).toBe(true)
  finish(value)
  await waitFor(() => { expect(mocked.workbook).toHaveBeenCalledTimes(1) })
})

it('shows guidance without retry for a fixed workbook limit', async () => {
  mocked.parse.mockRejectedValueOnce(new Error('tooLarge'))
  render(<ExcelBody {...loadedProps} />)
  await screen.findByText(en.tooLarge)
  expect(screen.queryByRole('button', { name: en.retry })).toBeNull()
  expect(mocked.parse).toHaveBeenCalledOnce()
})

it.each(['invalid', 'timeout', 'encoding', 'unexpected'])('shows localized %s errors and retries explicitly', async (error) => {
  mocked.parse.mockRejectedValueOnce(new Error(error)).mockResolvedValueOnce(value)
  render(<ExcelBody {...loadedProps} />)
  const key = error === 'timeout' || error === 'encoding' ? error : 'invalid'
  await screen.findByText(en[key])
  fireEvent.click(screen.getByRole('button', { name: en.retry }))
  await waitFor(() => { expect(mocked.workbook).toHaveBeenCalledOnce() })
  expect(mocked.parse).toHaveBeenCalledTimes(2)
})

it('uses generic guidance for non-Error failures and ignores rejection after unmount', async () => {
  mocked.parse.mockRejectedValueOnce('parser failure')
  const view = render(<ExcelBody {...loadedProps} />)
  await screen.findByText(en.invalid)
  view.unmount()
  let reject!: (error: Error) => void
  mocked.parse.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail }))
  const pending = render(<ExcelBody {...loadedProps} />)
  const signal = mocked.parse.mock.calls[1]![3] as AbortSignal
  pending.unmount()
  reject(new Error('closed'))
  await waitFor(() => { expect(signal.aborted).toBe(true) })
})
