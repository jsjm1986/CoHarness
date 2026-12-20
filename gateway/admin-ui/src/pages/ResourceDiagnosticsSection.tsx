/** The resource view and its response parser load only on explicit inspection. */
import { ChevronDown, ChevronUp } from 'lucide-react'
import { Suspense, useId, useMemo, useState } from 'react'
import type { RuntimeNodeId } from '../api.ts'
import { lazyPage } from '../components/async-route.tsx'
import { Button, LoadingState, Section } from '../components/ui.tsx'
import { adminLanguage, translateCopy } from '../language.ts'
import { usePendingEdits } from '../pending-edits.tsx'
import { zh, en } from './deployment.copy.ts'

const ResourceDiagnosticsPanel = lazyPage(() => import('./ResourceDiagnosticsPanel.tsx'))

/**
 * @param props - selected computer, also used as the component key to discard previous readings and confirmations.
 * @returns the Deployment page's on-demand admission controls.
 */
export function ResourceDiagnosticsSection({ nodeId }: { nodeId: RuntimeNodeId }) {
  const t = useMemo(() => translateCopy(adminLanguage(), { zh, en }), [])
  const [expanded, setExpanded] = useState(false)
  const [pending, setPending] = useState(false)
  usePendingEdits(pending)
  const id = useId()
  return <Section flush title={t('resources')} meta={t('resourceHint')} actions={
    <Button icon={expanded ? ChevronUp : ChevronDown} aria-expanded={expanded} aria-controls={id}
      disabled={pending} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('hideResources') : t('showResources')}
    </Button>
  }>
    <div hidden={!expanded} id={id}>
      {expanded && <Suspense fallback={<LoadingState />}>
        <ResourceDiagnosticsPanel nodeId={nodeId} pending={pending} setPending={setPending} />
      </Suspense>}
    </div>
  </Section>
}
