/** Render or exclusively create independent rescue service files; never installs or starts a service. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { validateStewardRescueDeployment, writeStewardRescueDeployment } from '../src/steward-rescue-files.ts'
import { renderStewardRescueFleet } from '../src/steward-rescue-fleet.ts'
import { renderStewardOutage, renderStewardRescuePortal } from '../src/steward-rescue-portal.ts'

const [file, action, target, directory] = process.argv.slice(2)
const valid = action === '--portal' ? Boolean(target && directory) : directory === undefined
  && (action === '--fleet' || (target === undefined && (action === undefined || action === '--write')))
if (!file || !valid || process.argv.length > 6) {
  throw new Error('Usage: tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts <config.json> [--write | --fleet [directory.html] | --portal HTTPS_ROOT NEW_DIRECTORY]')
}
const input: unknown = JSON.parse(await readFile(resolve(file), 'utf8'))
if (action === '--portal' && target && directory) {
  const fleet = renderStewardRescueFleet(input)
  const landing = renderStewardRescuePortal(fleet)
  const unavailable = renderStewardOutage(target, fleet)
  await mkdir(directory, { mode: 0o700 })
  await writeFile(join(directory, 'index.html'), landing, { flag: 'wx', mode: 0o600 })
  await writeFile(join(directory, 'unavailable.html'), unavailable, { flag: 'wx', mode: 0o600 })
} else if (action === '--fleet') {
  const plan = renderStewardRescueFleet(input)
  if (target !== undefined) await writeFile(resolve(target), plan.directoryHtml, { flag: 'wx', mode: 0o600 })
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
} else {
  const plan = await (action === '--write' ? writeStewardRescueDeployment(input) : validateStewardRescueDeployment(input))
  process.stdout.write(`${JSON.stringify({ serviceName: plan.serviceName, command: plan.command,
    serviceDirectory: resolve(plan.config.stateRoot, 'service'), files: plan.files.map(item => item.name), written: action === '--write' }, null, 2)}\n`)
}
