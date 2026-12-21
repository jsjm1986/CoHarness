import { useEffect, useId, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MessageReply } from './index.ts'
import css from './messaging.module.css'

type Settings = MessageReply['settings']

/** Operations for the signed-in account. */
export interface MessagingSettingsInjected {
  /** Read the effective values on entry and after an uncertain write. */
  read: () => Promise<Settings>
  /** Change one switch without overwriting permissions changed in another client. */
  save: (field: keyof Settings, value: boolean) => Promise<Settings>
}

type SettingsProps = PropsRuntime<'settings.section'>
  & PropsLocale<'threadMessaging'>
  & InjectFace<MessagingSettingsInjected>

/**
 * Render one account policy at a time. An unconfirmed write requires a fresh read before another edit.
 * @param props - the localized Settings slot and its policy callbacks.
 * @returns three switches or the current loading and recovery actions.
 */
export function MessagingSettings({ read, save, t }: SettingsProps) {
  const id = useId()
  const [settings, setSettings] = useState<Settings>()
  const [error, setError] = useState<'readFailed' | 'saveFailed'>()
  const [busy, setBusy] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let current = true
    void read().then(
      (values) => { if (current) setSettings(values) },
      () => { if (current) setError('readFailed') },
    )
    return () => { current = false }
  }, [read, attempt])

  if (error) {
    return (
      <div className={css.feedback}>
        <p role="alert" className={css.failure}>{t(error)}</p>
        <Button
          variant="outline"
          onClick={() => {
            setError(undefined)
            setSettings(undefined)
            retry(n => n + 1)
          }}
        >
          {t(error === 'readFailed' ? 'retry' : 'reload')}
        </Button>
      </div>
    )
  }

  if (!settings) return <p className={css.note} role="status">{t('loading')}</p>

  return (
    <div className={css.settings} aria-busy={busy}>
      {(['enabled', 'crossProject', 'collaborators'] as const).map(key => (
        <div key={key} className={css.row}>
          <div className={css.identity}>
            <label htmlFor={id + key}>{t(key)}</label>
            <span className={css.note}>{t(`${key}Hint`)}</span>
          </div>
          <Switch
            id={id + key}
            label={t(key)}
            checked={settings[key]}
            disabled={busy}
            onChange={(value) => {
              setBusy(true)
              void save(key, value).then(
                (updated) => { setSettings(updated) },
                () => { setError('saveFailed') },
              ).finally(() => { setBusy(false) })
            }}
          />
        </div>
      ))}
      {busy && <p className={css.note} role="status">{t('saving')}</p>}
    </div>
  )
}
