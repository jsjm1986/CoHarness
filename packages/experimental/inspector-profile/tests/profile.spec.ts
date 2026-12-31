/** The optional Developer Tools bundle gates debugging separately from session inspection. */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

describe('Inspector profile bundle', () => {
  it('publishes one layer containing both inspectors', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      publishConfig: { access: string }
      dsh: { bundle: { patch: string } }
      dependencies: Record<string, string>
    }
    expect(manifest.publishConfig.access).toBe('public')
    expect(manifest.dsh.bundle.patch).toBe('./cordis.patch.yml')
    expect(manifest.dependencies).toEqual({
      '@deepseek-ai/dsh-experimental-inspector': 'workspace:*',
      '@deepseek-ai/dsh-experimental-session-inspector': 'workspace:*',
    })
    const disabledExpression: unknown = expect.any(String)
    expect(parseEntryYaml(readFileSync(new URL(`../${manifest.dsh.bundle.patch}`, import.meta.url), 'utf8'))).toEqual([{ id: 'modules', config: { applicationBatchGroups: [[
      '@deepseek-ai/dsh-experimental-inspector', '@deepseek-ai/dsh-experimental-session-inspector',
    ]] } }, { insert: [
      {
        id: 'experimental-inspector', name: '@deepseek-ai/dsh-experimental-inspector',
        disabled: { __jsExpr: disabledExpression }, config: { captureFetch: true },
      },
      { id: 'session-inspector', name: '@deepseek-ai/dsh-experimental-session-inspector' },
    ] }])
  })
})
