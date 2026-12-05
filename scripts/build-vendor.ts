/**
 * Build the vendored Cordis framework closure's JavaScript artifacts through the
 * shared tsdown workspace, for lanes whose composed test fixtures load vendored
 * plugins through plain Node resolution. Invoke as `tsx scripts/build-vendor.ts`.
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execaSync } from 'execa'

const root = fileURLToPath(new URL('..', import.meta.url))
const closure = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/cosmokit',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-group',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/cordis-plugin-hmr',
  '@deepseek-ai/cordis-plugin-logger-console',
]
execaSync('npx', ['tsc', '-b', ...closure.map(name => `vendor/${name.replace('@deepseek-ai/', '').replace('cordis-plugin-', '')}/tsconfig.json`)], { cwd: join(root), stdio: 'inherit' })
for (const name of closure) {
  execaSync('npx', ['tsdown', '--config', 'tsdown.vendor.config.ts', '--filter', name], { cwd: join(root), stdio: 'inherit' })
}
