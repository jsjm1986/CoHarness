import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { acquireGatewayControl } from '../src/gateway-kernel-lease.ts'

it('retains the node control file across contention, cleanup and successor shutdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hgw-control-owner-'))
  const directory = join(root, 'first')
  const identity = async () => {
    const { dev, ino } = await lstat(join(directory, 'control.lock'), { bigint: true })
    return { dev, ino }
  }
  try {
    const first = await acquireGatewayControl(directory)
    let before: Awaited<ReturnType<typeof identity>>
    try {
      before = await identity()
      await expect(acquireGatewayControl(directory)).rejects.toMatchObject({
        code: expect.stringMatching(/^(?:EAGAIN|EWOULDBLOCK|EADDRINUSE)$/u),
      })
      const other = await acquireGatewayControl(join(root, 'second'))
      await other.release()
    } finally { await first.release() }
    const next = await acquireGatewayControl(directory)
    try {
      await first.release()
      expect(await identity()).toEqual(before)
      await expect(acquireGatewayControl(directory)).rejects.toMatchObject({
        code: expect.stringMatching(/^(?:EAGAIN|EWOULDBLOCK|EADDRINUSE)$/u),
      })
    } finally { await next.release() }
    expect(await identity()).toEqual(before)
  } finally { await rm(root, { force: true, recursive: true }) }
})
