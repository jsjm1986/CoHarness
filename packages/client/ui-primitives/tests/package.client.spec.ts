import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['code-language', 'workspace-path'])('installs the %s utility imported by the static browser entry', (name) => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }
  expect(manifest.dependencies[`@deepseek-ai/dsh-util-${name}`]).toBeDefined()
})
