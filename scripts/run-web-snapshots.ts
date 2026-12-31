/** Run serial browser owners before one bounded pool, with validated full, group, or exact selection. */
import { execFile, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

import { pnpmInvocation } from './pnpm-invocation.ts'
import { runGate } from './run-gates.ts'
import { handoffFile, runProjectHandoff, webChildEnvironment } from './web-handoff-postgres.ts'
import { createWebSnapshotPlan } from './web-snapshot-plan.ts'

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, '..')
  const argv = process.argv.slice(2)
  const plan = createWebSnapshotPlan(root, argv)
  if (argv.includes('--print-plan')) {
    process.stdout.write(JSON.stringify(plan, null, 2) + '\n')
    return
  }
  const invocation = pnpmInvocation(['exec', 'vitest', 'run', '--config', 'vitest.web.config.ts'])
  if (plan.mode !== 'full') {
    console.error(`web snapshots: focused ${plan.mode} scenarios=${plan.scenarios.length} serial=${plan.serial.length} pooled=${plan.pool.length}`)
  } else if (plan.shard !== undefined) {
    console.error(`web snapshots: shard ${plan.shard.index}/${plan.shard.total} scenarios=${plan.scenarios.length} serial=${plan.serial.length} pooled=${plan.pool.length}`)
  }
  // Independent owners continue after a failure so one CI run reports every selected result.
  const environment = webChildEnvironment(process.env)
  const failedSerial: string[] = []
  for (const file of plan.serial) {
    let status: number
    if (file === handoffFile) {
      const cancellation = new AbortController()
      const cancel = () => { cancellation.abort() }
      if (process.env.CI || process.env.GITHUB_ACTIONS) {
        process.on('SIGINT', cancel)
        process.on('SIGTERM', cancel)
      }
      try {
        status = await runProjectHandoff(root, async (env, extra) => {
          if (!env.DSH_WEB_HANDOFF_DATABASE_URL) return run(invocation.command, [...invocation.args, file], root, env)
          // macOS may deny the process sampler synchronously. Check before runGate spawns the browser tree.
          if (process.platform === 'darwin') await promisify(execFile)('ps', ['-p', String(process.pid), '-o', 'pid=,ppid='])
          cancellation.signal.throwIfAborted()
          // runGate merges the parent environment. Clear the unrelated database setting explicitly.
          const result = await runGate({
            id: 'web-project-handoff', label: 'project handoff', displayCommand: file,
            command: invocation.command, args: [...invocation.args, file, ...extra], streamOutput: true,
            env: {
              HGW_TEST_DATABASE_URL: undefined,
              DSH_WEB_HANDOFF_DATABASE_URL: env.DSH_WEB_HANDOFF_DATABASE_URL,
            },
          }, cancellation.signal)
          if (result.error) console.error(result.error)
          if (result.signalCode !== null) console.error(`web snapshots terminated by ${result.signalCode}`)
          return result.status === 'passed' && !result.aborted ? 0 : 1
        }, cancellation.signal)
      } catch (error) {
        console.error('web snapshots: PostgreSQL handoff failed', error)
        status = 1
      } finally {
        process.off('SIGINT', cancel)
        process.off('SIGTERM', cancel)
      }
      if (cancellation.signal.aborted) {
        process.exitCode = 1
        return
      }
    } else {
      status = await run(invocation.command, [...invocation.args, file], root, environment)
    }
    if (status !== 0) failedSerial.push(file)
  }
  const poolArgs = plan.mode === 'full' && plan.shard === undefined ? plan.serial.map(file => `--exclude=${file}`) : plan.pool
  let poolStatus = 0
  if (plan.pool.length > 0) {
    poolStatus = await run(invocation.command, [
      ...invocation.args, ...poolArgs, '--fileParallelism', `--maxWorkers=${String(plan.workers)}`,
    ], root, environment)
  }
  if (failedSerial.length > 0) {
    console.error(`web snapshots failed in serial owners: ${failedSerial.join(', ')}`)
    process.exitCode = 1
  } else process.exitCode = poolStatus
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (exitCode, signalCode) => {
      if (signalCode !== null) {
        console.error(`web snapshots terminated by ${signalCode}`)
        resolveRun(1)
        return
      }
      resolveRun(exitCode ?? 1)
    })
  })
}

if (import.meta.main) await main()
