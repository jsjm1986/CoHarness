/**
 * Build the vendored Cordis framework closure's JavaScript artifacts through the
 * shared tsdown workspace, for lanes whose composed test fixtures load vendored
 * plugins through plain Node resolution. Resolve both build tools from the workspace.
 */
import { fileURLToPath } from 'node:url'
import { execaSync } from 'execa'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'))
const tsdown = fileURLToPath(import.meta.resolve('tsdown/run'))
const closure = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/cosmokit',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-group',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/cordis-plugin-hmr',
  '@deepseek-ai/cordis-plugin-logger-console',
]
const projects = closure.map(name => `vendor/${name.replace('@deepseek-ai/', '').replace('cordis-plugin-', '')}/tsconfig.json`)
execaSync(process.execPath, [tsc, '-b', ...projects], { cwd: root, stdio: 'inherit' })
for (const name of closure) {
  execaSync(process.execPath, [tsdown, '--config', 'tsdown.vendor.config.ts', '--filter', name], { cwd: root, stdio: 'inherit' })
}
