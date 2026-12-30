import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import { useEffect, useId, useState } from 'react'
import { Button, Input, SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MessageReply } from './index.ts'
import css from './messaging.module.css'

type Scope = 'account' | 'runtime' | 'project'
type Edit = Extract<Parameters<ClientRemote['threadMessages']['request']>[0], { action: 'configure' }>
type Field = keyof MessageReply['settings']

/** Operations for the signed-in account on the connected Runtime. */
export interface MessagingSettingsInjected {
  /** Read effective values and the layers the caller can inspect. */
  read: () => Promise<MessageReply>
  /** Change one field and return the server's committed view. */
  save: (edit: Edit) => Promise<MessageReply>
}

type SettingsProps = PropsRuntime<'settings.section'>
  & PropsLocale<'threadMessaging'>
  & InjectFace<MessagingSettingsInjected>

const fields = ['enabled', 'crossWorkspace', 'crossProject', 'collaborators', 'maxRounds', 'allowExtension'] as const

/**
 * Show project restrictions separately from personal preferences and effective values.
 * @param props - localized section and signed-in settings callbacks.
 * @returns one environment's policy editor or a retry action.
 */
export function MessagingSettings({ read, save, t }: SettingsProps) {
  const id = useId()
  const [view, setView] = useState<MessageReply>()
  const [scope, setScope] = useState<Scope>('account')
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState<'readFailed' | 'saveFailed'>()
  const [busy, setBusy] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let current = true
    void read().then(
      (values) => { if (current) setView(values) },
      () => { if (current) setError('readFailed') },
    )
    return () => { current = false }
  }, [read, attempt])

  if (error) return (
    <div className={css.feedback}>
      <p role="alert" className={css.failure}>{t(error)}</p>
      <Button variant="outline" onClick={() => {
        setError(undefined)
        setView(undefined)
        setDraft(undefined)
        retry(n => n + 1)
      }}>{t(error === 'readFailed' ? 'retry' : 'reload')}</Button>
    </div>
  )
  if (!view) return <p className={css.note} role="status">{t('loading')}</p>

  const { layers, settings } = view
  const scopes: Scope[] = layers?.project ? ['account', 'runtime', 'project'] : ['account', 'runtime']
  const active = layers && scopes.includes(scope) ? scope : 'account'
  const project = active === 'project'
  const locked = project && !layers?.canManage
  const showMembers = layers && (active !== 'runtime' || layers.project)
  const hint = active === 'runtime' && layers?.project ? 'sharedHint' : `${active}Hint` as const
  const choices = layers?.[active] ?? settings
  const account = layers?.account ?? settings
  const value = Number(draft)
  const valid = draft !== undefined && /^\d+$/.test(draft) && value >= 1 && value <= 64
  const commit = (edit: Edit) => {
    setBusy(true)
    void save(edit).then(
      (updated) => { setView(updated); setDraft(undefined) },
      () => { setError('saveFailed') },
    ).finally(() => { setBusy(false) })
  }
  const override = layers && active !== 'account' ? { scope: active, runtimeId: layers.runtimeId } as const : undefined
  const reset = override && ((field: Field) => {
    commit({ action: 'configure', ...override, field, value: null })
  })
  return (
    <div className={css.settings} role="group" aria-label={t('nav')} aria-busy={busy}>
      {layers && <SegmentedControl id={id} label={t('scope')} value={active} disabled={busy}
        options={scopes.map(option => ({ value: option, label: t(option) }))}
        onChange={(next) => { setScope(next); setDraft(undefined) }} />}
      <div {...(layers && { role: 'tabpanel', id: id + '-' + active + '-panel', 'aria-labelledby': id + '-' + active })}>
        <div className={css.context}>
          {layers && <span>{t(hint)}{locked && ' ' + t('readOnly')}</span>}
          <a className={css.guide} href={t('guideUrl')} target="_blank" rel="noopener noreferrer">{t('guide')}</a>
        </div>
        {fields.map((key) => {
          if (key === 'crossProject' && !layers || key === 'collaborators' && !showMembers) return null
          const saved = choices[key]
          const effective = settings[key]
          const limited = layers?.project?.[key]
          const restricted = limited !== undefined && (limited === false || Number(limited) < Number(layers.runtime[key] ?? account[key]))
          const source = restricted ? 'restricted' : active === 'account' && layers?.runtime[key] !== undefined ? 'overridden' : undefined
          const actual = typeof effective === 'number' ? effective : t(effective ? 'on' : 'off')
          const control = id + key
          return (
            <div key={key} className={css.item}>
              {key === 'crossWorkspace' && <>
                {!project && !settings.enabled && <p className={css.summary} role="status">{t('paused')}</p>}
                <h3 className={css.group}>{t('contacts')}</h3>
              </>}
              {key === 'maxRounds' && <h3 className={css.group}>{t('limits')}</h3>}
              <div className={css.row}>
                <div className={css.identity}>
                  <label htmlFor={control}>{t(key)}</label>
                  <span className={css.note}>{t(`${key}Hint`)}</span>
                  {!project && source && (key === 'enabled' || settings.enabled) &&
                    <span className={css.summary}>{t('effective')} · {actual} · {t(source)}</span>}
                </div>
                <div className={css.actions}>
                  {key === 'maxRounds' ? <>
                    <Input id={control} className={css.rounds as string} type="number" inputMode="numeric" min={1} max={64} step={1}
                      placeholder={project ? t('unrestricted') : String(account.maxRounds)}
                      value={draft ?? saved?.toString() ?? ''} disabled={locked || busy}
                      aria-invalid={draft !== undefined && !valid}
                      onChange={(event) => { setDraft(event.currentTarget.value) }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') { event.stopPropagation(); setDraft(undefined) }
                        if (event.key === 'Enter' && valid) commit({ action: 'configure', ...override, field: key, value })
                      }} />
                    {draft !== undefined && <Button size="sm" variant="outline" disabled={!valid || busy}
                      onClick={() => { commit({ action: 'configure', ...override, field: key, value }) }}>{t('apply')}</Button>}
                    {draft !== undefined && !valid && <span className={css.failure} role="alert">{t('range')}</span>}
                  </> : <Switch id={control} label={t(key)} checked={choices[key] ?? (project || account[key])}
                    disabled={busy || locked || draft !== undefined}
                    onChange={(enabled) => {
                      if (reset && project && enabled) reset(key)
                      else commit({ action: 'configure', ...override, field: key, value: enabled })
                    }} />}
                  {reset && !locked && saved !== undefined && (!project || key === 'maxRounds') && draft === undefined &&
                    <Button size="sm" variant="ghost" disabled={busy} aria-label={t(project ? 'clear' : 'reset') + ' ' + t(key)}
                      onClick={() => { reset(key) }}>{t(project ? 'clear' : 'reset')}</Button>}
                </div>
              </div>
              {layers && key === (showMembers ? 'collaborators' : 'crossProject') &&
                <p className={css.privacy}>{t('privacy')}</p>}
            </div>
          )
        })}
        {layers && <details className={css.help}>
          <summary>{t('more')}</summary>
          <p>{t('permissionHint')}</p>
          <p>{t('wakeHint')}</p>
        </details>}
      </div>
      {busy && <p className={css.note} role="status">{t('saving')}</p>}
    </div>
  )
}
