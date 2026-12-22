import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  clientGraphTransportViolations,
  collectPluginSurfaceFacts,
  collectPluginSurfaceViolations,
  IMMEDIATE_CLIENT_ALLOWLIST,
} from './verify-plugin-surfaces.ts'

const ROOT = resolve(import.meta.dirname, '..')

describe('verify-plugin-surfaces', () => {
  it('rejects missing live delivery and production artifact polling', () => {
    const row = {
      name: '@deepseek-ai/dsh-client-hmr',
      config: { watchArtifacts: { __jsExpr: "process.env.DSH_CLIENT_HMR === '1'" } },
    }
    expect(clientGraphTransportViolations(row)).toEqual([])
    expect(clientGraphTransportViolations(undefined)).toHaveLength(1)
    expect(clientGraphTransportViolations({ ...row, disabled: true })).toHaveLength(1)
    expect(clientGraphTransportViolations({ ...row, disabled: { __jsExpr: "process.env.DSH_CLIENT_HMR !== '1'" } })).toHaveLength(1)
    expect(clientGraphTransportViolations({ ...row, config: { watchArtifacts: true } })).toHaveLength(1)
    expect(clientGraphTransportViolations({ name: row.name })).toHaveLength(1)
  })

  it('reports the current runtime and browser partition', () => {
    const facts = collectPluginSurfaceFacts(ROOT)
    expect(facts.packageCount).toBeGreaterThan(200)
    expect(facts.bundles).toContain('@deepseek-ai/dsh-web-app')
    expect(facts.externalPluginBundles).toEqual([
      '@deepseek-ai/dsh-directory-guard',
      '@deepseek-ai/dsh-model-governance',
      '@deepseek-ai/dsh-steward-tools',
    ])
    expect(facts.dynamicClientPackages).toHaveLength(77)
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-thread-messaging')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-experimental-client-ui-sidechat')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-experimental-client-ui-read-aloud')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-experimental-client-ui-slot-inspector')
    expect(facts.dynamicClientPackages).not.toContain('@deepseek-ai/dsh-client-ui-message-feedback')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-api-remote-access')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-experimental-client-ui-forge')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-memory')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-workbench')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-open-in-app')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-cordis')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-remote-desktop')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-api-remote-desktop-controller')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-cordis-client-runner')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-api-gateway')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-session-log-export')
    expect(facts.dynamicClientPackages).toContain('@deepseek-ai/dsh-client-ui-plugin-market')
    expect(facts.staticClientPackages).toEqual([
      '@deepseek-ai/dsh-client-ui-dockkit',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-web',
    ])
    expect(facts.immediateClientPackages.every(name => IMMEDIATE_CLIENT_ALLOWLIST.has(name))).toBe(true)
    expect(facts.baseRowCount).toBeGreaterThan(50)
  })

  it('accepts live graph delivery, opt-in artifact polling and all Bundle patch targets', () => {
    const facts = collectPluginSurfaceFacts(ROOT)
    expect(collectPluginSurfaceViolations(ROOT, facts)).toEqual([])
  })
})
