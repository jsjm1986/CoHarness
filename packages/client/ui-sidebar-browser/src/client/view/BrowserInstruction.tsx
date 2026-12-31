import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconSendOutline14, IconSparkle16, Modal, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { BrowserInjected, BrowserInstructionDraft } from '../browser/BrowserController.ts'
import type { ManagedBrowserLease } from '../browser/managed-profiles-client.ts'
import css from './Browser.module.css'

export interface BrowserTask {
  readonly editor?: ReturnType<NonNullable<BrowserInjected['browserDraft']>> | undefined
  readonly chat: string | undefined
  readonly identity?: string
  readonly busy: boolean
  readonly send: (text: string, selection: string) => Promise<boolean>
}

interface InstructionProps extends BrowserTask {
  readonly t: PropsLocale<'sidebarBrowser'>['t']
  readonly preview?: string | undefined
  readonly unknown?: boolean
  readonly view?: {
    readonly profile: string
    readonly lease: ManagedBrowserLease
    readonly tab: { readonly targetId: string; readonly title: string; readonly url: string }
    readonly isCurrent: () => boolean
    readonly giveControl: () => Promise<boolean>
  }
}

/**
 * Send a browser instruction through the current chat, retaining the target until admission.
 * @param props - session sender and either a local preview address or the live managed tab.
 * @returns toolbar action with a scoped instruction dialog.
 */
export function BrowserInstruction({ t, chat, editor, identity, busy, send, preview, unknown, view }: InstructionProps): ReactNode {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const sending = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const selection = view ? [view.profile, view.lease.id, view.tab.targetId].join('.') : 'temporary.new.new'
  const page = view?.tab.url ?? preview
  const key = JSON.stringify([selection, page, unknown])
  // Navigation and unmount retire any handback, even if the same page is reopened before it settles.
  const target = useRef(0)
  useLayoutEffect(() => () => { target.current++ }, [key])
  const scopeId = useId()
  const [{ text: draft, scope }, setDraft] = useState<BrowserInstructionDraft>(() =>
    editor?.read(key) ?? { text: '', scope: 'browser' })
  const [opened, setOpened] = useState<string | undefined>(() => draft ? key : undefined)
  const draftKey = opened ?? key
  const update = (text: string, mode = scope) => {
    const value = { text, scope: mode }
    setDraft(value)
    editor?.write(draftKey, text ? value : undefined)
  }
  const close = () => {
    if (pending) return
    editor?.write(draftKey, undefined)
    setOpened(undefined)
  }
  const changed = opened !== key
  const human = view?.lease.controlOwner === 'human'
  const hasPage = page && page !== 'about:blank'
  const submit = async () => {
    if (sending.current || changed || !draft.trim()) return
    const request = target.current
    sending.current = true
    setPending(true)
    setError('')
    let returned = false
    try {
      if (view && !view.isCurrent()) {
        setError(t('task.returnFailed'))
        return
      }
      if (view && human) {
        const granted = await view.giveControl()
        if (request !== target.current) return
        if (!granted || !view.isCurrent()) {
          setError(t('task.returnFailed'))
          return
        }
        returned = true
      }
      const instruction = view && hasPage ? t('task.selectedPrompt')
        : preview ? t('task.previewPrompt').replace('{url}', () => preview)
          : t('task.blankPrompt')
      const access = t(scope === 'browser' ? 'task.browserPrompt' : 'task.pagePrompt')
      editor?.write(key, undefined)
      if (await send(instruction + ' ' + access + '\n' + draft.trim(), scope + '.' + selection)) {
        setDraft({ text: '', scope: 'browser' })
        setOpened(undefined)
      } else {
        setError(t(returned ? 'task.returnedUnsent' : 'task.failed'))
      }
    } catch {
      setError(t(returned ? 'task.returnedUnsent' : 'task.failed'))
    } finally {
      sending.current = false
      setPending(false)
    }
  }

  return (
    <>
      <Button size="sm" variant="soft" icon={<IconSparkle16 size={14} />} onClick={() => { setError(''); setOpened(key) }}>
        {t('task.ask')}
      </Button>
      <Modal open={opened !== undefined} title={t('task.title')} closeLabel={t('task.close')}
        className={`${css.taskModal}`} onClose={close}
        footer={<>
          <Button size="sm" disabled={pending} onClick={close}>{t('task.cancel')}</Button>
          <Button size="sm" variant="primary" icon={<IconSendOutline14 />} disabled={pending || changed || !draft.trim()}
            onClick={() => void submit()}>
            {pending ? t('task.sending') : human ? t('task.returnSend') : busy ? t('task.queue') : t('task.send')}
          </Button>
        </>}>
        <div className={css.taskBody}>
          <dl className={css.taskContext}>
            <dt>{t('task.chat')}</dt><dd>{chat || t('task.current')}</dd>
            <dt>{t('managed.modeLabel')}</dt><dd>{identity ?? t('managed.temporaryShort')}</dd>
            {hasPage ? <><dt>{t('task.page')}</dt><dd title={page}>{view?.tab.title || page}</dd></> : null}
          </dl>
          <div className={css.taskScope}>
            <span>{t('task.scope')}</span>
            <SegmentedControl id={scopeId} label={t('task.scope')} value={scope} disabled={pending}
              options={[{ value: 'browser', label: t('task.browser') }, { value: 'page', label: t('task.pageOnly') }]}
              onChange={(mode) => { update(draft, mode) }} />
            {(['browser', 'page'] as const).map(mode => (
              <p key={mode} className={css.taskHint} hidden={scope !== mode} role="tabpanel"
                id={scopeId + '-' + mode + '-panel'} aria-labelledby={scopeId + '-' + mode}>
                {t(mode === 'browser' ? 'task.browserHint' : 'task.pageHint')}
              </p>
            ))}
          </div>
          <p className={css.taskHint}>{unknown ? t('task.unknown') : preview ? t('task.reopen')
            : human ? t('task.returnHint') : t('task.hint')}</p>
          <textarea data-modal-autofocus ref={input} className={css.taskInput} rows={4} disabled={pending}
            value={draft} aria-label={t('task.instruction')} placeholder={t(hasPage ? 'task.example' : 'task.blankExample')}
            onChange={(event) => { update(event.currentTarget.value) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                void submit()
              }
            }} />
          {hasPage ? <div className={css.browserActions}>
            {(['summary', 'check', 'table'] as const).map(item =>
              <Button key={item} variant="outline" size="sm" disabled={pending} onClick={() => {
                update((draft.trim() ? draft + '\n' : '') + t(`task.${item}Text`))
                input.current?.focus()
              }}>{t(`task.${item}`)}</Button>)}
          </div> : null}
          {changed || error ? <p role="alert" className={css.taskError}>{changed ? t('task.changed') : error}</p> : null}
        </div>
      </Modal>
    </>
  )
}
