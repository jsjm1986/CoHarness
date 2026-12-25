import { memo, useEffect, useState } from 'react'
import type { ConversationSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { formatMessageClock, formatRunDuration } from './message-chrome.ts'
import css from './ChatView.module.css'

interface ClockProps {
  startTime: number
  clock: ConversationSnapshot['hostClock']
  t: ChatViewSlotProps['t']
  /** Sum of already closed turns when displaying the session total. */
  totalMs?: number
}

/** Some devices suspend performance.now() during sleep. Compare deltas so device skew cancels. */
function sleepGap(clock: ClockProps['clock']): number {
  if (clock === undefined) return 0
  const gap = Date.now() - clock.wallNow - (performance.now() - clock.monotonicNow)
  return gap > 1_000 ? gap : 0
}

/** Legacy hosts have a logged timestamp but no clock sample. */
function elapsedSince(startTime: number, clock: ClockProps['clock'], suspendedMs: number): number {
  const now = clock === undefined ? Date.now() : clock.serverNow + (performance.now() - clock.monotonicNow) + suspendedMs
  return Math.max(0, now - startTime)
}

/**
 * Tick only this reading at whole-second boundaries while the document is visible.
 * @param props - Host start, clock sample, translation seat and optional prior run time.
 * @returns A running turn tooltip or the live total in the open statistics dialog.
 */
export const TurnClock = memo(function TurnClock({ startTime, clock, t, totalMs }: ClockProps) {
  const previous = totalMs ?? 0
  const [seconds, setSeconds] = useState(() => Math.floor((previous + elapsedSince(startTime, clock, sleepGap(clock))) / 1_000))
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let suspendedMs = 0
    const tick = (): void => {
      const ms = previous + elapsedSince(startTime, clock, suspendedMs)
      setSeconds(Math.floor(ms / 1_000))
      timer = setTimeout(tick, Math.ceil(1_000 - ms % 1_000))
    }
    const resume = (): void => {
      clearTimeout(timer)
      if (document.hidden) return
      suspendedMs = sleepGap(clock)
      tick()
    }
    resume()
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
    window.addEventListener('focus', resume)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('focus', resume)
    }
  }, [startTime, clock, previous])
  if (totalMs === undefined && seconds === 0) return null
  const elapsed = seconds * 1_000
  const duration = formatRunDuration(elapsed, t).map(part => part.text).join('')
  if (totalMs !== undefined) return duration
  return (
    <Tooltip
      label={() => t('chat.elapsedDetails', { time: formatMessageClock(startTime, t, startTime + elapsed, true), duration })}
      side="top"
      portal
      openOnClick
    >
      <span className={css.turnStatusClock} data-running-elapsed aria-hidden>{t('chat.elapsed', { duration })}</span>
    </Tooltip>
  )
})
