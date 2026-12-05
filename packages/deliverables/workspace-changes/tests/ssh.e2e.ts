/** Opt-in product proof for a local Host connected to a POSIX execution target. */
import { readFile } from 'node:fs/promises'
import type { Config as SshConfig } from '@deepseek-ai/dsh-ssh'
import { it } from 'vitest'
import { verifySshWorkspace } from './ssh-workspace.ts'

const configPath = process.env.DSH_SSH_TEST_CONFIG
it.skipIf(configPath === undefined)('records historical Review over SSH and preserves the remote split index', async () => {
  const config = JSON.parse(await readFile(configPath!, 'utf8')) as SshConfig
  await verifySshWorkspace(config)
})
