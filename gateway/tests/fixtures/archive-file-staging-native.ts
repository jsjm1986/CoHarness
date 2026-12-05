/** Native archive staging proof with a process exit between movement and the database verdict. */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArchiveFileStaging } from '../../src/archive-file-staging.ts'
import { verifyNodeArchiveFile, type PendingNodeArchiveFile } from '../../src/node-archive-file-proof.ts'
import { tightenPrivateFileAcl } from '../../src/node-private-file.ts'

const scope = 'native-fixture'
const bytes = 'retired native attachment'

async function worker(state: string, workspace: string, row: PendingNodeArchiveFile): Promise<void> {
  const proof = await verifyNodeArchiveFile(row, workspace)
  const outcome = await new ArchiveFileStaging(state).clean(scope, row, false, { root: workspace, proof }, async () => {
    process.send?.('staged')
    await once(process, 'disconnect')
    throw new Error('fixture disconnected')
  })
  if (outcome.status === 'deferred') throw new Error(outcome.error)
  throw new Error(`Unexpected worker outcome ${outcome.status}`)
}

async function prove(): Promise<void> {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'hgw-native-archive-'))
  const workspace = join(parent, 'workspace'), state = join(parent, 'state'), staged = join(state, 'archive-file-staging')
  try {
    await mkdir(state, { mode: 0o700 })
    await tightenPrivateFileAcl(state)
    await mkdir(workspace)
    const local_path = join(workspace, 'retired.bin')
    const row: PendingNodeArchiveFile = { id: randomUUID(), archive_id: randomUUID(), local_path,
      expected_bytes: String(bytes.length), expected_sha256: createHash('sha256').update(bytes).digest('hex') }
    await writeFile(local_path, bytes)
    const child = fork(fileURLToPath(import.meta.url), ['--stage', state, workspace, JSON.stringify(row)])
    const exited = once(child, 'exit')
    const first = await Promise.race([once(child, 'message'), exited])
    assert.equal(first[0], 'staged')
    assert(child.kill('SIGKILL'))
    await exited

    const payload = (await readdir(staged)).find(name => name.endsWith('.attachment'))!
    assert.equal(await readFile(join(staged, payload), 'utf8'), bytes)
    await writeFile(local_path, 'later attachment')
    const outcome = await new ArchiveFileStaging(state).clean(scope, row, false, { root: workspace, proof: undefined }, async () => true)
    assert.equal(outcome.status, 'deleted', JSON.stringify(outcome))
    assert.equal(await readFile(local_path, 'utf8'), 'later attachment')
    if (outcome.status === 'deleted') await outcome.acknowledge?.()
    assert.deepEqual(await readdir(staged), [])
    console.log(`${process.platform}/${process.arch}: process exit after staging recovered the exact payload and preserved the replacement`)
  } finally { await rm(parent, { recursive: true, force: true }) }
}

if (process.argv[2] === '--stage') await worker(process.argv[3]!, process.argv[4]!, JSON.parse(process.argv[5]!))
else await prove()
