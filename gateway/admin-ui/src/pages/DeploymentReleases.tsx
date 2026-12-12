/** Per-node release observations and the package authorized for rollback. */
import type { DeploymentNode } from '../api.ts'
import { Section, StatusBadge } from '../components/ui.tsx'
import { adminLanguage, translateCopy } from '../language.ts'
import { en, zh } from './deployment.copy.ts'

/**
 * Show the running or last observed release without treating an offline node's
 * retained observation as a live response.
 * @param props - Computer observations returned by deployment administration.
 * @returns The deployment version section.
 */
export function DeploymentReleases({ nodes }: { nodes: readonly DeploymentNode[] }) {
  const language = adminLanguage()
  const t = translateCopy(language, { zh, en })
  const formatTime = new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en', {
    dateStyle: 'short', timeStyle: 'medium',
  })

  return <Section title={t('releaseInventory')}>
    <ul className="deploymentReleaseList">
      {nodes.map(node => {
        const observation = node.release
        if (observation === undefined) {
          return <li className="deploymentReleaseSummary" key={node.nodeId}>
            <strong>{node.name}</strong>
            <span className="sectionMeta">{t('releaseUnreported')}</span>
          </li>
        }
        const { value, observedAt, current } = observation
        const { build, installation } = value
        const rollback = installation?.rollback
        const repository = build === null ? undefined : new URL(build.repository, 'https://github.com/')
        return <li key={node.nodeId}>
          <details>
            <summary>
              <span className="deploymentReleaseSummary">
                <strong>{node.name}</strong>
                <StatusBadge tone={current ? 'success' : 'neutral'}>{t(current ? 'releaseRunning' : 'releaseLastObserved')}</StatusBadge>
                <code className="codeText">{build?.version ?? value.releaseId}</code>
                {build !== null && <code>{build.commit.slice(0, 12)}</code>}
                <time dateTime={observedAt}>{formatTime.format(new Date(observedAt))}</time>
                <span>{rollback == null ? t('releaseRollbackUnverified') : t('releaseRollbackVersion', { version: rollback.version })}</span>
              </span>
            </summary>
            <dl className="deploymentReleaseFields">
              <dt>{t('releaseIdentifier')}</dt>
              <dd><code>{value.releaseId}</code></dd>
              {build !== null && repository !== undefined && <>
                <dt>{t('releaseCommit')}</dt>
                <dd><a href={`${repository.href}/commit/${build.commit}`}><code>{build.commit}</code></a></dd>
                <dt>{t('releaseBuild')}</dt>
                <dd><a href={`${repository.href}/actions/runs/${build.workflowRun}`}>{build.tag}</a></dd>
                <dt>{t('releasePlatform')}</dt>
                <dd><code>{build.platform} / {build.arch}</code></dd>
              </>}
              <dt>{t('releasePackage')}</dt>
              <dd>{installation === null || repository === undefined ? t('releasePackageUnverified') : <>
                <a href={`${repository.href}/releases/download/${installation.package.build.tag}/${installation.package.archive.file}`}>
                  {installation.package.archive.file}
                </a>
                <div><code>{installation.package.archive.sha256}</code></div>
              </>}</dd>
              {rollback != null && <>
                <dt>{t('releaseRollback')}</dt>
                <dd><code>{rollback.releaseId}</code> · <time dateTime={rollback.verifiedAt}>{formatTime.format(new Date(rollback.verifiedAt))}</time></dd>
                <dt>{t(rollback.source.kind === 'commit' ? 'releaseCommit' : 'releaseBaseCommit')}</dt>
                <dd><code>{rollback.source.kind === 'commit' ? rollback.source.commit : rollback.source.baseCommit}</code></dd>
                {rollback.source.kind === 'overlay' && <>
                  <dt>{t('releaseOverlay')}</dt><dd><code>{rollback.source.overlaySha256}</code></dd>
                </>}
                <dt>{t('releasePackage')}</dt>
                <dd>{rollback.archive.file}<div><code>{rollback.archive.sha256}</code></div></dd>
                <dt>{t('releaseRollbackEvidence')}</dt><dd><code>{rollback.verificationSha256}</code></dd>
              </>}
            </dl>
          </details>
        </li>
      })}
    </ul>
  </Section>
}
