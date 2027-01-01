/** Management authority is checked independently of profile and tool permissions. */
import { expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { GatewayRequestPrincipal } from '@deepseek-ai/dsh-gateway-runtime'
import type { PluginEntryId, PluginInventoryReport, PluginSelectionId } from '@deepseek-ai/dsh-plugin-manager/types'
import { gatewayPluginManagementAuthorization, parseInstallSourcePolicy, verifyGatewayProjectProfile } from '../src/plugin-management.ts'

function fixture() {
  const principal: GatewayRequestPrincipal = {
    assertion: 'verified-assertion',
    claims: {
      version: 1, issuer: 'harness-gateway', audience: 'dsh-runtime', organization: 'acme',
      user: { id: 1, username: 'admin', displayName: 'Admin', role: 'admin' },
      scope: { kind: 'personal' }, runtime: { kind: 'user', id: 1, generation: 1 },
      issuedAt: Date.now(), expiresAt: Date.now() + 60_000, nonce: 'management-test',
    },
  }
  const current = vi.fn<() => GatewayRequestPrincipal | undefined>(() => principal)
  const request = vi.fn(async () => new Response(null, { status: 204 }))
  const lifetime = new AbortController()
  const policy = gatewayPluginManagementAuthorization({ current, request }, lifetime.signal)
  return { principal, current, request, lifetime, policy }
}

it('requires a fresh Gateway decision for every profile operation', async () => {
  const { principal, request, lifetime, policy } = fixture()
  await policy.authorize()
  expect(request).toHaveBeenCalledWith('/internal/runtime/plugin-management/authorize', {
    method: 'POST', principal, signal: lifetime.signal,
  })
  request.mockResolvedValue(new Response('{}', { status: 403 }))
  await expect(policy.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  expect(request).toHaveBeenCalledTimes(2)
  for (const module of ['model-governance', 'directory-guard', 'fs-sandbox', 'sandbox-local', 'bash-sandbox', 'pwsh-sandbox',
    'permission-presets', 'user-approval', 'userdoc-gateway', 'steward-tools', 'gateway-runtime/resource-budget',
    'gateway-execution/desktop-availability', 'project-questions-gateway']) {
    expect(policy.protectedModules).toContain(`@deepseek-ai/dsh-${module}`)
  }
})

it('rejects oversized plugin-state replies on read and conflicting publication', async () => {
  const { request, policy } = fixture()
  const headers = { 'content-length': String(64 * 1024 * 1024 + 1) }
  request.mockResolvedValueOnce(new Response('{}', { status: 200, headers }))
  await expect(policy.readDesiredState!()).rejects.toThrow('Gateway response exceeds')
  request.mockResolvedValueOnce(new Response('{}', { status: 409, headers }))
  await expect(policy.publishDesiredState!({ entries: [], bundles: [] }, '1')).rejects.toThrow('Gateway response exceeds')
})

it.each(['absent', 'expired', 'scoped'] as const)('refuses %s authority before contacting the Gateway', async (reason) => {
  const { principal, current, request, policy } = fixture()
  if (reason === 'absent') current.mockReturnValue(undefined)
  if (reason === 'expired') principal.claims.expiresAt = Date.now()
  if (reason === 'scoped') principal.claims.purpose = 'archive-read'
  await expect(policy.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  expect(request).not.toHaveBeenCalled()
})

it('records a switch using only the Runtime credential and rejects a missing selection acknowledgement', async () => {
  const { request, lifetime, policy } = fixture()
  const selection = { step: 'begin' as const, id: brandString<PluginSelectionId>('af4ec0dd-0482-490a-8474-10c33bc53993'),
    state: { entries: [], bundles: ['core'] } }
  request.mockResolvedValueOnce(Response.json({ recorded: true }))
  await policy.observeSelection!(selection)
  expect(request).toHaveBeenCalledWith('/internal/runtime/plugin-state', {
    method: 'POST', principal: false, signal: lifetime.signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ selection }),
  })
  request.mockResolvedValueOnce(Response.json({ revision: '4' }))
  await expect(policy.observeSelection!(selection)).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  const finish = { ...selection, step: 'finish' as const, outcome: 'failed' as const }
  request.mockResolvedValueOnce(Response.json({}, { status: 409 }))
  await expect(policy.observeSelection!(finish)).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  expect(request).toHaveBeenLastCalledWith('/internal/runtime/plugin-state', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ selection: finish }),
  }))
  lifetime.abort(new Error('provider stopped'))
  await expect(policy.observeSelection!(selection)).rejects.toThrow('provider stopped')
  expect(request).toHaveBeenCalledTimes(3)
})

it('opens reads to every caller while manage still asks the Gateway', async () => {
  const { current, request, policy } = fixture()
  await policy.authorize('read')
  current.mockReturnValue(undefined)
  await policy.authorize('read')
  expect(request).not.toHaveBeenCalled()
  await expect(policy.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  expect(request).not.toHaveBeenCalled()
})

it('reads and publishes the runtime desired state through the plugin-state path', async () => {
  const { request, lifetime, policy } = fixture()
  request.mockResolvedValueOnce(new Response(JSON.stringify({ revision: '4', state: { entries: [], bundles: ['core'] } }), { status: 200 }))
  expect(await policy.readDesiredState!()).toEqual({ revision: '4', state: { entries: [], bundles: ['core'] } })
  expect(request).toHaveBeenLastCalledWith('/internal/runtime/plugin-state', { method: 'GET', signal: lifetime.signal })
  request.mockResolvedValueOnce(new Response(JSON.stringify({ revision: '5' }), { status: 200 }))
  expect(await policy.publishDesiredState!({ entries: [], bundles: ['core'] }, '4')).toEqual({ status: 'applied', revision: '5' })
  expect(request).toHaveBeenLastCalledWith('/internal/runtime/plugin-state', expect.objectContaining({ method: 'POST' }))
  const current = { revision: '7', state: null }
  request.mockResolvedValueOnce(new Response(JSON.stringify(current), { status: 409 }))
  expect(await policy.publishDesiredState!({ entries: [], bundles: ['core'] }, '5')).toEqual({ status: 'conflict', current })
  request.mockResolvedValueOnce(new Response('{}', { status: 503 }))
  await expect(policy.publishDesiredState!({ entries: [], bundles: ['core'] }, '7')).rejects.toThrow('503')
})

it.each([{ error: 'Plugin selection requires review' }, { revision: '7' }, { state: null }, null])(
  'rejects a 409 without a complete replacement snapshot when publishing plugin state (%j)', async (body) => {
    const { request, policy } = fixture()
    request.mockResolvedValueOnce(Response.json(body, { status: 409 }))
    await expect(policy.publishDesiredState!({ entries: [], bundles: ['core'] }, '4')).rejects.toThrow('409')
    expect(request).toHaveBeenCalledOnce()
  },
)

it('posts the observed inventory through the plugin-inventory path', async () => {
  const { request, lifetime, policy } = fixture()
  const snapshot: PluginInventoryReport = {
    bundles: [{ name: '@team/collab', enabled: true, installed: true, optional: false, removable: true, rows: [], overrides: [] }],
    plugins: [{ entryId: brandString<PluginEntryId>('e1'), moduleName: '@team/collab/rows', enabled: true, fiberPhase: 'active', patchId: 'p1' }],
  }
  await policy.reportInventory!(snapshot)
  expect(request).toHaveBeenLastCalledWith('/internal/runtime/plugin-inventory', {
    method: 'POST', signal: lifetime.signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshot }),
  })
  request.mockResolvedValueOnce(new Response('{}', { status: 503 }))
  await expect(policy.reportInventory!(snapshot)).rejects.toThrow('503')
})

it('lets the Gateway judge a member principal, grant or not', async () => {
  const { principal, request, policy } = fixture()
  principal.claims.user.role = 'user'
  await policy.authorize()
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValue(new Response('{}', { status: 403 }))
  await expect(policy.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  expect(request).toHaveBeenCalledTimes(2)
})

it('rejects a retained authority after its provider unloads', async () => {
  const { lifetime, request, policy } = fixture()
  lifetime.abort(new Error('provider stopped'))
  await expect(policy.authorize()).rejects.toThrow('provider stopped')
  expect(request).not.toHaveBeenCalled()
})

it('accepts the dedicated profile-management assertion and still rechecks the Gateway', async () => {
  const { principal, policy, request } = fixture()
  principal.claims.purpose = 'plugin-admin'
  await policy.authorize()
  expect(request).toHaveBeenCalledTimes(1)
  principal.claims.purpose = 'terminal-admin'
  await expect(policy.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  expect(request).toHaveBeenCalledTimes(1)
})

it('gates install specs by the deployment source policy', async () => {
  const { current, request, lifetime } = fixture()
  const sources = parseInstallSourcePolicy('git:github.com,tarball:cdn.example.com')
  const policy = gatewayPluginManagementAuthorization({ current, request }, lifetime.signal, sources)
  await policy.authorizeInstall!({ kind: 'registry', spec: 'dsh-plugin-x', name: 'dsh-plugin-x' })
  await policy.authorizeInstall!({ kind: 'git', spec: 'github:a/b', host: 'github.com' })
  await expect(policy.authorizeInstall!({ kind: 'git', spec: 'git@evil.example:a/b', host: 'evil.example' }))
    .rejects.toMatchObject({ code: 'plugin-management/install-source' })
  await expect(policy.authorizeInstall!({ kind: 'path', spec: '/opt/x', path: '/opt/x' }))
    .rejects.toMatchObject({ code: 'plugin-management/install-source' })
  await expect(policy.authorizeInstall!({ kind: 'tarball', spec: 'https://other.example/x.tgz', host: 'other.example' }))
    .rejects.toMatchObject({ code: 'plugin-management/install-source' })
  await expect(policy.authorizeInstall!({ kind: 'tarball', spec: 'https://cdn.example.com/x.tgz', host: 'cdn.example.com' }))
    .resolves.toBeUndefined()
  await expect(policy.authorizeInstall!({ kind: 'tarball', spec: '/opt/bundle.tgz', path: '/opt/bundle.tgz' }))
    .rejects.toMatchObject({ code: 'plugin-management/install-source' })
  expect(request).not.toHaveBeenCalled()
})

it('admits configured registries or destinations explicitly selected by the operator host policy', () => {
  const { current, request, lifetime } = fixture()
  const configured = gatewayPluginManagementAuthorization({ current, request }, lifetime.signal, parseInstallSourcePolicy(undefined))
  expect(configured.allowsInstallRegistry?.('https://registry.example.test/', true)).toBe(true)
  expect(configured.allowsInstallRegistry?.('https://registry.example.test/', false)).toBe(false)
  const sources = parseInstallSourcePolicy('registry:registry.example.test:8443')
  const restricted = gatewayPluginManagementAuthorization({ current, request }, lifetime.signal, sources)
  expect(restricted.allowsInstallRegistry?.('https://registry.example.test:8443/deployment/', false)).toBe(true)
  expect(restricted.allowsInstallRegistry?.('https://registry.example.test/', true)).toBe(false)
})

it('defaults the source policy to registry specs only and opens every form without one', async () => {
  const { current, request, lifetime } = fixture()
  const restricted = gatewayPluginManagementAuthorization({ current, request }, lifetime.signal, parseInstallSourcePolicy(undefined))
  await expect(restricted.authorizeInstall!({ kind: 'path', spec: '/opt/x', path: '/opt/x' }))
    .rejects.toMatchObject({ code: 'plugin-management/install-source' })
  const open = gatewayPluginManagementAuthorization({ current, request }, lifetime.signal)
  await open.authorizeInstall!({ kind: 'path', spec: '/opt/x', path: '/opt/x' })
})

it('fails startup on a malformed source policy entry', () => {
  expect(() => parseInstallSourcePolicy('registry,floppy')).toThrow('HGW_PLUGIN_INSTALL_SOURCES')
  expect(() => parseInstallSourcePolicy('git:')).toThrow('HGW_PLUGIN_INSTALL_SOURCES')
})

it('refuses project reload until the Runtime credential verifies the on-disk profile', async () => {
  const { request, lifetime } = fixture()
  request.mockResolvedValue(new Response('{}', { status:503 }))
  await expect(verifyGatewayProjectProfile({ request },lifetime.signal)).rejects.toMatchObject({ code:'plugin-management/forbidden' })
  request.mockResolvedValue(new Response(null,{ status:204 }))
  await expect(verifyGatewayProjectProfile({ request },lifetime.signal)).resolves.toBeUndefined()
  expect(request).toHaveBeenLastCalledWith('/internal/runtime/plugin-state/verify-profile',{ method:'POST',signal:lifetime.signal })
})
