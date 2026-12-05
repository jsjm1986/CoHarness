/** Standalone project Runtime fixture for the real systemd supervisor. */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const credential = readFileSync(process.env.DSH_GATEWAY_CREDENTIAL_FILE, 'utf8')
const recovery = readFileSync(process.env.HGW_RECOVERY_POLICY_FILE, 'utf8')
const home = process.env.DSH_HOME
const receipt = process.env.DSH_GATEWAY_SHUTDOWN_RECEIPT
const state = join(home, 'ready.json')
const restart = join(home, 'crash-once')
const stop = join(home, 'finish-with-checkpoint-code')
const background = spawn('/bin/sleep', ['45'], { stdio: 'ignore' })
await once(background, 'spawn')

process.on('SIGTERM', () => {
  setTimeout(() => {
    const token = JSON.parse(credential).token
    const proof = createHmac('sha256', token).update(['dsh-gateway-shutdown-v1', basename(receipt), 'confirmed'].join('\0')).digest('base64url')
    writeFileSync(receipt, `confirmed\t${proof}\n`, { mode: 0o600 })
    process.exit(80)
  }, 120)
})

writeFileSync(`${state}.tmp`, JSON.stringify({
  uid: process.getuid(), cwd: process.cwd(), pid: process.pid, background: background.pid, boot: randomUUID(),
  namespace: readlinkSync('/proc/self/ns/pid'), processes: readdirSync('/proc').filter(name => /^\d+$/u.test(name)),
  ipcNamespace: readlinkSync('/proc/self/ns/ipc'), sharedMemoryDevice: statSync('/dev/shm').dev,
  status: readFileSync('/proc/self/status', 'utf8'),
  credentialHash: createHash('sha256').update(credential).digest('hex'),
  recoveryHash: createHash('sha256').update(recovery).digest('hex'),
  roots: readdirSync(process.argv[2]),
}))
renameSync(`${state}.tmp`, state)
setInterval(() => {
  if (existsSync(restart)) { unlinkSync(restart); process.exit(7) }
  if (existsSync(stop)) { unlinkSync(stop); process.exit(80) }
}, 10)
