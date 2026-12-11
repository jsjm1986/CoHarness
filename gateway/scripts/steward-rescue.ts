/** Render or exclusively create independent rescue service files; never installs or starts a service. */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { validateStewardRescueDeployment, writeStewardRescueDeployment } from '../src/steward-rescue-files.ts'
import { renderStewardRescueFleet } from '../src/steward-rescue-fleet.ts'

const [file, action, output] = process.argv.slice(2)
if (file === undefined || action !== undefined && action !== '--write' && action !== '--fleet'
  || process.argv.length > 5 || output !== undefined && action !== '--fleet') {
  throw new Error('Usage: tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts <config.json> [--write | --fleet [directory.html]]')
}
const input: unknown = JSON.parse(await readFile(resolve(file), 'utf8'))
if (action === '--fleet') {
  const plan = renderStewardRescueFleet(input)
  if (output !== undefined) await writeFile(resolve(output), plan.directoryHtml, { flag: 'wx', mode: 0o600 })
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
} else {
  const plan = await (action === '--write' ? writeStewardRescueDeployment(input) : validateStewardRescueDeployment(input))
  process.stdout.write(`${JSON.stringify({ serviceName: plan.serviceName, command: plan.command,
    serviceDirectory: resolve(plan.config.stateRoot, 'service'), files: plan.files.map(item => item.name), written: action === '--write' }, null, 2)}\n`)
}
