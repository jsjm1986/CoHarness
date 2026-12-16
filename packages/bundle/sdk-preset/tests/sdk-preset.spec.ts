/** The preset overlay shares the Web registry and leaves host-owned services available to every agent. */
import { readFileSync } from 'node:fs'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { load } from 'js-yaml'
import { expect, it } from 'vitest'

interface Patch {
  id?: string
  name?: string
  disabled?: unknown
  config?: Record<string, unknown>
  insert?: Patch[]
}

function readPatch(profile: string): Patch[] {
  return load(readFileSync(new URL(`../../${profile}/cordis.patch.yml`, import.meta.url), 'utf8'), { schema: entryListSchema }) as Patch[]
}

it('declares precisely the packages inserted through the YAML overlay', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }
  const names = readPatch('sdk-preset').flatMap(patch => patch.insert ?? []).map(row => row.name!.split('/').slice(0, 2).join('/'))
  expect([...new Set(names)].sort()).toEqual(Object.keys(manifest.dependencies).sort())
})

it('mounts session presets over the SDK host without leaking the flat tool roster', () => {
  const patches = readPatch('sdk-preset')
  const rows = new Map(patches.flatMap(patch => patch.insert ?? []).map(row => [row.id, row]))
  expect(rows.get('agent-preset-registry')?.config).toEqual({ default: 'standard' })
  expect(rows.get('memory')?.name).toBe('@deepseek-ai/dsh-memory')
  const web = readPatch('web-app').flatMap(patch => patch.insert ?? [])
  for (const id of ['userdoc-local', 'userdoc-gateway']) {
    const reference = web.find(row => row.id === id)
    expect(reference?.disabled).toBeDefined()
    expect(String(rows.get(id)?.disabled)).toBe(String(reference?.disabled))
    expect(rows.get(id)?.name).toBe(reference?.name)
  }
  const disabled = patches.filter(row => row.disabled === true).map(row => row.id)
  expect(disabled).toEqual(expect.arrayContaining(['tool-fs', 'tool-bash', 'tool-pwsh', 'tool-subagent', 'tool-cordis']))
  expect(disabled).not.toContain('mcp-manager')
  expect(disabled).not.toContain('sdk-jsonrpc-server')
})
