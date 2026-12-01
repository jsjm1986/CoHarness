/** Isolated ownership and host-exit cleanup of default spill storage. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [entry, keepFile, cleanup] = process.argv.slice(2)
const baseline = process.listenerCount('exit')
const output = await import(entry)
const importedHooks = process.listenerCount('exit') - baseline
output.prepareManagedProcessBinding({ spillDir: process.cwd() })
const customHooks = process.listenerCount('exit') - baseline
const owner = new output.DefaultSpillDirectory()
const first = output.prepareManagedProcessBinding({}, owner), second = output.prepareManagedProcessBinding({}, owner)
if (keepFile === 'yes') writeFileSync(join(first.spillDir, 'completed.txt'), 'retained output')
const defaultHooks = process.listenerCount('exit') - baseline
if (cleanup === 'dispose') owner.dispose()
console.log(JSON.stringify({ importedHooks, customHooks, defaultHooks,
  remainingHooks: process.listenerCount('exit') - baseline, sameDirectory: first.spillDir === second.spillDir, directory: first.spillDir }))
