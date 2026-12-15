import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { OutputCollector } from '../src/output.ts'
import { spawnSubprocess } from '../src/spawn.ts'

describe('incremental output with Windows fallback encodings', () => {
  it.each([
    ['gb18030', [0xb0, 0xa1], '啊'],
    ['gb18030', [0xc4, 0xe3], '你'],
    ['gb18030', [0x81, 0x30, 0x81, 0x30], '\u0080'],
    ['shift_jis', [0x82, 0xa0], 'あ'],
    ['big5', [0xa4, 0x40], '一'],
    ['euc-kr', [0xb0, 0xa1], '가'],
    ['gb18030', [...Buffer.from('中')], '中'],
  ] as const)('resumes a split %s character from its first byte (%j)', (encoding, bytes, character) => {
    const collector = new OutputCollector(32, 'test', undefined, encoding)
    collector.push(Buffer.from('A'))
    const start = collector.readFrom(0).nextOffset
    for (const byte of bytes.slice(0, -1)) {
      collector.push(Buffer.of(byte))
      expect(collector.readFrom(start)).toMatchObject({ text: '', nextOffset: start })
    }
    collector.push(Buffer.from(bytes.slice(-1)))
    expect(collector.readFrom(start)).toMatchObject({ text: character, nextOffset: start + bytes.length })
  })

  it('keeps consecutive codepage reads separate and flushes an unfinished character at EOF', () => {
    const collector = new OutputCollector(32, 'test', undefined, 'gb18030')
    collector.push(Buffer.of(0xc4, 0xe3, 0xb0))
    expect(collector.readFrom(0)).toMatchObject({ text: '你', nextOffset: 2 })
    collector.push(Buffer.of(0xa1, 0xb0))
    expect(collector.readFrom(2)).toMatchObject({ text: '啊', nextOffset: 4 })
    collector.seal()
    expect(collector.readFrom(4)).toMatchObject({ text: '�', nextOffset: 5 })
  })

  it('holds a three-byte GB18030 prefix after a completed line and a long valid prefix', () => {
    const collector = new OutputCollector(32, 'test', undefined, 'gb18030')
    collector.push(Buffer.concat([Buffer.from('line\nlong'), Buffer.of(0x81, 0x30, 0x81)]))
    expect(collector.readFrom(0)).toMatchObject({ text: 'line\nlong', nextOffset: 9 })
    collector.push(Buffer.of(0x30))
    expect(collector.readFrom(9)).toMatchObject({ text: '\u0080', nextOffset: 13 })
  })

  it('uses replacement text for bytes that cannot be decoded in either encoding', () => {
    const collector = new OutputCollector(32, 'test', undefined, 'gb18030')
    collector.push(Buffer.of(0xff))
    expect(collector.readFrom(0)).toMatchObject({ text: '�', nextOffset: 1 })
  })
})

describe('Windows tree termination with an injected taskkill', () => {
  function startChild(graceMs: number) {
    const spillDir = mkdtempSync(join(tmpdir(), 'dsh-termination-'))
    onTestFinished(() => { rmSync(spillDir, { recursive: true, force: true }) })
    const killed: number[] = []
    const running = spawnSubprocess({
      argv: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
      cwd: spillDir,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 64_000 }, stderr: { maxBytes: 64_000 } },
      graceMs,
    }, {
      spillDir,
      platform: 'win32',
      taskkill: (pid) => {
        expect(pid).toBe(running.pid)
        killed.push(pid)
        process.kill(pid, 'SIGKILL')
      },
    })
    return { running, killed }
  }

  it('host-exit termination routes through taskkill immediately', async () => {
    const { running, killed } = startChild(60_000)
    running.terminateForHostExit()
    await running.done
    expect(killed).toHaveLength(1)
    expect(killed[0]).toBeGreaterThan(0)
  })

  it('terminate routes through taskkill by root pid', async () => {
    const { running, killed } = startChild(100)
    running.terminate()
    const outcome = await running.done
    expect(killed).toHaveLength(1)
    expect(killed[0]).toBeGreaterThan(0)
    expect(outcome.signal).toBe(process.platform === 'win32' ? null : 'SIGKILL')
  })
})
