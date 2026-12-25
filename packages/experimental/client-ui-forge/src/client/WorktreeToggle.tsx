/** New Session option: start the Session in a new worktree, from a chosen local or remote-tracking branch. */

import { useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button, IconBranchOutline16, IconChevronDownOutline14, Input, Menu, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ForgePanelState, ForgeWorktreeBlocker } from '../types.ts'
import type { NS } from './locales.ts'
import type { PanelSnapshot } from './source.ts'
import css from './WorktreeToggle.module.css'

/** Base choices visible to a new Session. */
export interface ForgeBranches {
  readonly current: string | null
  readonly branches: readonly string[]
}

/** Business face of the New Session option. */
export interface WorktreeToggleInjected {
  /** Panel snapshot of the Session; the renderer binds it as `usePanel`. */
  readonly hooks: { readonly panel: HostObservable<PanelSnapshot> }
  /**
   * Request a worktree from a base branch, replacing an open request.
   * @param from - base branch, or null for HEAD.
   * @param name - branch to create, omitted for a generated name.
   * @returns whether the Host accepted it.
   */
  readonly request: (from: string | null, name?: string) => Promise<boolean>
  /**
   * Withdraw the open request.
   * @returns whether the Host accepted it.
   */
  readonly cancel: () => Promise<boolean>
  /**
   * List the local and remote-tracking branches of the Session's checkout.
   * @returns the branches, or undefined when they could not be read.
   */
  readonly branches: () => Promise<ForgeBranches | undefined>
}

/** Full props of the New Session option. */
export type WorktreeToggleProps = InjectFace<WorktreeToggleInjected> & PropsLocale<typeof NS>

type Translate = WorktreeToggleProps['t']

function BaseMenu({ base, held, current, name, branches, request, t }: {
  readonly current: string | null
  readonly name: string | null
  readonly base: string | null
  /** Whether the worktree is being created, which freezes the base. */
  readonly held: boolean
  readonly branches: WorktreeToggleInjected['branches']
  readonly request: WorktreeToggleInjected['request']
  readonly t: Translate
}): ReactNode {
  const visibleBase = base ?? current
  const [editing, setEditing] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const save = async (): Promise<void> => {
    if (held || saving || editing === null) return
    setSaving(true)
    try {
      const branch = editing.trim()
      if (await request(base, branch === '' ? undefined : branch)) setEditing(null)
    } finally {
      setSaving(false)
    }
  }
  const close = (): void => { setEditing(null) }
  const [listed, setListed] = useState<ForgeBranches | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const show = (): void => {
    if (open) {
      setOpen(false)
      return
    }
    setLoading(true)
    void branches().then((result) => {
      setLoading(false)
      if (result === undefined) return
      setListed(result)
      setOpen(true)
    })
  }
  const items: MenuEntry[] = [
    { type: 'label', id: 'title', text: t('worktree.baseMenu') },
    ...(listed?.branches ?? []).map(name => ({
      id: name,
      label: name === listed?.current
        ? <span className={css.option}><span className={css.optionName}>{name}</span><span className={css.optionNote}>{t('worktree.currentBranch')}</span></span>
        : <span className={css.optionName}>{name}</span>,
    })),
    { id: ':name', label: t('worktree.name') },
  ]
  return <>
    <Menu
      open={open}
      items={items}
      selectedId={visibleBase ?? undefined}
      onSelect={(id) => {
        setOpen(false)
        if (held) return
        if (id === ':name') setEditing(name ?? '')
        else if (id !== visibleBase) void (name === null ? request(id) : request(id, name))
      }}
      onClose={() => { setOpen(false) }}
      side="bottom"
      align="end"
      portal
      anchor={
        <button type="button" className={css.base} aria-haspopup="menu" aria-expanded={open} disabled={loading || held} onClick={show}>
          <span className={css.baseLabel}>{visibleBase === null ? t('worktree.baseHead') : t('worktree.base', { branch: visibleBase })}</span>
          <IconChevronDownOutline14 size={12} className={clsx(css.chevron, open && css.chevronOpen)} />
        </button>
      }
    />
    {!held && editing !== null && <Modal open onClose={close} title={t('worktree.name')} closeLabel={t('review.cancel')}
      footer={<Button variant="primary" disabled={saving} onClick={() => { void save() }}>{t('settings.save')}</Button>}>
      <Input data-modal-autofocus aria-label={t('worktree.name')} value={editing} disabled={saving}
        placeholder={t('worktree.generated')} onChange={(event) => { setEditing(event.target.value) }}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void save() }} />
    </Modal>}
  </>
}

/** What the option shows for a panel state, or undefined while it stays hidden. */
function optionOf(state: ForgePanelState | null): {
  readonly blocker: Exclude<ForgeWorktreeBlocker, 'not-git'> | null
  readonly current: string | null
  readonly commit: string | null
} | undefined {
  if (state === null || !state.worktree.editable) return undefined
  const blocker = state.worktree.blocker
  if (blocker === 'not-git') return undefined
  const checkout = state.checkout
  if (checkout.state !== 'ready') return undefined
  return { blocker, current: checkout.checkout.branch, commit: checkout.checkout.commit }
}

/**
 * Render the worktree option while the Session can still start in a worktree:
 * the current branch, or the base branch menu once requested, then the checkbox.
 * A blocked request keeps its selected base visible without a menu; the checkbox
 * only withdraws it. Branch details support pointer, touch, and keyboard access.
 * The request stays fixed while the worktree is being created.
 * @param props - panel snapshot hook, request actions, and copy.
 * @returns the option, or nothing outside a known Git checkout, once a turn started,
 * the request settled, or no worktree service is mounted.
 */
export function WorktreeToggle({ usePanel, request, cancel, branches, t }: WorktreeToggleProps): ReactNode {
  const state = usePanel(snapshot => snapshot.state)
  const [pending, setPending] = useState<boolean | null>(null)
  const option = optionOf(state)
  if (state === null || option === undefined) return null
  const held = state.worktree.creation !== null
  const requested = pending ?? state.worktree.request !== null
  const usable = option.blocker === null
  const disabled = held || pending !== null || (!usable && !requested)
  const current = option.current ?? (option.commit === null ? t('checkout.detached') : t('worktree.detachedTip', { commit: option.commit }))
  const base = state.worktree.request === null ? option.current : state.worktree.request.from
  const branchText = requested ? base === null ? t('worktree.baseHead') : t('worktree.base', { branch: base }) : current
  const branchTip = requested || option.current === null ? branchText : t('worktree.currentBranchTip', { branch: option.current })
  const change = (checked: boolean): void => {
    setPending(checked)
    void (checked ? request(option.current) : cancel()).then(() => { setPending(null) })
  }
  return (
    <span className={css.root} data-forge-worktree="">
      {requested && usable ? (
        <BaseMenu base={base} current={option.current} name={state.worktree.request?.name ?? null} held={held}
          branches={branches} request={request} t={t} />
      ) : (
        <Tooltip label={branchTip} side="bottom" portal openOnClick>
          <button type="button" className={css.current} aria-label={branchTip}
            data-forge-current-branch={requested ? undefined : ''} data-forge-base-branch={requested ? '' : undefined}>
            <IconBranchOutline16 size={14} />
            <span className={css.baseLabel}>{branchText}</span>
          </button>
        </Tooltip>
      )}
      <Tooltip label={option.blocker === null ? t('worktree.hint') : t(`worktree.blocked.${option.blocker}`)} side="bottom" delayMs={500}>
        <label className={css.toggle} data-disabled={disabled ? '' : undefined}>
          <input
            type="checkbox"
            className={css.checkbox}
            checked={requested}
            disabled={disabled}
            onChange={(event) => { change(event.currentTarget.checked) }}
          />
          {t('worktree.label')}
        </label>
      </Tooltip>
    </span>
  )
}
