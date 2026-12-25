import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generationLogPath, scanLog, SessionLogScanner } from '../src/format.ts'

const id = SessionId('v7-admission')
const header = { type: 'session', version: 7, id, createdAt: 1000, isSeeded: false, delegationDepth: 0 }
const start = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
const prefix = [header, start].map(row => JSON.stringify(row)).join('\n') + '\n'
const obsoleteTypes = ['tool/code-dispatch-start', 'tool/code-dispatch'] as const

function obsoleteEvent(type: string, ignorable?: true) {
  return {
    type, seq: 1, time: 2,
    data: { rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'read', arguments: {} },
    ...(ignorable ? { ignorable } : {}),
  }
}

describe('current V7 event admission at EOF', () => {
  let root: string
  let ctx: Context

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-v7-admission-'))
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  })

  afterEach(async () => {
    try {
      await ctx?.fiber.dispose()
    } finally {
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    }
  })

  async function store(bytes: Buffer): Promise<string> {
    const path = generationLogPath(root, undefined, id, 7, 'none')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
    return path
  }

  it('reads required delivery and change events without changing the committed generation', async () => {
    const events = [
      start,
      { type: 'deliverables/presented', seq: 1, time: 2, data: { turn: 1, callId: 'present-1', files: [{ path: 'report.txt' }] } },
      { type: 'workspace/changes', seq: 2, time: 3, data: { turn: 1 } },
    ]
    const bytes = Buffer.from([header, ...events].map(row => JSON.stringify(row)).join('\n') + '\n')
    const path = await store(bytes)
    const sourceStat = await stat(path)
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      expect((await handle.read()).events).toEqual(events)
    } finally { await handle.close() }
    expect(await readFile(path)).toEqual(bytes)
    expect(await stat(path)).toMatchObject({ dev: sourceStat.dev, ino: sourceStat.ino })
  })

  it.each([{ surfaceOp: 'append' }, { sourceEventSeqs: [] }])('refuses unknown required metadata %j without truncating a provider append', async (metadata) => {
    const event = { type: 'future/required', seq: 0, time: 1, data: {}, ...metadata }
    const bytes = Buffer.from([header, event].map(row => JSON.stringify(row)).join('\n') + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [event], committedBytes: bytes.length })
    const path = await store(bytes)
    const sourceStat = await stat(path)
    for (const access of ['read', 'write'] as const) {
      const operation = async () => {
        const handle = await ctx.sessionPersistence.open(id, access)
        try {
          if (access === 'read') await handle.read()
          else await handle.append([{ type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } }])
        } finally {
          await handle.close()
        }
      }
      await expect(operation()).rejects.toThrow('unknown to this harness and not marked ignorable')
      expect(await readFile(path)).toEqual(bytes)
      expect(await stat(path)).toMatchObject({ dev: sourceStat.dev, ino: sourceStat.ino })
    }
  })

  it.each(obsoleteTypes)('scanLog refuses a complete required %s EOF row', (type) => {
    const bytes = Buffer.from(prefix + JSON.stringify(obsoleteEvent(type)) + '\n')
    expect(() => scanLog(bytes)).toThrow(SessionFormatUnsupportedError)
    expect(() => scanLog(bytes)).toThrow('format v7 rejects retired event type')
  })

  it.each(obsoleteTypes.flatMap(type => ['', '{not json\n', 'null\n'].map(corruption => ({ type, corruption }))))(
    'scan, read and write refuse required $type after "$corruption" without changing bytes or inode', async ({ type, corruption }) => {
      const bytes = Buffer.from(prefix + corruption + JSON.stringify(obsoleteEvent(type)) + '\n')
      expect(() => scanLog(bytes)).toThrow(SessionFormatUnsupportedError)
      expect(() => scanLog(bytes)).toThrow('format v7 rejects retired event type')
      const path = await store(bytes)
      const sourceStat = await stat(path)
      for (const access of ['read', 'write'] as const) {
        const opened = ctx.sessionPersistence.open(id, access).then(async (handle) => {
          await handle.close()
        })
        await expect(opened).rejects.toThrow(SessionFormatUnsupportedError)
        expect(await readFile(path)).toEqual(bytes)
        expect(await stat(path)).toMatchObject({ dev: sourceStat.dev, ino: sourceStat.ino })
      }
    },
  )

  it('refuses a duplicate system notice index before tail repair can discard it', async () => {
    const event = {
      type: 'system/message', seq: 1, time: 2, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: {
        id: 'system', role: 'system', content: [{ type: 'text', text: 'policy' }],
        source: { kind: 'system-prompt', sections: [
          { name: 'policy', state: 'active', order: 0, contentIndex: 0, noticeIndex: [0] },
        ] },
      } },
    }
    const bytes = Buffer.from(prefix + '{not json\n' + JSON.stringify(event) + '\n')
    expect(() => scanLog(bytes)).toThrow('invalid system section attribution')
    const path = await store(bytes)
    await expect(ctx.sessionPersistence.open(id, 'write')).rejects.toThrow('invalid system section attribution')
    expect(await readFile(path)).toEqual(bytes)
  })

  it.each(['', '{not json\n', 'null\n'])('refuses malformed system payloads after %j without modifying storage', async (corruption) => {
    const malformed = { type: 'system/message', seq: 1, time: 2, data: null, surfaceOp: 'append' }
    const bytes = Buffer.from(prefix + corruption + JSON.stringify(malformed) + '\n')
    expect(() => scanLog(bytes)).toThrow('format v7 system/message data requires an object')
    const path = await store(bytes)
    const sourceStat = await stat(path)
    for (const access of ['read', 'write'] as const) {
      const opened = ctx.sessionPersistence.open(id, access).then(async (handle) => {
        await handle.close()
      })
      await expect(opened).rejects.toThrow('format v7 system/message data requires an object')
      expect(await readFile(path)).toEqual(bytes)
      expect(await stat(path)).toMatchObject({ dev: sourceStat.dev, ino: sourceStat.ino })
    }
  })

  it.each(obsoleteTypes)('retains ignorable %s through scanning and a provider append', async (type) => {
    const event = obsoleteEvent(type, true)
    const bytes = Buffer.from(prefix + JSON.stringify(event) + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [start, event], committedBytes: bytes.length })
    const path = await store(bytes)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    try {
      expect((await writer.read()).events).toEqual([start, event])
      await writer.append([{
        type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } },
      }])
    } finally {
      await writer.close()
    }
    expect((await readFile(path)).subarray(0, bytes.length)).toEqual(bytes)
  })

  it.each([
    '{not json',
    'null',
  ])('still recovers an ordinary malformed EOF row: %s', async (tail) => {
    const bytes = Buffer.from(prefix + tail + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [start], committedBytes: Buffer.byteLength(prefix) })
    const path = await store(bytes)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    const end = {
      type: 'turn/end' as const, seq: SessionSeq(1), time: 3, data: { turn: 1, reason: { kind: 'completed' as const } },
    }
    try {
      expect((await writer.read()).events).toEqual([start])
      await writer.append([end])
    } finally {
      await writer.close()
    }
    expect(await readFile(path, 'utf8')).toBe(prefix + JSON.stringify(end) + '\n')
  })
})

describe('versioned admission through SessionLogScanner', () => {
  /** Scan a whole buffer as one declared historical generation. */
  function scanVersion(bytes: Buffer, version: number) {
    const headerEnd = bytes.indexOf(0x0A)
    const scanner = new SessionLogScanner(bytes.subarray(0, headerEnd + 1), 'strict', version)
    scanner.write(bytes.subarray(headerEnd + 1))
    return scanner.finish()
  }

  it.each(obsoleteTypes)('refuses a required %s row under V3 admission', (type) => {
    const v3Header = { type: 'session', version: 3, id, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const bytes = Buffer.from([v3Header, start, obsoleteEvent(type)].map(row => JSON.stringify(row)).join('\n') + '\n')
    expect(() => scanVersion(bytes, 3)).toThrow('format v3 contains unknown event type')
  })

  it('admits a generation older than the admission rules through its stored restore', () => {
    const v2Header = { type: 'session', version: 2, id, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const bytes = Buffer.from([v2Header, start].map(row => JSON.stringify(row)).join('\n') + '\n')
    expect(scanVersion(bytes, 2).events.map(event => event.type)).toEqual(['turn/start'])
  })
})
