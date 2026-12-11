/** The deployment inventory exposes package provenance and retains stale observations. */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { DeploymentNode } from '../api.ts'
import { DeploymentReleases } from './DeploymentReleases.tsx'

describe('DeploymentReleases', () => {
  it('shows a package and a verified fallback without presenting a stale record as running', async () => {
    const commit = 'a'.repeat(40)
    const releaseId = `coharness-v0.3.0-rc.1-linux-x64-${commit.slice(0, 12)}`
    const build = {
      version: '0.3.0-rc.1', tag: 'coharness-v0.3.0-rc.1', commit, releaseId,
      platform: 'linux', arch: 'x64', repository: 'example/coharness', workflowRun: '42',
      runtimeSha256: 'b'.repeat(64),
      migrations: { governance: { latest: 156, sha256: 'c'.repeat(64) }, nodeContent: { latest: 16, sha256: 'd'.repeat(64) } },
    } as const
    const host: DeploymentNode = {
      nodeId: 'host', name: 'ubuntu', status: 'active', lastHeartbeatAt: '2026-12-11T00:00:00Z', heartbeatAgeMs: 1,
      maintenanceAppliedEpoch: '1', inflightWrites: 0, activeRuntimes: 0, quiesced: true,
      release: {
        current: true, observedAt: '2026-12-11T00:00:00Z',
        value: { releaseId, build, installation: {
          package: { build, archive: { file: `${releaseId}.tar.gz`, sha256: 'd'.repeat(64), bytes: 100 } },
          verifiedAt: '2026-12-11T00:00:00Z',
          rollback: {
            releaseId: 'bridge-156', version: '0.2.1-rc.1.coharness.1', source: { kind: 'commit', commit: 'e'.repeat(40) },
            archive: { file: 'bridge-156.tar.gz', sha256: 'f'.repeat(64), bytes: 95 },
            verifiedAt: '2026-12-11T00:00:00Z', verificationSha256: '0'.repeat(64),
          },
        } },
      },
    }
    const offline: DeploymentNode = {
      ...host, nodeId: 'offline', name: 'windows', status: 'offline', release: { ...host.release!, current: false },
    }
    render(<DeploymentReleases nodes={[host, offline]} />)
    const [live, stale] = screen.getAllByRole('listitem')
    expect(live?.textContent).toMatch(/运行中|Running/)
    expect(stale?.textContent).toMatch(/最近确认|Last observed/)
    await userEvent.click(within(live!).getByText('ubuntu'))
    expect(within(live!).getByRole('link', { name: commit }).getAttribute('href')).toBe(`https://github.com/example/coharness/commit/${commit}`)
    expect(within(live!).getByRole('link', { name: `${releaseId}.tar.gz` })).toBeTruthy()
    expect(within(live!).getByText('bridge-156.tar.gz')).toBeTruthy()
  })
})
