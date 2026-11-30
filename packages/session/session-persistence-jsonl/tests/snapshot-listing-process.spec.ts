/** Repeated catalog observations and immediate reads across independent filesystem changes. */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { execaNode } from 'execa'
import { assert, expect, it } from 'vitest'
import { meta } from '../../session-persistence/tests/contract.ts'
import { eventLines, generationLogPath, logPath, toHeaderLine } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const writerFile = fileURLToPath(new URL('./fixtures/catalog-writer.mjs', import.meta.url))
const turn: SessionEvent[] = [
  { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
]

it.for(['none', 'zstd'] as const)('observes external creation, content changes, replacement and removal immediately (%s)', async (compression, test) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-catalog-independent-writer-'))
  const ctx = new Context()
  test.onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  const persistence = ctx.sessionPersistence
  const listing = persistence.openSnapshotListing()
  assert(persistence.readListedPrefix !== undefined)
  const readListedPrefix = persistence.readListedPrefix.bind(persistence)
  expect(await listing(test.signal)).toEqual([])

  async function observe(header: SessionHeader, events?: readonly SessionEvent[]) {
    const listed = await listing(test.signal)
    const row = listed.find(item => item.header.id === header.id)
    if (events === undefined) {
      await expect(persistence.inspect(header.id, test.signal)).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
      expect(row).toBeUndefined()
    } else {
      const inspected = await persistence.inspect(header.id, test.signal)
      expect(inspected).toMatchObject({ meta: header, events })
      expect(row?.header).toEqual(inspected.meta)
      expect(await readListedPrefix(row!, row!.sizeBytes!, test.signal))
        .toMatchObject({ meta: header, events })
    }
    expect(listed).toEqual(await persistence.listSnapshots(test.signal))
    return listed
  }

  const writer = execaNode(writerFile, { nodeOptions: [], ipc: true, cancelSignal: test.signal, reject: false })
  const acknowledgements = writer.getEachMessage()
  try {
    const change = async (
      operation: 'create' | 'append' | 'overwrite' | 'replace' | 'remove',
      path: string, bytes: Buffer = Buffer.alloc(0), mtime = 1_600_000_000,
    ) => {
      await writer.sendMessage({ operation, path, data: bytes.toString('base64'), mtime })
      expect(await acknowledgements.next()).toEqual({ value: operation, done: false })
    }
    const frame = (text: string) => compression === 'none' ? Buffer.from(text) : compressZstdFrame(text)
    const headerFrame = (header: SessionHeader) => frame(JSON.stringify(toHeaderLine(header)) + '\n')
    const file = (header: SessionHeader) => logPath(root, header.cwd, header.id, compression)
    const subject = { ...meta('subject', '/project-a'), agentPreset: 'X' }
    const sibling = meta('sibling', subject.cwd)
    const remote = meta('other', '/project-b')
    const path = file(subject)
    await change('create', path, await headerFrame(subject))
    await observe(subject, [])
    await change('create', file(remote), await headerFrame(remote))
    await observe(remote, [])
    await change('create', file(sibling), await headerFrame(sibling))
    const created = await observe(sibling, [])
    const before = created.find(row => row.header.id === subject.id)!
    const directoryTimes = () => Promise.all([root, dirname(dirname(path)), dirname(path)]
      .map(async directory => (await stat(directory, { bigint: true })).mtimeNs))
    const unchangedDirectories = await directoryTimes()

    const events = await frame(eventLines(turn) + '\n')
    await change('append', path, events)
    const appended = (await observe(subject, turn)).find(row => row.header.id === subject.id)!
    expect(appended.revision).not.toBe(before.revision)
    expect(await readListedPrefix(before, 1024, test.signal)).toBeUndefined()
    expect(appended.sizeBytes).toBe(before.sizeBytes! + events.length)
    expect(await readListedPrefix(appended, appended.sizeBytes! - 1, test.signal)).toBeUndefined()
    expect(await readListedPrefix({ ...appended }, 1024, test.signal)).toBeUndefined()
    expect(await directoryTimes()).toEqual(unchangedDirectories)

    const edited = { ...subject, agentPreset: 'Y' }
    const editedBytes = Buffer.concat([await headerFrame(edited), events])
    const fixedTime = 1_600_000_100
    await change('overwrite', path, editedBytes, fixedTime)
    const overwritten = (await observe(edited, turn)).find(row => row.header.id === subject.id)!
    expect(overwritten.revision).not.toBe(appended.revision)
    expect(overwritten.sizeBytes).toBe(appended.sizeBytes)
    expect(await directoryTimes()).toEqual(unchangedDirectories)

    const prior = await stat(path, { bigint: true })
    const replacement = { ...subject, agentPreset: 'Z' }
    const replacementBytes = Buffer.concat([await headerFrame(replacement), events])
    expect(replacementBytes.length).toBe(editedBytes.length)
    await change('replace', path, replacementBytes, fixedTime)
    expect(await readListedPrefix(overwritten, 1024, test.signal)).toBeUndefined()
    const replaced = (await observe(replacement, turn)).find(row => row.header.id === subject.id)!
    const current = await stat(path, { bigint: true })
    expect([current.size, current.mtimeNs]).toEqual([prior.size, prior.mtimeNs])
    expect(replaced.revision).not.toBe(overwritten.revision)

    const futureVersion = SESSION_FORMAT_VERSION + 1
    const future = generationLogPath(root, replacement.cwd, replacement.id, futureVersion, compression)
    await change('create', future, await frame(`${JSON.stringify({ ...toHeaderLine(replacement), version: futureVersion })}\n`))
    expect(await readListedPrefix(replaced, 1024, test.signal)).toBeUndefined()
    await change('remove', future)

    await change('remove', path)
    expect(await readListedPrefix(replaced, 1024, test.signal)).toBeUndefined()
    await observe(replacement)
    await change('remove', dirname(dirname(file(remote))))
    const retained = await observe(remote)
    expect(retained).toEqual([created.find(row => row.header.id === sibling.id)])
  } finally {
    if (writer.nodeChildProcess.connected) writer.nodeChildProcess.disconnect()
    await acknowledgements.return?.()
    const result = await writer
    expect(result.failed, result.stderr).toBe(false)
  }
})
