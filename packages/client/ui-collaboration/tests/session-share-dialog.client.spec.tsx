// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SessionShareRequestError, type SessionSharePolicy, type SessionShareView,
} from '../src/client/session-shares-client.ts'
import { SessionShareDialog, type SessionShareDialogProps } from '../src/client/SessionShareDialog.tsx'
import { NOW, policy, sampleShare, SESSION_ID, SHARE_ID, t } from './session-share-fixtures.client.ts'

const CREATED_ID = '44444444-4444-4444-8444-444444444444'
const peer = { id: 9, username: 'peer', displayName: '外部成员' }
const receipt = { share: sampleShare({ id: CREATED_ID }), token: 'dshs_new', sharePath: '/s/dshs_new' }

const writeText = vi.fn<(text: string) => Promise<void>>()
let originalClipboard: PropertyDescriptor | undefined

beforeEach(() => {
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

afterEach(() => {
  cleanup()
  writeText.mockReset()
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
  else Object.defineProperty(navigator, 'clipboard', originalClipboard)
})

function dialogProps(overrides: Partial<SessionShareDialogProps> = {}) {
  return {
    open: true,
    sessionId: SESSION_ID,
    sessionTitle: '线上故障排查',
    currentUserId: 7,
    now: NOW,
    t,
    listForSession: async () => ({ canCreate: true, policy, items: [] }),
    createShare: vi.fn<SessionShareDialogProps['createShare']>(async () => receipt),
    revokeShare: vi.fn<SessionShareDialogProps['revokeShare']>(async id => sampleShare({ id, active: false, revokedAt: new Date(NOW).toISOString() })),
    listUsers: async () => [{ id: 7, username: 'lin', displayName: '林工' }, peer],
    onToast: vi.fn<SessionShareDialogProps['onToast']>(),
    onClose: vi.fn(),
    ...overrides,
  } satisfies SessionShareDialogProps
}

/** Render the dialog and settle its initial grant and user requests. */
async function openDialog(overrides: Partial<SessionShareDialogProps> = {}) {
  const props = dialogProps(overrides)
  const view = render(<SessionShareDialog {...props} />)
  await act(async () => {})
  return { props, ...view }
}

function listing(items: SessionShareView[], overrides: Partial<SessionSharePolicy> = {}) {
  return { listForSession: async () => ({ canCreate: true, policy: { ...policy, ...overrides }, items }) }
}

function minutes(): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>('spinbutton', { name: '自定义分钟数' })
}

/** Click a button and settle the request it starts. */
async function press(name: string | RegExp): Promise<void> {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

describe('share creation', () => {
  it('sends a guest grant with trimmed passcode and note, the chosen duration, and clears the secrets', async () => {
    const { props } = await openDialog()
    fireEvent.click(screen.getByRole('button', { name: '4 小时' }))
    fireEvent.change(screen.getByLabelText('访问口令（可选）'), { target: { value: ' secret ' } })
    fireEvent.change(screen.getByLabelText('备注（可选）'), { target: { value: ' 联调 ' } })
    await press('生成协作分享')
    expect(props.createShare).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_ID, sessionTitle: '线上故障排查', audience: 'guest', mode: 'rw', ttlSeconds: 14_400,
      passcode: 'secret', label: '联调',
    })
    expect(props.onToast).toHaveBeenCalledExactlyOnceWith('协作分享已创建', 'success')
    expect(screen.getByText('生效中的分享（1）')).toBeTruthy()
    expect(screen.getByLabelText<HTMLInputElement>('访问口令（可选）').value).toBe('')
    expect(screen.getByLabelText<HTMLInputElement>('备注（可选）').value).toBe('')
  })

  it('requires a recipient for a named grant, offers everyone but the sharer, and never sends a passcode', async () => {
    const { props } = await openDialog()
    fireEvent.change(screen.getByLabelText('访问口令（可选）'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('radio', { name: /指定系统用户/ }))
    expect(screen.queryByLabelText('访问口令（可选）')).toBeNull()
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['请选择系统用户…', '外部成员 (@peer)'])

    await press('生成协作分享')
    expect(screen.getByRole('alert').textContent).toBe('请先选择要分享的系统用户')
    expect(props.createShare).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('选择接收账号'), { target: { value: '9' } })
    await press('生成协作分享')
    expect(props.createShare).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_ID, sessionTitle: '线上故障排查', audience: 'user', targetUserId: 9, mode: 'rw', ttlSeconds: 3_600,
    })
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: /免登录访客链接/ }))
    expect(screen.queryByLabelText('选择接收账号')).toBeNull()
  })

  it('omits a blank session title and falls back to the generic description', async () => {
    const { props } = await openDialog({ sessionTitle: '  ' })
    expect(screen.getByText('仅授权当前单一对话，到期或撤销后立即断开')).toBeTruthy()
    await press('生成协作分享')
    expect(props.createShare).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_ID, audience: 'guest', mode: 'rw', ttlSeconds: 3_600,
    })
  })

  it.each(['', '4', '1441'])('rejects the custom duration "%s"', async (value) => {
    const { props } = await openDialog()
    fireEvent.change(minutes(), { target: { value } })
    await press('生成协作分享')
    expect(screen.getByRole('alert').textContent).toBe('授权时长超出管理员允许范围')
    expect(props.createShare).not.toHaveBeenCalled()
  })

  it('locks the form and dialog while creating', async () => {
    const request = deferred<typeof receipt>()
    const { props } = await openDialog({ createShare: vi.fn(() => request.promise) })
    await press('生成协作分享')
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: '正在创建…' })
    expect(submit.disabled).toBe(true)
    fireEvent.click(submit)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.createShare).toHaveBeenCalledOnce()
    expect(props.onClose).not.toHaveBeenCalled()
    await act(async () => { request.resolve(receipt) })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '生成协作分享' }).disabled).toBe(false)
  })

  it.each([
    ['share-disabled', '管理员已关闭外部会话分享功能'],
    ['share-guest-disabled', '管理员已禁用免登录访客链接，请选择指定系统用户'],
    ['share-personal-disabled', '管理员已禁止分享个人会话'],
    ['share-rw-disabled', '管理员当前仅允许只读分享'],
    ['share-steward-forbidden', '维护空间会话不支持对外分享'],
    ['invalid-passcode', '访问口令长度须为 4 至 128 位字符'],
    ['invalid-share-ttl', '授权时长超出管理员允许范围'],
    ['target-user-not-found', '所选用户不存在或已停用'],
    ['cannot-share-subagent', '暂不支持单独分享子代理会话，请分享主会话'],
    ['forbidden', '您没有此会话的分享管理权限'],
  ])('explains the %s rejection and shows no receipt', async (code, copy) => {
    const { props } = await openDialog({
      createShare: vi.fn(async () => { throw new SessionShareRequestError(403, code, 'server text') }),
    })
    await press('生成协作分享')
    expect(screen.getByRole('alert').textContent).toBe(copy)
    expect(screen.queryByText('分享链接已生成')).toBeNull()
    expect(props.onToast).not.toHaveBeenCalled()
  })

  it.each([
    ['the server message of an unknown code', new SessionShareRequestError(429, 'rate-limited', '请稍后再试'), '请稍后再试'],
    ['generic copy for an empty server message', new SessionShareRequestError(500, 'internal', ''), '分享操作失败，请重试'],
    ['generic copy for a network failure', new TypeError('offline'), '分享操作失败，请重试'],
  ])('shows %s', async (_case, failure, copy) => {
    await openDialog({ createShare: async () => { throw failure } })
    await press('生成协作分享')
    expect(screen.getByRole('alert').textContent).toBe(copy)
  })
})

describe('creation receipt', () => {
  it('copies the absolute one-time link', async () => {
    writeText.mockResolvedValue()
    const { props } = await openDialog()
    await press('生成协作分享')
    const url = `${window.location.origin}/s/dshs_new`
    expect(screen.getByText(url)).toBeTruthy()
    await press('复制链接')
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url)
    expect(props.onToast).toHaveBeenLastCalledWith('分享链接已复制', 'success')
  })

  it('keeps the link on screen when the clipboard rejects', async () => {
    writeText.mockRejectedValue(new Error('denied'))
    const { props } = await openDialog()
    await press('生成协作分享')
    await press('复制链接')
    expect(props.onToast).toHaveBeenLastCalledWith('复制失败，请手动复制链接', 'error')
    expect(screen.getByText(`${window.location.origin}/s/dshs_new`)).toBeTruthy()
  })

  it('withdraws the link once its own grant is revoked', async () => {
    const { props } = await openDialog()
    await press('生成协作分享')
    await press('立即撤销')
    expect(props.revokeShare).toHaveBeenCalledExactlyOnceWith(CREATED_ID)
    expect(props.onToast).toHaveBeenLastCalledWith('已立即撤销该分享授权', 'success')
    expect(screen.queryByText('分享链接已生成')).toBeNull()
    expect(screen.getByText('已失效记录（1）')).toBeTruthy()
  })
})

describe('organization policy', () => {
  it('replaces the form with a notice when sharing is disabled but keeps existing grants revocable', async () => {
    await openDialog(listing([sampleShare()], { enabled: false }))
    expect(screen.getByRole('status').textContent).toBe('管理员已关闭外部会话分享功能')
    expect(screen.queryByRole('button', { name: '生成协作分享' })).toBeNull()
    expect(screen.getByRole('button', { name: '立即撤销' })).toBeTruthy()
  })

  it('preselects the permitted audience and mode and disables the forbidden ones', async () => {
    await openDialog(listing([], { allowGuestLinks: false, allowRwShares: false }))
    const radio = (name: RegExp) => screen.getByRole<HTMLButtonElement>('radio', { name })
    expect(radio(/免登录访客链接/).disabled).toBe(true)
    expect(radio(/指定系统用户/).getAttribute('aria-checked')).toBe('true')
    expect(radio(/对话协作/).disabled).toBe(true)
    expect(radio(/只读查看/).getAttribute('aria-checked')).toBe('true')
  })

  it('caps presets and moves a too-long duration to the policy default', async () => {
    const { props } = await openDialog(listing([], { maxTtlSeconds: 1_800, defaultTtlSeconds: 1_200 }))
    expect(screen.getByRole('button', { name: '15 分钟' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '1 小时' })).toBeNull()
    expect(minutes().max).toBe('30')
    expect(minutes().value).toBe('20')
    await press('生成协作分享')
    expect(props.createShare).toHaveBeenCalledWith(expect.objectContaining({ ttlSeconds: 1_200 }))
  })

  it('starts from the policy default even when the usual hour is allowed', async () => {
    await openDialog(listing([], { maxTtlSeconds: 86_400, defaultTtlSeconds: 14_400 }))
    expect(minutes().value).toBe('240')
  })

  it('waits for policy and permissions before offering a duration', async () => {
    const read = deferred<undefined>()
    await openDialog({ listForSession: async () => {
      await read.promise
      return { canCreate: true, policy: { ...policy, defaultTtlSeconds: 14_400 }, items: [] }
    } })
    expect(screen.queryByRole('spinbutton')).toBeNull()
    await act(async () => { read.resolve(undefined) })
    expect(minutes().value).toBe('240')
  })
})

describe('grant list', () => {
  it('separates active grants from revoked and expired ones', async () => {
    await openDialog(listing([
      sampleShare({ id: 'guest', hasPasscode: true, label: '联调' }),
      sampleShare({
        id: 'named', audience: 'user', mode: 'ro', targetDisplayName: '外部成员', targetUsername: 'peer',
        lastAccessorLabel: '', accessCount: 0,
      }),
      sampleShare({ id: 'nameless', audience: 'user', lastAccessorLabel: '' }),
      sampleShare({ id: 'revoked', active: false, revokedAt: new Date(NOW).toISOString(), label: '旧联调' }),
      sampleShare({
        id: 'expired', audience: 'user', targetDisplayName: '前成员', targetUsername: 'former',
        expiresAt: new Date(NOW).toISOString(),
      }),
      sampleShare({ id: 'expired-nameless', audience: 'user', active: false }),
    ]))
    const active = screen.getByText('生效中的分享（3）').nextElementSibling
    expect([...active?.children ?? []].map(row => row.textContent)).toEqual([
      '免登录访客链接对话协作已设口令剩余 45 分钟 · 已访问 2 次 · 访客 A · 联调 · dshs_test123…立即撤销',
      '外部成员 (@peer)只读查看剩余 45 分钟 · 已访问 0 次 · dshs_test123…立即撤销',
      ' (@)对话协作剩余 45 分钟 · 已访问 2 次 · dshs_test123…立即撤销',
    ])
    const history = screen.getByText('已失效记录（3）').nextElementSibling
    expect([...history?.children ?? []].map(row => row.textContent)).toEqual([
      '免登录访客链接已撤销访问 2 次 · 令牌 dshs_test123… · 旧联调',
      '前成员 (@former)已过期访问 2 次 · 令牌 dshs_test123…',
      ' (@)已过期访问 2 次 · 令牌 dshs_test123…',
    ])
  })

  it('shows loading, then the empty state', async () => {
    const request = deferred<{ canCreate: boolean; policy: SessionSharePolicy; items: SessionShareView[] }>()
    await openDialog({ listForSession: () => request.promise })
    expect(screen.getByText(t('manager.loading'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: '生成协作分享' })).toBeNull()
    await act(async () => { request.resolve({ canCreate: true, policy, items: [] }) })
    expect(screen.queryByText(t('manager.loading'))).toBeNull()
    expect(screen.getByText('当前对话没有对外生效中的协作分享')).toBeTruthy()
  })

  it('keeps creation and revocation unavailable when management is denied', async () => {
    const { props } = await openDialog({
      listForSession: async () => { throw new SessionShareRequestError(403, 'forbidden') },
    })
    expect(screen.getByRole('alert').textContent).toBe('您没有此会话的分享管理权限')
    expect(screen.queryByRole('button', { name: '生成协作分享' })).toBeNull()
    expect(props.createShare).not.toHaveBeenCalled()
  })

  it('keeps status visible while hiding actions unavailable to a project member', async () => {
    const listUsers = vi.fn(async () => [])
    await openDialog({
      listForSession: async () => ({ canCreate: false, policy, items: [sampleShare({ canRevoke: false })] }),
      listUsers,
    })
    expect(screen.getByText(t('share.form.noCreate'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: '生成协作分享' })).toBeNull()
    expect(screen.queryByRole('button', { name: '立即撤销' })).toBeNull()
    expect(listUsers).not.toHaveBeenCalled()
  })

  it('moves only the revoked grant to history and keeps an unrelated receipt', async () => {
    const { props } = await openDialog(listing([sampleShare()]))
    await press('生成协作分享')
    const existing = screen.getAllByRole('button', { name: '立即撤销' })[1]
    if (existing === undefined) throw new Error('the existing grant has no revoke button')
    await act(async () => { fireEvent.click(existing) })
    expect(props.revokeShare).toHaveBeenCalledExactlyOnceWith(SHARE_ID)
    expect(screen.getByText('生效中的分享（1）')).toBeTruthy()
    expect(screen.getByText('已失效记录（1）')).toBeTruthy()
    expect(screen.getByText('分享链接已生成')).toBeTruthy()
  })

  it('locks every revoke button during a revocation and keeps the grant when it fails', async () => {
    const request = deferred<SessionShareView>()
    const { props } = await openDialog({
      ...listing([sampleShare(), sampleShare({ id: 'other' })]),
      revokeShare: vi.fn(() => request.promise),
    })
    const first = screen.getAllByRole('button', { name: '立即撤销' })[0]
    if (first === undefined) throw new Error('the first grant has no revoke button')
    fireEvent.click(first)
    expect(props.revokeShare).toHaveBeenCalledExactlyOnceWith(SHARE_ID)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '正在撤销…' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '立即撤销' }).disabled).toBe(true)

    await act(async () => { request.reject(new SessionShareRequestError(403, 'forbidden')) })
    expect(screen.getByRole('alert').textContent).toBe('您没有此会话的分享管理权限')
    expect(props.onToast).toHaveBeenCalledExactlyOnceWith('您没有此会话的分享管理权限', 'error')
    expect(screen.getByText('生效中的分享（2）')).toBeTruthy()
    expect(screen.getAllByRole<HTMLButtonElement>('button', { name: '立即撤销' }).every(button => !button.disabled)).toBe(true)
  })

  it('keeps guest links available if the member directory cannot be loaded', async () => {
    const { props } = await openDialog({ listUsers: async () => { throw new Error('offline') } })
    fireEvent.click(screen.getByRole('radio', { name: /指定系统用户/ }))
    expect(screen.getAllByRole('option')).toHaveLength(1)
    fireEvent.click(screen.getByRole('radio', { name: /免登录访客/ }))
    await press('生成协作分享')
    expect(props.createShare).toHaveBeenCalledWith(expect.objectContaining({ audience: 'guest' }))
  })

  it.each(['resolve', 'reject'] as const)('keeps the new member list when a prior lookup ends in %s', async (outcome) => {
    const prior = deferred<typeof peer[]>()
    const { props, rerender } = await openDialog({
      listUsers: vi.fn<SessionShareDialogProps['listUsers']>().mockReturnValueOnce(prior.promise).mockResolvedValue([peer]),
    })
    rerender(<SessionShareDialog {...props} open={false} />)
    rerender(<SessionShareDialog {...props} />)
    await act(async () => {})
    await act(async () => {
      if (outcome === 'resolve') prior.resolve([{ id: 8, username: 'former', displayName: '前成员' }])
      else prior.reject(new Error('offline'))
    })
    fireEvent.click(screen.getByRole('radio', { name: /指定系统用户/ }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['请选择系统用户…', '外部成员 (@peer)'])
  })

  it.each(['resolve', 'reject'] as const)('aborts loading on close and ignores requests that later %s', async (outcome) => {
    const grants = deferred<{ canCreate: boolean; policy: SessionSharePolicy; items: SessionShareView[] }>()
    const signals: AbortSignal[] = []
    const { props, rerender } = await openDialog({
      listForSession: (_sessionId, signal) => {
        signals.push(signal)
        return signals.length === 1 ? grants.promise : Promise.resolve({ canCreate: true, policy, items: [] })
      },
      listUsers: vi.fn<SessionShareDialogProps['listUsers']>()
        .mockResolvedValue([peer]),
    })
    rerender(<SessionShareDialog {...props} open={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(signals.map(signal => signal.aborted)).toEqual([true])
    rerender(<SessionShareDialog {...props} />)
    await act(async () => {})
    await act(async () => {
      if (outcome === 'resolve') {
        grants.resolve({ canCreate: true, policy: { ...policy, enabled: false }, items: [sampleShare()] })
      } else {
        grants.reject(new TypeError('aborted'))
      }
    })
    expect(props.listUsers).toHaveBeenCalledOnce()
    expect(screen.getByText('生效中的分享（0）')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: /指定系统用户/ }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['请选择系统用户…', '外部成员 (@peer)'])
  })
})
