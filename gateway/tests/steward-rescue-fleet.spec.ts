import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'
import { renderStewardRescueFleet } from '../src/steward-rescue-fleet.ts'

const base = { nodeKey: 'linux', platform: 'linux', installationRoot: '/rescue/releases/pinned-version',
  managedRoots: ['/normal'], stateRoot: '/rescue/state', nodeBinary: '/usr/bin/node', operatorHome: '/home/operator',
  serviceUser: 'operator', toolPath: '/usr/bin:/bin', publicUrl: 'https://192.0.2.10:19099/', port: 19099 }
const fleet = { release: 'reviewed-version', nodes: [
  { name: 'Ubuntu', deployment: { ...base, fallbackUrl: 'https://linux.rescue.example.test/' } },
  { name: 'Mac mini', deployment: { ...base, nodeKey: 'mac', platform: 'darwin', publicUrl: 'https://192.0.2.11:19099/' } },
  { name: 'Windows', deployment: { ...base, nodeKey: 'windows', platform: 'win32', publicUrl: 'https://192.0.2.12:19099/',
    installationRoot: 'C:\\rescue\\releases\\pinned-version', stateRoot: 'C:\\rescue\\state', managedRoots: ['C:\\normal'],
    nodeBinary: 'C:\\node\\node.exe', operatorHome: 'C:\\Users\\operator', windowsSystemRoot: 'C:\\Windows', toolPath: 'C:\\node' } },
] }

it('renders three independent platform plans with one declared version and no live operations', () => {
  const plan = renderStewardRescueFleet(fleet)
  expect(plan.nodes.map(node => node.serviceName)).toEqual(['coharness-rescue-linux', 'coharness-rescue-mac', 'coharness-rescue-windows'])
  expect(plan.directoryHtml).toContain('IP 直连')
  expect(plan.directoryHtml).toContain('备用入口 / Backup')
  expect(plan.directoryHtml).not.toContain('<script')
  expect(plan.directoryHtml.match(/rel="noopener noreferrer"/gu)).toHaveLength(4)
  expect(plan.directoryHtml).toContain("default-src 'none'")
  expect(plan.directoryHtml).toContain('不代表节点当前在线')
})

it('derives both directory copies and main-system discovery from one complete node manifest', () => {
  const nodes = fleet.nodes.map((node, index) => ({ ...node, nodeId: `A0000000-0000-4000-8000-00000000000${index + 1}` }))
  const plan = renderStewardRescueFleet({ ...fleet, nodes })
  expect(Object.keys(plan.gatewayDiscovery)).toEqual(nodes.map(node => node.nodeId.toLowerCase()))
  expect(Object.values(plan.gatewayDiscovery)).toEqual(nodes.map(node => ({ publicUrl: node.deployment.publicUrl,
    ...('fallbackUrl' in node.deployment ? { fallbackUrl: node.deployment.fallbackUrl } : {}) })))
  for (const node of plan.nodes) expect(node.files.find(file => file.name === 'maintenance.html')?.content).toBe(plan.directoryHtml)
  expect(() => renderStewardRescueFleet({ ...fleet, nodes: [nodes[0], fleet.nodes[1]] })).toThrow('every compute-node UUID')
  expect(() => renderStewardRescueFleet({ ...fleet, nodes: [nodes[0], { ...nodes[1], nodeId: nodes[0]!.nodeId.toLowerCase() }] })).toThrow('unique')
  expect(() => renderStewardRescueFleet({ release: 'oversized', nodes: [{ name: 'large', deployment: { ...base,
    toolPath: 'x'.repeat(1024 * 1024) } }] })).toThrow('publication limit')
})

it('escapes operator labels and release text without authorizing executable markup', () => {
  const plan = renderStewardRescueFleet({ release: '<script>untrusted</script>',
    nodes: [{ name: '<img src=x onerror=alert(1)>', deployment: base }] })
  expect(plan.directoryHtml).toContain('&lt;script&gt;untrusted&lt;/script&gt;')
  expect(plan.directoryHtml).toContain('&lt;img src=x onerror=alert(1)&gt;')
  expect(plan.directoryHtml).not.toMatch(/<script|<img/u)
})

it.each([
  { ...fleet, nodes: [fleet.nodes[0], fleet.nodes[0]] },
  { ...fleet, nodes: [fleet.nodes[0], { name: 'Duplicate origin', deployment: { ...base, nodeKey: 'other' } }] },
  { ...fleet, nodes: [] },
  { ...fleet, nodes: Array.from({ length: 33 }, () => fleet.nodes[0]) },
])('rejects conflicting or unbounded fleet publication', input => {
  expect(() => renderStewardRescueFleet(input)).toThrow()
})

it('runs the public fleet CLI, records its plan, and creates only a fresh owner-selected offline directory', async test => {
  const root = await mkdtemp(join(tmpdir(), 'rescue-fleet-cli-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'fleet.json'), directory = join(root, 'maintenance.html')
  await writeFile(file, JSON.stringify(fleet))
  const args = ['--import', import.meta.resolve('tsx/esm'), join(import.meta.dirname, '../scripts/steward-rescue.ts'), file, '--fleet', directory]
  const options = { signal: test.signal, env: { ...process.env, TSX_TSCONFIG_PATH: join(import.meta.dirname, '../tsconfig.run.json') } }
  const { stdout } = await promisify(execFile)(process.execPath, args, options)
  const result = z.object({ release: z.string(), nodes: z.array(z.object({ name: z.string(), serviceName: z.string(),
    config: z.object({ platform: z.string(), publicUrl: z.string(), fallbackUrl: z.string().optional() }) })), directoryHtml: z.string() }).parse(JSON.parse(stdout))
  expect(await readFile(directory, 'utf8')).toBe(result.directoryHtml)
  if (process.platform !== 'win32') expect((await stat(directory)).mode & 0o777).toBe(0o600)
  await expect(JSON.stringify({ release: result.release, nodes: result.nodes }, null, 2) + '\n')
    .toMatchFileSnapshot('./expected/steward-rescue-fleet.json')
  await expect(promisify(execFile)(process.execPath, args, options)).rejects.toThrow()
  expect(await readFile(directory, 'utf8')).toBe(result.directoryHtml)
})

it('publishes only named primary addresses in the bilingual HTTPS portal and protects existing files', async test => {
  const root = await mkdtemp(join(tmpdir(), 'rescue-portal-cli-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'fleet.json'), directory = join(root, 'pages'), output = join(directory, 'index.html')
  const publicName = 'Computer <script>private()</script>'
  await writeFile(file, JSON.stringify({ ...fleet, nodes: [{ ...fleet.nodes[0], name: publicName }, ...fleet.nodes.slice(1)] }))
  const run = (url: string) => promisify(execFile)(process.execPath, [
    '--import', import.meta.resolve('tsx/esm'), join(import.meta.dirname, '../scripts/steward-rescue.ts'), file, '--portal', url, directory,
  ], { signal: test.signal, env: { ...process.env, TSX_TSCONFIG_PATH: join(import.meta.dirname, '../tsconfig.run.json') } })
  const portal = 'https://recovery.example.test/'
  await expect(run(portal + '?token=private')).rejects.toThrow()
  await expect(run(base.publicUrl)).rejects.toThrow('its own HTTPS origin')
  await expect(run('https://linux.rescue.example.test/')).rejects.toThrow('its own HTTPS origin')
  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await run(portal)).stdout).toBe('')
  const page = await readFile(output, 'utf8')
  for (const { deployment } of fleet.nodes) expect(page).toContain(`href="${deployment.publicUrl}"`)
  for (const value of [base.installationRoot, base.operatorHome, base.stateRoot, 'linux.rescue.example.test', fleet.release,
    publicName, '<form', 'token=', 'localStorage']) expect(page).not.toContain(value)
  expect(page).toContain('Computer &lt;script&gt;')
  expect(page).toContain('救援中心')
  expect(page).toContain('Recovery center')
  expect(page).toContain("credentials:'omit'")
  for (const tag of ['script', 'style']) {
    const body = page.split(`<${tag}>`)[1]!.split(`</${tag}>`)[0]!
    expect(page).toContain('sha256-' + createHash('sha256').update(body).digest('base64'))
  }
  const outage = await readFile(join(directory, 'unavailable.html'), 'utf8')
  expect(outage).toContain('主站暂时无法访问')
  expect(outage).toContain('Main site unavailable')
  expect(outage).toContain(`href="${portal}" target="_blank" rel="noopener noreferrer"`)
  expect(outage).not.toMatch(/fetch\(|location\.|http-equiv="refresh"|<form|192\.0\.2\./iu)
  await expect(run(portal)).rejects.toThrow()
  expect(await readFile(output, 'utf8')).toBe(page)
})
