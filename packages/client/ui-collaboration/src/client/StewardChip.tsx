import { useState } from 'react'
import { IconShieldOutline16, Menu, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { conversationProject, type CollaborationSnapshot } from './collaboration-client.ts'
import type { NS } from './locales.ts'
import css from './StewardChip.module.css'

/** Registration-side collaboration state for the steward composer chip. */
export interface StewardChipInjected {
  maintenance?: { managementUrl?: string; read: (id: StewardChipPropsId) => void }
  hooks: {
    /** Shared Gateway collaboration snapshot, bound as useCollaboration. */
    collaboration: HostObservable<CollaborationSnapshot>
  }
}

type StewardChipPropsId = PropsRuntime<'conversation.input.status'>['sessionId']

/** Full composer status chip props. */
export type StewardChipProps =
  PropsRuntime<'conversation.input.status'>
  & InjectFace<StewardChipInjected>
  & PropsLocale<typeof NS>

/**
 * Shows the local entry with optional online actions or the managed session's audit notice.
 * Each workspace pane directs new drafts to its own session.
 * @param props - composed slot props.
 * @returns the chip for sessions in the steward space.
 */
export function StewardChip({ sessionId, useCollaboration, maintenance, t }: StewardChipProps) {
  const [open, setOpen] = useState(false)
  const steward = useCollaboration((snapshot): boolean => {
    const projectId = conversationProject(snapshot, sessionId)
    return projectId !== undefined
      && snapshot.context?.projects.some(
        project => project.projectId === projectId && project.kind === 'steward',
      ) === true
  })
  if (!steward && !maintenance) return null
  const label = maintenance ? t('steward.independent') : t('steward.chip.label')
  const site = maintenance?.managementUrl
  const button = (
    <button type="button" className={css.chip} aria-label={label}
      {...site && { 'aria-haspopup': 'menu' as const, 'aria-expanded': open, onClick: () => { setOpen(!open) } }}>
      <span className={css.icon} aria-hidden="true"><IconShieldOutline16 size={14} /></span>
      <span className={css.label} aria-hidden="true" data-clip-label>{label}</span>
    </button>
  )
  if (site) {
    return <Menu open={open} onClose={() => { setOpen(false) }} portal side="top" align="start" anchor={button}
      items={[
        { id: 'report', label: t('steward.report'), disabled: !sessionId },
        { id: 'admin', label: t('steward.admin') },
      ]}
      onSelect={(id) => {
        setOpen(false)
        if (id === 'admin') window.open(new URL('/admin/', site), '_blank', 'noopener,noreferrer')
        if (id === 'report') maintenance.read(sessionId)
      }} />
  }
  return (
    <Tooltip
      label={maintenance ? t('steward.local') : `${t('steward.banner.lead')} · ${t('steward.banner.rest')}`}
      side="top"
      portal
      openOnClick
      maxWidth={280}
    >
      {button}
    </Tooltip>
  )
}
