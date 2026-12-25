/**
 * Refuse a push whose HEAD contains deployment values that must stay private.
 *
 * The values live outside the repository, one per line, in the file named by
 * `DSH_PRIVATE_VALUES_FILE` or in the default operator directory. A checkout
 * without that file has nothing to protect and passes.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const file = process.env.DSH_PRIVATE_VALUES_FILE ?? join(homedir(), '.config/harness-gateway/private/blocked-values.txt')
const values = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/u).map(line => line.trim()).filter(Boolean) : []
if (values.length > 0) {
  const args = ['grep', '-lIF', ...values.flatMap(value => ['-e', value]), 'HEAD']
  const result = spawnSync('git', args, { encoding: 'utf8' })
  // git grep exits 1 when nothing matches.
  if (result.status === 0) {
    console.error(`check-private-values: private deployment values found; replace them before pushing:\n${result.stdout.replaceAll('HEAD:', '  ')}`)
    process.exitCode = 1
  } else if (result.status !== 1) {
    throw new Error(`check-private-values: git grep failed: ${result.stderr}`)
  }
}
