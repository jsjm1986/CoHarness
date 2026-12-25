/** The optional Web bundle resolves all four rows without changing the dictation provider. */
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import registry from '@deepseek-ai/dsh-experimental-text-to-speech/package.json' with { type: 'json' }
import cloud from '@deepseek-ai/dsh-experimental-text-to-speech-deepseek/package.json' with { type: 'json' }
import host from '@deepseek-ai/dsh-experimental-read-aloud/package.json' with { type: 'json' }
import browser from '@deepseek-ai/dsh-experimental-client-ui-read-aloud/package.json' with { type: 'json' }
import bundle from '../package.json' with { type: 'json' }

it('ships the installed synthesis components in activation order and requires the separate deployment switch', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const rows = [...patch.matchAll(/^ +name: '([^']+)'$/gm)].map(match => match[1])
  expect(rows).toEqual([registry.name, cloud.name, host.name, browser.name])
  expect(rows.toSorted()).toEqual(Object.keys(bundle.dependencies).sort())
  expect(patch).toContain("enabled: !!js process.env.COHARNESS_CLOUD_READ_ALOUD === '1'")
  expect(patch).not.toContain('COHARNESS_CLOUD_DICTATION')
})
