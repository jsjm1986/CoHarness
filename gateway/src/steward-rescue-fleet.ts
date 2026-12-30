/** Offline same-release deployment plans and a script-free, locally saveable maintenance directory. */
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { renderStewardRescueDeployment } from './steward-rescue-deployment.ts'
import type { StewardRescueEntry } from './steward-rescue-url.ts'
import type { RuntimeNodeId } from './runtime-catalog.ts'

const manifest = z.object({
  release: z.string().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u),
  nodes: z.array(z.object({ name: z.string().min(1).max(80), nodeId: z.string().uuid().toLowerCase().optional(), deployment: z.unknown() }).strict()).min(1).max(32),
}).strict()
const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const css = `:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif;background:#f6f7f9;color:#20242b;--line:#c4cbd5;--link:#244d9d;--focus:#244d9d}
*{box-sizing:border-box}body{margin:0}main{max-width:72ch;margin:auto;padding:40px 20px}h1{font-size:1.5rem;font-weight:500;line-height:1.4}h2{font-size:1.125rem;font-weight:500;margin:0}p{margin:12px 0 24px}ul{list-style:none;margin:32px 0;padding:0}li{padding:24px 0;border-top:1px solid var(--line)}nav{display:flex;flex-wrap:wrap;gap:8px 20px;margin-top:12px}a{color:var(--link);display:inline-flex;align-items:center;min-height:44px;padding:8px 4px;overflow-wrap:anywhere;text-underline-offset:.2em}a:focus-visible{outline:2px solid var(--focus);outline-offset:3px}.address{overflow-wrap:anywhere;font-size:.875rem;margin:4px 0}footer{border-top:1px solid var(--line);padding-top:20px;font-size:.875rem}::selection{background:#d6e4ff;color:#152b56}
@media(hover:hover){a:hover{text-decoration-thickness:2px}}@media(prefers-color-scheme:dark){:root{background:#171a20;color:#e7ebf2;--line:#596373;--link:#a8c7ff;--focus:#a8c7ff}}`

/**
 * Render independent node plans and a directory without contacting nodes, sharing credentials or starting services.
 * @param input - one declared release and named target-node deployment documents.
 * @returns bounded deployment plans and self-contained HTML; the declared release is not a deployment attestation.
 * @throws for duplicate identities or origins, invalid deployments or oversized output.
 */
export function renderStewardRescueFleet(input: unknown) {
  const parsed = manifest.parse(input)
  const identities = new Set<string>(), origins = new Set<string>(), nodeIds = new Set<string>()
  const nodes = parsed.nodes.map(({ name, nodeId, deployment }) => {
    if (nodeId !== undefined && nodeIds.has(nodeId)) throw new Error('Rescue fleet compute-node identities must be unique')
    if (nodeId !== undefined) nodeIds.add(nodeId)
    const plan = renderStewardRescueDeployment(deployment)
    if (identities.has(plan.config.nodeKey)) throw new Error('Rescue fleet node keys must be unique')
    identities.add(plan.config.nodeKey)
    for (const url of [plan.config.publicUrl, plan.config.fallbackUrl]) {
      if (url === undefined) continue
      if (origins.has(url)) throw new Error('Rescue fleet entry origins must be unique across nodes')
      origins.add(url)
    }
    return { name, nodeId: nodeId as RuntimeNodeId | undefined, ...plan }
  })
  if (nodeIds.size !== 0 && nodeIds.size !== nodes.length) throw new Error('Provide every compute-node UUID or none for offline-only planning')
  const gatewayDiscovery: Partial<Record<RuntimeNodeId, StewardRescueEntry>> = {}
  for (const { nodeId, config } of nodes) {
    if (nodeId !== undefined) gatewayDiscovery[nodeId] = { publicUrl: config.publicUrl,
      ...(config.fallbackUrl === undefined ? {} : { fallbackUrl: config.fallbackUrl }) }
  }
  const directoryHtml = renderRescueDirectory(nodes, parsed.release)
  for (const node of nodes) node.files.push({ name: 'maintenance.html', content: directoryHtml })
  const result = { release: parsed.release, nodes, gatewayDiscovery, directoryHtml }
  if (Buffer.byteLength(directoryHtml) > 64 * 1024 || Buffer.byteLength(JSON.stringify(result, null, 2) + '\n') > 1024 * 1024) throw new Error('Rescue fleet output exceeds its publication limit')
  return result
}

/**
 * Generate an offline list with addresses only, usable even if every Gateway is down.
 * @param nodes - selected computer names and validated independent entries.
 * @param label - operator-visible directory label.
 * @returns a self-contained bilingual HTML document with no scripts or secrets.
 */
export function renderRescueDirectory(nodes: readonly { name: string; config: StewardRescueEntry }[], label: string): string {
  const rows = nodes.map(({ name, config }) => {
    const host = new URL(config.publicUrl).hostname.replace(/^\[|\]$/gu, '')
    const label = isIP(host) === 0 ? '默认入口 / Primary' : 'IP 直连 / Direct IP'
    const link = (url: string, text: string): string => `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${text} ↗</a>`
    return `<li><h2>${escape(name)}</h2><p class="address">${escape(config.publicUrl)}</p><nav aria-label="${escape(name)}">${link(config.publicUrl, label)}${config.fallbackUrl === undefined ? '' : link(config.fallbackUrl, '备用入口 / Backup')}</nav></li>`
  }).join('\n')
  const hash = createHash('sha256').update(css).digest('base64')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'"><title>独立维护入口 · CoHarness</title><style>${css}</style></head>
<body><main><h1>救援中心 / Recovery center</h1>
<p>选择原来的电脑。如果默认入口打不开，请尝试备用入口，用这台电脑的救援密钥登录。</p>
<p lang="en">Choose the same computer. If the primary address fails, try the backup and sign in with that computer’s rescue key.</p>
<ul>${rows}</ul><footer>离线目录 / Offline directory · ${escape(label)}
<p>链接在新标签页打开。此目录不保存密钥，也不代表节点当前在线。</p>
<p lang="en">Links open in a new tab. This file stores no keys and does not check availability.</p></footer></main></body></html>
`
}
