/** Private archive staging retains both the original bytes and any subsequent path occupant. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ArchiveFileStaging } from '../src/archive-file-staging.ts'
import { verifyNodeArchiveFile } from '../src/node-archive-file-proof.ts'
import { tightenPrivateFileAcl } from '../src/node-private-file.ts'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'archive-staging-'))
  roots.push(root)
  const state = join(root, 'gateway'), workspace = join(root, 'project')
  await mkdir(state, { mode: 0o700 })
  await tightenPrivateFileAcl(state)
  await mkdir(workspace)
  const local_path = join(workspace, 'attachment.bin'), bytes = 'purged attachment'
  await writeFile(local_path, bytes)
  const row = { id: randomUUID(), archive_id: randomUUID(), local_path, expected_bytes: String(bytes.length),
    expected_sha256: createHash('sha256').update(bytes).digest('hex') }
  return { state, row, bytes, workspace, staging: join(state, 'archive-file-staging') }
}

it('uses the staged identity after restart even when the old name is reused', async () => {
  const { state, staging, row, bytes, workspace } = await fixture()
  const project = { root: workspace, proof: await verifyNodeArchiveFile(row, workspace) }
  const interrupted = await new ArchiveFileStaging(state).clean('node-content', row, false, project, async () => {
    throw new Error('database connection closed')
  })
  expect(interrupted).toEqual({ status: 'deferred', error: 'database connection closed' })
  const cargo = (await readdir(staging)).find(name => name.endsWith('.attachment'))!
  await expect(readFile(join(staging, cargo), 'utf8')).resolves.toBe(bytes)
  await writeFile(row.local_path, 'later attachment')
  const result = await new ArchiveFileStaging(state).clean('node-content', row, false, { ...project, proof: undefined }, async () => true)
  expect(result.status).toBe('deleted')
  await expect(readFile(row.local_path, 'utf8')).resolves.toBe('later attachment')
  expect((await readdir(staging)).some(name => name.endsWith('.attachment'))).toBe(true)
  if (result.status === 'deleted') await result.acknowledge?.()
  expect(await readdir(staging)).toEqual([])
})

it('retains staged data when a reference returns and the old name is occupied', async () => {
  const { state, staging, row, bytes } = await fixture()
  const files = new ArchiveFileStaging(state)
  await expect(files.clean('predecessor', row, false, undefined, async () => {
    throw new Error('checking references paused')
  })).resolves.toMatchObject({ status: 'deferred' })
  await writeFile(row.local_path, 'another attachment')
  await expect(files.clean('predecessor', row, true, undefined, async () => true)).resolves.toMatchObject({ status: 'deferred' })
  const cargo = (await readdir(staging)).find(name => name.endsWith('.attachment'))!
  await expect(readFile(join(staging, cargo), 'utf8')).resolves.toBe(bytes)
  await expect(readFile(row.local_path, 'utf8')).resolves.toBe('another attachment')
  await unlink(row.local_path)
  const retained = await files.clean('predecessor', row, true, undefined, async () => true)
  expect(retained.status).toBe('retained')
  await expect(readFile(row.local_path, 'utf8')).resolves.toBe(bytes)
  if (retained.status === 'retained') await retained.acknowledge?.()
  expect(await readdir(staging)).toEqual([])
})

it('restores a staged attachment when the final database check finds a live reference', async () => {
  const { state, staging, row, bytes } = await fixture()
  const result = await new ArchiveFileStaging(state).clean('predecessor', row, false, undefined, async () => false)
  expect(result.status).toBe('retained')
  await expect(readFile(row.local_path, 'utf8')).resolves.toBe(bytes)
  if (result.status === 'retained') await result.acknowledge?.()
  await expect(readdir(staging)).resolves.toEqual([])
})

it('preserves a detached file that changes while the final reference check is running', async () => {
  const { state, staging, row } = await fixture()
  const files = new ArchiveFileStaging(state)
  const result = await files.clean('predecessor', row, false, undefined, async () => {
    const cargo = (await readdir(staging)).find(name => name.endsWith('.attachment'))!
    await writeFile(join(staging, cargo), 'modified bytes held by a prior writer')
    return true
  })
  expect(result).toEqual({ status: 'deferred', error: 'The staged attachment changed before deletion.' })
  await expect(files.clean('predecessor', row, false, undefined, async () => true)).resolves.toMatchObject({ status: 'deferred' })
  await expect(readFile(row.local_path, 'utf8')).resolves.toBe('modified bytes held by a prior writer')
})

it('restores staged bytes when a reference returns between the claim and acknowledgement', async () => {
  const { state, staging, row, bytes } = await fixture()
  let referenced = false
  const result = await new ArchiveFileStaging(state).clean('predecessor', row, false, undefined, async () => !referenced)
  expect(result.status).toBe('deleted')
  referenced = true
  if (result.status === 'deleted') await result.acknowledge?.()
  await expect(readFile(row.local_path, 'utf8')).resolves.toBe(bytes)
  expect(await readdir(staging)).toEqual([])
})

async function interruptedReceipt() {
  const data = await fixture()
  const files = new ArchiveFileStaging(data.state)
  const result = await files.clean('predecessor', data.row, false, undefined, async () => { throw new Error('paused claim') })
  expect(result.status).toBe('deferred')
  const entries = await readdir(data.staging)
  return {
    ...data, files,
    receipt: join(data.staging, entries.find(name => name.endsWith('.json'))!),
    cargo: join(data.staging, entries.find(name => name.endsWith('.attachment'))!),
  }
}

it.each(['incomplete', 'unrecognized'])('quarantines an %s staging receipt and retains the attachment', async kind => {
  const { files, receipt, cargo, row, bytes } = await interruptedReceipt()
  const previous = await readFile(receipt, 'utf8')
  const saved = kind === 'incomplete' ? previous.slice(0, -1) : JSON.stringify({ ...JSON.parse(previous), state: 'legacy' })
  await writeFile(receipt, saved)
  const result = await files.clean('predecessor', row, false, undefined, async () => true)
  expect(result.status).toBe('quarantined')
  expect(await readFile(receipt, 'utf8')).toBe(saved)
  expect(await readFile(cargo, 'utf8')).toBe(bytes)
})

it('quarantines a prepared receipt when its source was edited before the move', async () => {
  const { files, receipt, cargo, row } = await interruptedReceipt()
  await rename(cargo, row.local_path)
  await writeFile(row.local_path, 'updated project note')
  const previous = await readFile(receipt, 'utf8')
  const result = await files.clean('predecessor', row, false, undefined, async () => true)
  expect(result.status).toBe('quarantined')
  expect(await readFile(receipt, 'utf8')).toBe(previous)
  expect(await readFile(row.local_path, 'utf8')).toBe('updated project note')
})
