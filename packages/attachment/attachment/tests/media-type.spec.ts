/** Image format detection from leading bytes. */
import { describe, expect, it } from 'vitest'
import { sniffImageMediaType } from '../src/index.ts'

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')

describe('sniffImageMediaType', () => {
  it('recognizes supported signatures and rejects incomplete or unrelated bytes', () => {
    expect(sniffImageMediaType(PNG_1X1)).toBe('image/png')
    expect(sniffImageMediaType(Uint8Array.from([0xff, 0xd8, 0xff, 0x00]))).toBe('image/jpeg')
    expect(sniffImageMediaType(Uint8Array.from(Buffer.from('GIF87a')))).toBe('image/gif')
    expect(sniffImageMediaType(Uint8Array.from(Buffer.from('GIF89a')))).toBe('image/gif')
    const webp = new Uint8Array(12)
    webp.set(Buffer.from('RIFF'), 0)
    webp.set(Buffer.from('WEBP'), 8)
    expect(sniffImageMediaType(webp)).toBe('image/webp')
    expect(sniffImageMediaType(Uint8Array.from([0x89, 0x50]))).toBeUndefined()
    expect(sniffImageMediaType(Uint8Array.from(Buffer.from('plain')))).toBeUndefined()
    expect(sniffImageMediaType(Uint8Array.from(Buffer.from('RIFFxxxxWAVE')))).toBeUndefined()
  })
})
