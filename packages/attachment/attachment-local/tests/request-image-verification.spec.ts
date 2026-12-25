import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({ mismatch: false, failDecode: false }))

vi.mock('../src/image.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/image.ts')>()
  return {
    ...actual,
    async detectImage(...args: Parameters<typeof actual.detectImage>): Promise<Awaited<ReturnType<typeof actual.detectImage>>> {
      if (control.failDecode) {
        control.failDecode = false
        throw new Error('Simulated cache decode failure')
      }
      const detected = await actual.detectImage(...args)
      return control.mismatch ? { ...detected, width: detected.width + 1 } : detected
    },
  }
})

import LocalAttachmentStore from '../src/index.ts'
import { RequestImageCache } from '../src/request-cache.ts'

async function fixture() {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-request-verification-'))
  const ctx = new Context()
  afterTestCleanup.push(async () => {
    try { await ctx.fiber.dispose() } finally { await rm(dshHome, { recursive: true, force: true }) }
  })
  const attachments = new LocalAttachmentStore(ctx, { dshHome })
  const source = new Uint8Array(await sharp({
    create: { width: 64, height: 32, channels: 3, background: { r: 12, g: 34, b: 56 } },
  }).png().toBuffer())
  const attachment = await attachments.saveImage({ data: source, mediaType: 'image/png' })
  return { attachments, attachment, target: { width: 22, height: 11, maxImageBytes: 1024 * 1024, imageTargetBytes: 1024 * 1024 } }
}

const afterTestCleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  control.mismatch = false
  control.failDecode = false
  vi.restoreAllMocks()
  await Promise.all(afterTestCleanup.splice(0).map(cleanup => cleanup()))
})

describe('request image verification', () => {
  it('rebuilds a cached variant if full decoding fails and refreshes only verified hits', async () => {
    const { attachments, attachment, target } = await fixture()
    const cold = await attachments.readImageRequest(attachment, target)
    const write = vi.spyOn(RequestImageCache.prototype, 'write')
    const touch = vi.spyOn(RequestImageCache.prototype, 'touch')
    control.failDecode = true
    expect(await attachments.readImageRequest(attachment, target)).toEqual(cold)
    expect(write).toHaveBeenCalledTimes(1)
    expect(touch).not.toHaveBeenCalled()
    expect(await attachments.readImageRequest(attachment, target)).toEqual(cold)
    expect(write).toHaveBeenCalledTimes(1)
    expect(touch).toHaveBeenCalledTimes(1)
  })

  it('rejects an encoded request whose decoded facts disagree with the encoder result', async () => {
    const { attachments, attachment, target } = await fixture()
    control.mismatch = true

    await expect(attachments.readImageRequest(attachment, target))
      .rejects.toMatchObject({
        code: 'ATTACHMENT_WRITE_FAILED',
        message: 'Encoded model-request image does not match its verified 8-bit sRGB metadata.',
      })
  })
})
