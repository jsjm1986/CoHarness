/** Download rules for hosted results, with DNS answers replaced and connections observed. */
import { publicHttpNetwork } from '@deepseek-ai/dsh-web-fetch-http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadImage } from '../src/hosted-image.ts'

const dns = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:dns/promises')>(), lookup: dns.lookup }))

const ENDPOINT = 'https://api.provider.test/v1/images/generations'
const answer = (address: string) => dns.lookup.mockResolvedValue([{ address, family: 4 }])
const request = vi.spyOn(publicHttpNetwork, 'request')
const respond = (...replies: (Response | Error)[]) => {
  for (const reply of replies) {
    request.mockImplementationOnce(async () => {
      if (reply instanceof Error) throw reply
      return { response: reply as never, close: async () => {} }
    })
  }
}

afterEach(() => { request.mockReset(); dns.lookup.mockReset() })

describe('hosted image download', () => {
  it('reads a file from another public host', async () => {
    answer('93.184.216.34')
    respond(new Response('image'))
    expect(Buffer.from(await downloadImage('https://files.test/1.png', ENDPOINT, 100)).toString()).toBe('image')
  })

  it('connects through a local proxy tool that answers DNS with placeholder addresses', async () => {
    answer('198.18.1.33')
    respond(new Response('image'))
    await downloadImage('https://files.test/1.png', ENDPOINT, 100)
    expect(request.mock.calls[0]?.[1]).toEqual([{ address: '198.18.1.33', family: 4 }])
  })

  it.each([
    ['a placeholder without a certificate to prove the host', 'http://files.test/1.png', '198.18.1.33'],
    ['a private address', 'https://files.test/1.png', '10.0.0.8'],
    ['a loopback address', 'https://127.0.0.1/1.png', '127.0.0.1'],
  ])('refuses %s without connecting', async (_case, url, address) => {
    answer(address)
    await expect(downloadImage(url, ENDPOINT, 100)).rejects.toMatchObject({ code: 'IMAGE_DOWNLOAD_FAILED' })
    expect(request).not.toHaveBeenCalled()
  })

  it('repeats a failed download, then names the host and the network reason', async () => {
    answer('93.184.216.34')
    const reset = new TypeError('fetch failed', { cause: new Error('socket disconnected') })
    respond(reset, new Response(null, { status: 502 }), new Response('image'))
    await expect(downloadImage('https://files.test/1.png', ENDPOINT, 100)).resolves.toHaveLength(5)
    respond(reset, reset, reset)
    await expect(downloadImage('https://files.test/1.png?signature=private', ENDPOINT, 100)).rejects.toThrow(
      /^The image was generated, but it could not be downloaded from files\.test: fetch failed \(socket disconnected\)\./)
    expect(request).toHaveBeenCalledTimes(6)
  })
})
