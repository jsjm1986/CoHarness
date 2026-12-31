import { mkdtempSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ServerRegistry, partitionForServer, serverIdForOrigin } from '../src/main/servers.ts'

let dir: string | undefined
afterEach(() => { if (dir !== undefined) rmSync(dir, { recursive: true, force: true }); dir = undefined })

function fixture() {
  dir = mkdtempSync(join(tmpdir(), 'coharness-shell-test-'))
  return new ServerRegistry(dir)
}

describe('serverIdForOrigin / partitionForServer', () => {
  it('derives stable filesystem-safe ids', () => {
    expect(serverIdForOrigin('https://harness.example.com')).toBe(serverIdForOrigin('https://harness.example.com'))
    expect(serverIdForOrigin('https://a.example.com')).not.toBe(serverIdForOrigin('https://b.example.com'))
    expect(serverIdForOrigin('https://harness.example.com')).toMatch(/^[0-9a-f]{16}$/u)
  })

  it('keys partitions by server id', () => {
    expect(partitionForServer({ id: 'abc123' })).toBe('persist:svr-abc123')
  })
})

describe('ServerRegistry', () => {
  it('starts empty and persists adds across instances', async () => {
    const registry = fixture()
    expect(await registry.list()).toEqual([])
    const { entry, existing } = await registry.add({ origin: 'https://harness.example.com', label: '甲公司', secure: true })
    expect(existing).toBe(false)
    expect(entry.origin).toBe('https://harness.example.com')

    const reloaded = new ServerRegistry(dir!)
    const list = await reloaded.list()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ origin: 'https://harness.example.com', label: '甲公司', secure: true })
  })

  it('adding the same origin twice is idempotent and does not duplicate', async () => {
    const registry = fixture()
    const first = await registry.add({ origin: 'https://harness.example.com', label: 'A', secure: true })
    const second = await registry.add({ origin: 'https://harness.example.com', label: 'B', secure: true })
    expect(second.existing).toBe(true)
    expect(second.entry.id).toBe(first.entry.id)
    expect(await registry.list()).toHaveLength(1)
  })

  it('removes servers and reports absence', async () => {
    const registry = fixture()
    const { entry } = await registry.add({ origin: 'https://harness.example.com', label: 'A', secure: true })
    expect(await registry.remove(entry.id)).toBe(true)
    expect(await registry.remove(entry.id)).toBe(false)
    expect(await registry.list()).toEqual([])
  })

  it('tracks the most recently opened server', async () => {
    const registry = fixture()
    const a = (await registry.add({ origin: 'https://a.example.com', label: 'A', secure: true })).entry
    const b = (await registry.add({ origin: 'https://b.example.com', label: 'B', secure: true })).entry
    expect(await registry.mostRecent()).toBeUndefined()
    const openedAt = Math.max(a.addedAt, b.addedAt) + 1
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt)
    try {
      await registry.touch(a.id)
      expect((await registry.mostRecent())?.id).toBe(a.id)
      await registry.touch(b.id)
      expect((await registry.find(b.id))?.lastOpenedAt).toBe(openedAt)
      expect(await registry.mostRecent()).toMatchObject({ id: a.id, lastOpenedAt: openedAt })
      clock.mockReturnValue(openedAt + 1)
      await registry.touch(b.id)
      expect(await registry.mostRecent()).toMatchObject({ id: b.id, lastOpenedAt: openedAt + 1 })
      expect(await new ServerRegistry(dir!).mostRecent()).toMatchObject({ id: b.id, lastOpenedAt: openedAt + 1 })
    } finally {
      clock.mockRestore()
    }
  })

  it('recovers from a corrupt state file by quarantining it', async () => {
    const registry = fixture()
    await registry.add({ origin: 'https://harness.example.com', label: 'A', secure: true })
    await writeFile(join(dir!, 'servers.json'), 'not json at all', 'utf8')
    const reloaded = new ServerRegistry(dir!)
    expect(await reloaded.list()).toEqual([])
    const names = await import('node:fs/promises').then(fs => fs.readdir(dir!))
    expect(names).toContain('servers.json.broken')
  })

  it('keeps insertion order', async () => {
    const registry = fixture()
    await registry.add({ origin: 'https://c.example.com', label: 'C', secure: true })
    await registry.add({ origin: 'https://a.example.com', label: 'A', secure: true })
    const list = await registry.list()
    expect(list.map(entry => entry.label)).toEqual(['C', 'A'])
  })
})
