/** Assembled acceptance using the built CLI profile, real pnpm and actual Admin HTTP routes. */
import { responsiveBrowser, responsiveMobileEmulation } from './responsive-browser.ts'
import { auditAdminState } from './admin-responsive-state.ts'
import type { Locator, Route } from 'playwright'
import { spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import type { AddressInfo } from 'node:net'

import { expect, it } from 'vitest'
import { compareOrRefreshGolden, webSnapshotMode } from './expected.ts'
import { fileURLToPath } from 'node:url'

const DIRECTORY = fileURLToPath(new URL('./snapshots/plugin-administration', import.meta.url))
const matrix = process.env.DSH_FEATURE_MATRIX === '1'
import { loadConfig } from '../../../gateway/src/config.ts'
import { openDb } from '../../../gateway/src/db.ts'
import { AuthService } from '../../../gateway/src/auth.ts'
import { UserService } from '../../../gateway/src/users.ts'
import { ProjectService } from '../../../gateway/src/projects.ts'
import { AuditService } from '../../../gateway/src/audit.ts'
import { InstanceManager } from '../../../gateway/src/instances.ts'
import { GatewayPrincipalSigner, PRINCIPAL_HEADER } from '../../../gateway/src/principal.ts'
import { GatewayPluginManagement } from '../../../gateway/src/plugin-management.ts'
import { parseDesiredState, PluginStateError, readObservedState } from '../../../gateway/src/plugin-state.ts'
import { INSTANCE_PROFILE } from '../../../gateway/src/instances.ts'
import { createGatewayServer, type GatewayDeps } from '../../../gateway/src/server.ts'
import { createAdminApiHandler } from '../../../gateway/src/admin-api.ts'
import { RuntimeCatalogError, type RuntimeCatalogEntry, type RuntimeId, type RuntimeNodeId } from '../../../gateway/src/runtime-catalog.ts'

it('installs a local bundle through the built Admin workflow and verifies the real profile files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-admin-browser-'))
  const cleanup: Array<() => unknown> = [() => rm(root, { recursive: true, force: true })]
  try {
    const bundle = join(root, 'bundle'), home = join(root, 'users/admin/dsh')
    await mkdir(bundle)
    await writeFile(join(bundle, 'package.json'), JSON.stringify({ name: '@fixture/admin-install', version: '1.0.0', description: 'Administrative installation acceptance', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    await writeFile(join(bundle, 'cordis.patch.yml'), '[]\n')
    const pair = generateKeyPairSync('ed25519')
    const db = openDb(join(root, 'gateway.sqlite')); cleanup.push(() => { db.close() })
    const cfg = loadConfig({ HGW_USERS_ROOT: join(root, 'users'), HGW_PROJECTS_ROOT: join(root, 'projects'), HGW_UPSTREAM_TIMEOUT_MS: '120000' })
    const instances = new InstanceManager(db, cfg)
    instances.isLive = async () => true; instances.generationOf = async () => 1
    // The runtime port is bound by the spawned CLI below; reads happen only after it reports its address.
    let runtimePort = 0
    instances.portOf = async () => runtimePort
    let leases = 0
    instances.operationRef = async (_target, delta, generation) => { expect(generation).toBe(1); leases += delta }
    const deps: GatewayDeps = { cfg, instances, auth: new AuthService(db, cfg),
      users: new UserService(db, cfg), projects: new ProjectService(db, cfg), audit: new AuditService(db) }
    const admin = await deps.users.create({ username: 'admin', password: 'fixture-password', role: 'admin' })
    await deps.users.changeOwnPassword(admin.id, 'fixture-password')
    const runtimeId = randomUUID() as RuntimeId, nodeId = randomUUID() as RuntimeNodeId
    const environment: RuntimeCatalogEntry = { id: runtimeId, owner: { kind: 'personal', id: admin.id, name: admin.displayName },
      node: { id: nodeId, name: 'Plugin fixture computer', status: 'active', lastHeartbeatAt: null },
      routing: 'local', observedState: 'ready', generation: 1 }
    const resolveEnvironment = async (_actor: unknown, id: string) => {
      if (id !== runtimeId) throw new RuntimeCatalogError(404, 'runtime-catalog/not-found')
      return environment
    }
    // This fixture owns one externally launched process; its SQLite owner row and allocation name refer to that process.
    instances.resolveTarget = async (target) => {
      if (typeof target === 'number') target = { kind: 'user', id: target }
      if (target.kind !== 'user' || target.id !== admin.id || target.runtimeId !== undefined && target.runtimeId !== runtimeId) {
        throw new RuntimeCatalogError(404, 'runtime-catalog/not-found')
      }
      return { ...target, runtimeId }
    }
    deps.runtimeCatalog = {
      pageForAccount: async () => ({ items: [environment], nextCursor: null }),
      pageForAdministrator: async () => ({ items: [environment], nextCursor: null }),
      pageForAdministratorOwner: async (_actor, owner) => ({ items: owner.kind === 'personal' && owner.id === admin.id ? [environment] : [], nextCursor: null }),
      resolveForAccount: resolveEnvironment, resolveForAdministrator: resolveEnvironment,
    }
    const unsupportedAllocation = async (): Promise<never> => { throw new Error('Allocation mutations are outside the plugin fixture') }
    deps.runtimeManagement = { policy: unsupportedAllocation, setPolicy: unsupportedAllocation, allocate: unsupportedAllocation,
      allocationReceipt: unsupportedAllocation, retire: unsupportedAllocation }
    deps.nodeServiceIdentity = { nodeId, organizationId: 'fixture', authorize: async () => { throw new Error('The plugin fixture has no node bridge') } }
    deps.pluginManagement = new GatewayPluginManagement(deps, new GatewayPrincipalSigner(pair.privateKey, 'fixture', 30000), nodeId)
    // In-memory fixture runtime plane: the production /internal/runtime/*
    // endpoints are PostgreSQL-backed node infrastructure the fixture cannot
    // host, so it authenticates the one credential it issued and answers the
    // exact wire protocols — resource admission with admit-immediately
    // semantics and administrator plugin management — in memory.
    const fixturePolicy = {
      sampleMs: 50, staleMs: 5000, cpuTarget: 0.9, eventLoopTargetMs: 100,
      linuxMemoryReserveRatio: 0.1, maxQueued: 64, maxQueuedPerUser: 64,
      maxQueuedPerProject: 64, maxQueuedBytes: 1048576, maxWaitMs: 30000,
    }
    // Only desired-state writes compare revisions. Inventory reports are
    // acknowledged without storage, and access replies use fixed revisions.
    const stateRows = new Map<string, { revision: number; state: unknown; applied: number }>()
    const stateKey = (target: { kind: string; id: number }) => `${target.kind}:${target.id}`
    const rowFor = (key: string) => stateRows.get(key) ?? { revision: 0, state: null, applied: 0 }
    const fixturePluginState = {
      async get(target: { kind: string; id: number }) {
        const row = rowFor(stateKey(target))
        return { revision: String(row.revision), state: row.state }
      },
      async set(target: { kind: string; id: number }, state: unknown, revision: unknown) {
        const key = stateKey(target), row = rowFor(key)
        if (String(row.revision) !== revision) throw new PluginStateError(409, 'plugin state changed; reload before saving')
        if (state === null) stateRows.delete(key)
        else stateRows.set(key, { ...row, revision: row.revision + 1, state })
        return { revision: String(rowFor(key).revision), state: rowFor(key).state }
      },
      async readForSubject(subject: { target?: { kind: string; id: number } }) {
        const row = rowFor(stateKey(subject.target ?? { kind: 'user', id: admin.id }))
        return { revision: String(row.revision), state: row.state, appliedRevision: String(row.applied) }
      },
      async publishForSubject(subject: { target?: { kind: string; id: number } }, state: unknown, baseRevision: unknown) {
        const key = stateKey(subject.target ?? { kind: 'user', id: admin.id }), row = rowFor(key)
        if (typeof baseRevision !== 'string' || baseRevision !== String(row.revision)) {
          return { status: 'conflict' as const, current: { revision: String(row.revision), state: row.state } }
        }
        stateRows.set(key, { ...row, revision: row.revision + 1, state })
        return { status: 'applied' as const, revision: String(row.revision + 1) }
      },
      async markApplied(target: { kind: string; id: number }, revision: unknown) {
        const key = stateKey(target), row = rowFor(key)
        stateRows.set(key, { ...row, applied: typeof revision === 'string' ? Number(revision) : row.revision })
      },
      async applied(target: { kind: string; id: number }) { return String(rowFor(stateKey(target)).applied) },
      async observed(dshHome: string) { return await readObservedState(join(dshHome, 'profiles', INSTANCE_PROFILE)) },
      async projection() { return null },
      async project() {},
      async list() {
        return [...stateRows.entries()].map(([key, row]) => {
          const [kind, id] = key.split(':')
          const entries = (row.state as { entries?: unknown[] })?.entries?.length ?? 0
          return { target: { kind, id: Number(id) }, revision: String(row.revision), entries }
        })
      },
    }
    deps.pluginState = fixturePluginState as never
    deps.pluginInventory = { async report() {}, async list() { return [] } }
    deps.pluginAccess = {
      async get(owner: unknown) { return { ...(owner as object), enabled: true, revision: '0' } },
      async set(owner: unknown, enabled: unknown) { return { ...(owner as object), enabled, revision: '1' } },
    } as never
    // This single-Runtime fixture accepts a receipt only for the profile actually written by the CLI.
    const selectionReport = z.strictObject({
      selection: z.discriminatedUnion('step', [
        z.strictObject({ step: z.literal('begin'), id: z.uuid(), state: z.record(z.string(), z.unknown()) }),
        z.strictObject({ step: z.literal('finish'), id: z.uuid(), state: z.record(z.string(), z.unknown()),
          outcome: z.enum(['applied', 'restart-required', 'overridden', 'failed', 'cancelled']) }),
      ]),
    })
    let editing: string | undefined
    const completed = new Map<string, boolean>()
    const fixtureStateRead = () => fixturePluginState.readForSubject({})
    const fixtureStatePublish = async (state: unknown, baseRevision: unknown) =>
      await fixturePluginState.publishForSubject({}, state, baseRevision)
    const replyFixture = (res: ServerResponse, status: number, payload?: unknown): true => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(payload === undefined ? '' : JSON.stringify(payload))
      return true
    }
    const fixtureRuntime = (req: IncomingMessage, res: ServerResponse, pathname: string, body: string): boolean => {
      const stateRead = req.method === 'GET' && pathname === '/internal/runtime/plugin-state'
      if (req.method !== 'POST' && !stateRead) return false
      const reply = (status: number, payload?: unknown) => replyFixture(res, status, payload)
      if (pathname === '/internal/runtime/resources/register') return reply(200, { nextSequence: 1, policy: fixturePolicy })
      if (pathname === '/internal/runtime/resources/request') return reply(200, { state: 'active' })
      if (pathname === '/internal/runtime/resources/statuses') {
        try {
          const parsed = JSON.parse(body) as { operations?: unknown[] }
          return reply(200, (parsed.operations ?? []).map(() => ({ state: 'active' })))
        } catch { return reply(200, []) }
      }
      if (pathname === '/internal/runtime/resources/finish') return reply(200, {})
      if (pathname === '/internal/runtime/plugin-management/authorize') return reply(204)
      if (pathname === '/internal/runtime/plugin-inventory' && req.method === 'POST') return reply(200, {})
      return false
    }
    const server = createGatewayServer(deps, {
      admin: createAdminApiHandler(deps), adminRoot: resolve(globalThis.process.env.DSH_ADMIN_ASSET_ROOT ?? 'gateway/public/admin'),
      runtimeAuthorize: async (req) => {
        const header = req.headers.authorization ?? ''
        return header === 'Bearer fixture-runtime-token'
          ? { organizationId: 'fixture', target: { kind: 'user', id: admin.id, runtimeId }, generation: 1 }
          : false
      },
      runtime: async (req, res, pathname, body) => {
        if (pathname === '/internal/runtime/plugin-state') {
          const reply = (status: number, payload?: unknown) => replyFixture(res, status, payload)
          if (req.method === 'GET') return reply(200, await fixtureStateRead())
          if (req.method === 'POST') {
            try {
              const payload = JSON.parse(body) as { state?: unknown; baseRevision?: unknown; selection?: unknown }
              if ('selection' in payload) {
                const { selection } = selectionReport.parse(payload)
                const observed = await fixturePluginState.observed(home)
                if (!observed || !isDeepStrictEqual(parseDesiredState(selection.state), observed)) {
                  return reply(409, { error: 'selection does not match the profile' })
                }
                if (selection.step === 'begin') {
                  if (editing || completed.has(selection.id)) return reply(409, { error: 'unexpected plugin edit' })
                  editing = selection.id
                } else {
                  if (editing !== selection.id) return reply(409, { error: 'unmatched plugin edit' })
                  completed.set(selection.id, observed.bundles.includes('@fixture/admin-install'))
                  editing = undefined
                }
                return reply(200, { recorded: true })
              }
              const outcome = await fixtureStatePublish(payload.state, payload.baseRevision)
              if (outcome.status === 'conflict') return reply(409, outcome.current)
              return reply(200, { revision: outcome.revision })
            } catch { return reply(400, { error: 'invalid plugin state report' }) }
          }
        }
        return fixtureRuntime(req, res, pathname, body)
      },
    })
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
    cleanup.push(() => new Promise<void>((resolve, reject) => {
      server.closeAllConnections()
      server.close((error) => { if (error) reject(error); else resolve() })
    }))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; cfg.publicOrigins.push(base)

    // Managed runtimes authenticate admin traffic by a verified principal against the credential
    // injected at launch; the fixture reproduces that launch contract with a patch overlay and a
    // credential file naming this test's signer public key and runtime identity.
    const overlay = join(root, 'gateway-runtime.patch.yml')
    await writeFile(overlay, "- insert:\n    - id: gateway-runtime\n      name: '@deepseek-ai/dsh-gateway-runtime'\n    - id: gateway-resource-budget\n      name: '@deepseek-ai/dsh-gateway-runtime/resource-budget'\n    - id: gateway-execution\n      name: '@deepseek-ai/dsh-gateway-execution'\n    - id: archive-gateway\n      name: '@deepseek-ai/dsh-archive-gateway'\n")
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'directory-grants.json'), JSON.stringify([{ path: workspace, mode: 'rw' }]))
    const credential = join(root, 'gateway-credential.json')
    await writeFile(credential, JSON.stringify({
      version: 1, gatewayUrl: base, organization: 'fixture', token: 'fixture-runtime-token', pluginInstallSources: 'registry,path',
      principalPublicKey: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      runtime: { kind: 'user', id: admin.id, runtimeId, generation: 1 },
    }))
    const process = spawn(globalThis.process.execPath, [resolve('apps/cli/lib/bin.js'), '--profile', 'web', '--patch', overlay, '--port', '0', '--no-open'], {
      cwd: root, env: { ...globalThis.process.env, DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'keyless-no-model-calls', DSH_GATEWAY_CREDENTIAL_FILE: credential }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const exited = new Promise<void>((resolve, reject) => { process.once('close', () => { resolve() }); process.once('error', reject) })
    cleanup.push(async () => { if (process.exitCode === null) process.kill('SIGTERM'); await exited })
    for (const stream of [process.stdout, process.stderr]) stream.on('data', (chunk) => { output = (output + String(chunk)).slice(-32000) })
    await expect.poll(() => {
      if (process.exitCode !== null) throw new Error(output)
      return /dsh web: (http:\/\/\S+)/u.exec(output)?.[1]
    }, { timeout: 60000 }).toBeTruthy()
    const runtime = /dsh web: (http:\/\/\S+)/u.exec(output)?.[1]
    if (runtime === undefined) throw new Error('CLI did not report its Web address')
    runtimePort = Number(new URL(runtime).port)
    const assertion = new GatewayPrincipalSigner(pair.privateKey, 'fixture', 30000).issuePluginManagement({
      user: admin, runtime: { kind: 'user', id: admin.id, runtimeId, generation: 1 }, scope: { kind: 'personal' },
    }, 120000)
    const rpcId = randomUUID(), endpoint = 'pluginManager/catalog'
    const catalog = await fetch(`http://127.0.0.1:${runtimePort}/api/${endpoint}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [PRINCIPAL_HEADER]: assertion },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: {} } }),
    })
    expect(catalog.status).toBe(200)
    expect(await catalog.json()).toMatchObject({
      rpcId, result: { ok: true, value: { managementAvailable: true, manage: true } },
    })
    const browser = await responsiveBrowser.launch(); cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 },
      ...(matrix ? { hasTouch: true, isMobile: responsiveMobileEmulation, reducedMotion: 'reduce' as const } : {}) })
    const activate = async (control: Locator) => { if (matrix) await control.tap(); else await control.click() }
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message))
    const login = await page.request.post(`${base}/login`, { form: { username: 'admin', password: 'fixture-password' }, headers: { origin: base }, maxRedirects: 0 }); expect(login.status()).toBe(302)
    try {
      await page.goto(`${base}/admin/plugins`)
      await page.getByLabel('插件管理对象').selectOption(`user:${admin.id}`)
      await page.getByRole('button', { name: '查看 子智能体', exact: true }).waitFor()
      await auditAdminState(page, 'plugins-runtime-catalog', page.locator('main'))
      await activate(page.getByRole('button', { name: '查看 子智能体', exact: true }))
      const config = page.getByRole('region', { name: 'subagent 配置', exact: true })
      await auditAdminState(page, 'plugins-configuration-loaded', config)
      await config.getByLabel('maxDepth', { exact: true }).fill('2')
      await auditAdminState(page, 'plugins-configuration-draft', config)
      await activate(config.getByRole('button', { name: '保存配置', exact: true }))
      await config.getByText('配置已保存并即时生效。', { exact: true }).waitFor()
      const settings = async () => parseYaml(await readFile(join(home, 'settings.yaml'), 'utf8')) as { subagent: { maxDepth: number } }
      expect((await settings()).subagent.maxDepth).toBe(2)
      if (!matrix) await compareOrRefreshGolden(join(DIRECTORY, 'configuration.expected.md'), await config.ariaSnapshot(), webSnapshotMode())
      await auditAdminState(page, 'plugins-configuration-saved', config)
      await config.getByLabel('maxDepth', { exact: true }).fill('4')
      const describe = await page.request.post(`${base}/admin/api/plugins/invoke`, { headers: { origin: base }, data: {
        nodeId, target: { kind: 'user', id: admin.id, runtimeId }, generation: 1, rpcId: randomUUID(), endpoint: 'settings.describe', args: {},
      } })
      expect(describe.status()).toBe(200)
      const described = await describe.json() as { result: { ok: boolean; value: { namespaces: Array<{ ns: string; revision: number }> } } }
      expect(described.result.ok).toBe(true)
      const revision = described.result.value.namespaces.find(item => item.ns === 'subagent')!.revision
      const concurrent = await page.request.post(`${base}/admin/api/plugins/invoke`, { headers: { origin: base }, data: {
        nodeId, target: { kind: 'user', id: admin.id, runtimeId }, generation: 1, rpcId: randomUUID(), endpoint: 'settings.mutate',
        args: { ns: 'subagent', expectedRevision: revision, ops: [{ op: 'set', path: ['maxDepth'], value: 3 }] },
      } })
      expect((await concurrent.json() as { result: { ok: boolean } }).result.ok).toBe(true)
      await activate(config.getByRole('button', { name: '保存配置', exact: true }))
      await config.getByText('配置已在其他位置更新。请放弃草稿、核对新值后重新编辑。', { exact: true }).waitFor()
      expect((await settings()).subagent.maxDepth).toBe(3)
      await auditAdminState(page, 'plugins-configuration-conflict', config)
      await activate(config.getByRole('button', { name: '放弃草稿', exact: true }))
      expect(await config.getByLabel('maxDepth', { exact: true }).inputValue()).toBe('3')
      await auditAdminState(page, 'plugins-configuration-discarded', config)
      await activate(page.getByRole('button', { name: '返回插件列表', exact: true }))
      await activate(page.getByRole('button', { name: '添加插件', exact: true }))
      const dialog = page.getByRole('dialog')
      await auditAdminState(page, 'plugins-install-blank', dialog)
      await activate(dialog.getByRole('button', { name: '插件安装引导和示例', exact: true }))
      await auditAdminState(page, 'plugins-install-guide', dialog)
      await activate(dialog.getByRole('button', { name: '收起引导', exact: true }))
      await activate(dialog.getByRole('button', { name: /^安装源/ }))
      const registry = page.getByRole('group', { name: '从哪个 npm 源下载插件', exact: true })
      await registry.waitFor()
      await auditAdminState(page, 'plugins-install-registry', registry)
      await registry.getByRole('textbox', { name: '自定义地址', exact: true }).fill('https://registry.example.invalid/')
      await auditAdminState(page, 'plugins-install-registry-custom', registry)
      // pnpm's own registry joins the offered list only when it differs from the first offered one;
      // a mirror-configured host collapses the official option, so check whichever registry leads.
      await registry.getByRole('radio').first().check()
      await activate(dialog.getByRole('button', { name: /^安装源/ }))
      await dialog.getByRole('textbox', { name: '包名或地址', exact: true }).fill(bundle)
      await auditAdminState(page, 'plugins-install-path', dialog)
      await activate(dialog.getByRole('button', { name: '安装', exact: true }))
      await page.getByRole('button', { name: '立即启用', exact: true }).waitFor({ timeout: 60000 })
      const manifest = JSON.parse(await readFile(join(home, 'profiles/web/package.json'), 'utf8')) as {
        dependencies: Record<string, string>
        dsh: { profile: { bundles: string[] } }
      }
      expect(manifest.dependencies['@fixture/admin-install']).toBeTruthy()
      expect(manifest.dsh.profile.bundles).not.toContain('@fixture/admin-install')
      await auditAdminState(page, 'plugins-installed-disabled', dialog)
      await activate(dialog.getByRole('button', { name: '查看安装详情', exact: true }))
      await auditAdminState(page, 'plugins-install-output', dialog)
      const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: '查看 @fixture/admin-install', exact: true }) })
      if (!matrix) await compareOrRefreshGolden(join(DIRECTORY, 'install.expected.md'), await row.ariaSnapshot(), webSnapshotMode())
      await activate(page.getByRole('button', { name: '立即启用', exact: true }))
      await expect.poll(async () => (JSON.parse(await readFile(join(home, 'profiles/web/package.json'), 'utf8')) as typeof manifest).dsh.profile.bundles).toContain('@fixture/admin-install')
      await auditAdminState(page, 'plugins-enabled', row)
      await activate(page.getByRole('button', { name: '查看 @fixture/admin-install', exact: true }))
      await auditAdminState(page, 'plugins-installed-details', page.locator('main'))
      await activate(page.getByRole('button', { name: '卸载 @fixture/admin-install', exact: true }))
      await auditAdminState(page, 'plugins-uninstall-confirm', dialog)
      await activate(dialog.getByRole('button', { name: '取消', exact: true }))
      expect((JSON.parse(await readFile(join(home, 'profiles/web/package.json'), 'utf8')) as typeof manifest)
        .dependencies['@fixture/admin-install']).toBeTruthy()
      let removalArrived = false
      let releaseRemoval!: () => void
      const removalHeld = new Promise<void>((resolve) => { releaseRemoval = resolve })
      const refuseRemoval = async (route: Route) => {
        const input = route.request().postDataJSON() as { endpoint: string; rpcId: string }
        if (input.endpoint !== 'pluginManager/removeBundle') { await route.fallback(); return }
        removalArrived = true
        await removalHeld
        await route.fulfill({ json: { rpcId: input.rpcId, result: { ok: false,
          error: { code: 'qa-refusal', message: 'QA package is retained' } } } })
      }
      await page.route('**/admin/api/plugins/invoke', refuseRemoval)
      try {
        await activate(page.getByRole('button', { name: '卸载 @fixture/admin-install', exact: true }))
        await activate(dialog.getByRole('button', { name: '卸载', exact: true }))
        await expect.poll(() => removalArrived, { timeout: 10_000 }).toBe(true)
        await auditAdminState(page, 'plugins-uninstall-pending', page.locator('main'))
        releaseRemoval()
        await page.getByText(/QA package is retained/).waitFor()
        await auditAdminState(page, 'plugins-uninstall-refused', page.locator('main'))
      } finally {
        releaseRemoval()
        await page.unroute('**/admin/api/plugins/invoke', refuseRemoval)
      }
      await activate(page.getByRole('button', { name: '卸载 @fixture/admin-install', exact: true }))
      await activate(dialog.getByRole('button', { name: '卸载', exact: true }))
      // pnpm drops the whole dependencies object once its last entry is gone.
      await expect.poll(async () => (JSON.parse(await readFile(join(home, 'profiles/web/package.json'), 'utf8')) as { dependencies?: Record<string, string> })
        .dependencies?.['@fixture/admin-install'], { timeout: 60000 }).toBeUndefined()
      // pnpm can update the manifest while the Host is still completing the removal.
      await expect.poll(() => [...completed.values()]).toEqual([false, true, false])
      expect(editing).toBeUndefined()
      await page.getByRole('button', { name: '查看 @fixture/admin-install', exact: true }).waitFor({ state: 'hidden' })
      await auditAdminState(page, 'plugins-uninstalled', page.locator('main'))
      expect(errors).toEqual([])
      await expect.poll(() => leases, { timeout: 15_000 }).toBe(0)
    } catch (error) {
      await page.screenshot({ path: '.artifacts/plugin-admin-failure.png' })
      await writeFile('.artifacts/plugin-admin-failure.md', await page.locator('main').ariaSnapshot() + '\n')
      await writeFile('.artifacts/plugin-admin-runtime.log', output)
      throw error
    }
  } finally {
    const failures: unknown[] = []
    for (const dispose of cleanup.reverse()) { try { await dispose() } catch (error) { failures.push(error) } }
    if (failures.length) throw new AggregateError(failures, 'plugin admin cleanup failed')
  }
}, matrix ? 1_800_000 : 150000)

it('owns regional plugin installation and configuration goldens', async () => { expect((await readdir(DIRECTORY)).sort()).toEqual(['configuration.expected.md', 'install.expected.md']) })
