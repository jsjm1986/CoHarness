/** Persistent Agent PTYs remain separate from user-created terminals. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentTerminalControls } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { AgentTerminalInfo, AgentTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './AgentTerminals.module.css'

type Props = PropsLocale<'sidebarTerminal'> & {
  readonly controls: AgentTerminalControls
  readonly close: () => void
}

/**
 * Read a bounded tail and enter a line in an existing Agent PTY. Closing never transfers control.
 * @param props - account-bound actions, dismissal and localized terminal copy.
 * @returns the terminal chooser and the selected PTY's controls.
 */
export function AgentTerminals({ controls, close, t }: Props): ReactNode {
  const [sessions, setSessions] = useState<readonly AgentTerminalInfo[]>([])
  const [selected, setSelected] = useState<AgentTerminalId | null>(null)
  const [text, setText] = useState('')
  const [output, setOutput] = useState('')
  const [revision, setRevision] = useState(0)
  const [reading, setReading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const action = useRef<AbortController | null>(null)
  const chosen = sessions.find(item => item.id === selected)
  useEffect(() => controls.onRevoke(close), [controls, close])
  useEffect(() => () => { action.current?.abort() }, [])
  useEffect(() => {
    const operation = new AbortController()
    const { signal } = operation
    setReading(true)
    void (async () => {
      try {
        const list = await controls.list(signal)
        const id = list.find(item => item.id === selected)?.id ?? list[0]?.id ?? null
        const data = id === null ? '' : await controls.read(id, signal)
        if (signal.aborted) return
        if (id !== selected) setText('')
        setSessions(list)
        setSelected(id)
        setOutput(data)
        setFailed(false)
      } catch (error) {
        if (signal.aborted) return
        void error // Do not display a stale account's screen when a read is refused.
        setOutput('')
        setSessions([])
        setFailed(true)
      } finally {
        if (!signal.aborted) setReading(false)
      }
    })()
    return () => { operation.abort() }
  }, [controls, revision, selected])
  const send = async (giveBack: boolean): Promise<void> => {
    if (action.current !== null || chosen === undefined || reading) return
    const operation = new AbortController()
    action.current = operation
    setBusy(true)
    setText('')
    try {
      if (giveBack) await controls.handBack(chosen.id, operation.signal)
      else await controls.write(chosen.id, text + '\r', operation.signal)
      if (!operation.signal.aborted) setRevision(current => current + 1)
    } catch (error) {
      void error // Delivery may be uncertain. Require a fresh read before another explicit send.
      if (!operation.signal.aborted) setFailed(true)
    } finally {
      action.current = null
      if (!operation.signal.aborted) setBusy(false)
    }
  }
  return <Modal open onClose={close} title={t('agentTitle')} closeLabel={t('dismissNotice')} pinShortChrome
    footer={<>
      <Button variant="outline" disabled={busy || reading} onClick={() => { setRevision(current => current + 1) }}>{t('agentRefresh')}</Button>
      {chosen?.control === 'user' && <Button variant="outline" disabled={busy || reading || failed}
        onClick={() => { void send(true) }}>{t('handBack')}</Button>}
    </>}>
    <div className={css.body}>
      {failed && <p role="alert">{t('agentDenied')}</p>}
      {reading && <p role="status">{t('loading')}</p>}
      {!reading && !failed && sessions.length === 0 && <p>{t('agentNone')}</p>}
      {sessions.length > 0 && <select aria-label={t('agentTitle')} disabled={busy || reading}
        value={selected ?? ''} onChange={(event) => {
          const id = sessions.find(item => item.id === event.target.value)?.id ?? null
          setOutput('')
          setText('')
          setSelected(id)
        }}>
        {sessions.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>}
      {chosen !== undefined && <>
        <pre className={css.output} dir="auto">{output}</pre>
        <span>{t('agentNotice')}</span>
        {chosen.running && <>
          <input type="text" autoComplete="off" disabled={busy || reading || failed} aria-label={t('agentInput')}
            value={text} onChange={(event) => { setText(event.target.value) }} />
          <Button variant="primary" disabled={busy || reading || failed || text === ''}
            onClick={() => { void send(false) }}>{t(chosen.control === 'user' ? 'agentSend' : 'agentTake')}</Button>
        </>}
      </>}
    </div>
  </Modal>
}
