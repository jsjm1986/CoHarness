import { describe, expect, it } from 'vitest'
import { RemoteDesktopError } from '@deepseek-ai/dsh-remote-desktop'
import { RfbClientFilter } from '../src/rfb.ts'

const KEY_EVENT = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61])
const POINTER_EVENT = Buffer.from([5, 1, 0, 10, 0, 20])
const FB_UPDATE_REQUEST = Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0])
const SET_ENCODINGS = Buffer.from([2, 0, 0, 1, 0, 0, 0, 0])
const CUT_TEXT = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('abc', 'latin1')])

describe('RfbClientFilter', () => {
  it('matches RFC 6143 message numbers through every byte-split boundary', () => {
    const pixelFormat = Buffer.alloc(20)
    const allowed = Buffer.concat([pixelFormat, SET_ENCODINGS, FB_UPDATE_REQUEST])
    const wire = Buffer.concat([pixelFormat, KEY_EVENT, SET_ENCODINGS, POINTER_EVENT, CUT_TEXT, FB_UPDATE_REQUEST])
    for (let split = 0; split <= wire.length; split++) {
      const filter = new RfbClientFilter()
      const output = Buffer.concat([filter.push(wire.subarray(0, split)), filter.push(wire.subarray(split))])
      expect(output).toEqual(allowed)
      expect(filter.dropped).toBe(3)
    }
  })

  it('processes many fragments while skipping clipboard data and continues at the next frame', () => {
    const filter = new RfbClientFilter()
    const text = Buffer.alloc(8 + 4096, 0x61)
    text.writeUInt8(6, 0)
    text.writeUInt32BE(4096, 4)
    for (const byte of text) expect(filter.push(Buffer.from([byte]))).toHaveLength(0)
    expect(filter.push(FB_UPDATE_REQUEST)).toEqual(FB_UPDATE_REQUEST)
    expect(filter.dropped).toBe(1)
  })

  it('retains display encodings and omits extensions with unsupported client replies', () => {
    const offered = Buffer.alloc(4 + 4 * 4)
    offered.writeUInt8(2)
    offered.writeUInt16BE(4, 2)
    offered.writeInt32BE(-312, 4)
    offered.writeInt32BE(0, 8)
    offered.writeInt32BE(-313, 12)
    offered.writeUInt32BE(0xc0a1e5ce, 16)
    const filter = new RfbClientFilter()
    expect(filter.push(offered.subarray(0, 9))).toHaveLength(0)
    expect(filter.push(Buffer.concat([offered.subarray(9), FB_UPDATE_REQUEST])))
      .toEqual(Buffer.concat([SET_ENCODINGS, FB_UPDATE_REQUEST]))
  })

  it('rejects unknown client messages before sending bytes to the server', () => {
    const filter = new RfbClientFilter()
    expect(() => filter.push(Buffer.from([250]))).toThrow(RemoteDesktopError)
  })
})
