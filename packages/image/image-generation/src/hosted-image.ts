/** Download of an image that a provider hosts instead of returning inline. */

import { lookup } from 'node:dns/promises'
import { BlockList } from 'node:net'
import { readWebResponseBytes, WebError } from '@deepseek-ai/dsh-web'
import { publicHttpNetwork, requestPublicWeb, type PublicWebRequestOptions } from '@deepseek-ai/dsh-web-fetch-http'
import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * Placeholder addresses that local proxy tools answer DNS with before they
 * forward the connection by host name. RFC 2544 reserves the range for
 * benchmarks, so no service is addressed by it.
 */
const PROXY_PLACEHOLDERS = new BlockList()
PROXY_PLACEHOLDERS.addSubnet('198.18.0.0', 15)

/**
 * Resolve a public host, also when a local proxy tool answers for it. Only
 * HTTPS may use a placeholder: the certificate then proves which host answered.
 */
const resolveThroughProxyTool: NonNullable<PublicWebRequestOptions['resolve']> = async (hostname, signal, verification) => {
  try {
    return await publicHttpNetwork.resolve(hostname, signal, verification)
  } catch (error: unknown) {
    if (!(error instanceof WebError) || error.code !== 'WEB_BLOCKED_URL') throw error
    const addresses = await lookup(hostname, { all: true, family: 4 })
    signal.throwIfAborted()
    if (addresses.length === 0 || !addresses.every(({ address }) => PROXY_PLACEHOLDERS.check(address))) throw error
    return addresses.map(({ address }) => ({ address, family: 4 as const }))
  }
}

/** Attempts to fetch a finished image. A repeated download is free, while repeating the request is not. */
const DOWNLOAD_ATTEMPTS = 3

/**
 * State why a network operation failed; Fetch keeps the useful part in the cause.
 * @param error - rejection of a request or body read.
 * @returns one readable sentence.
 */
export function networkReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error && error.cause.message !== '' ? `${error.message} (${error.cause.message})` : error.message
}

/**
 * Download a hosted result without credentials. A provider may host the file on
 * its own origin, which can be private; any other address must be public.
 * @param source - address stated by the provider, absolute or relative to the endpoint.
 * @param endpoint - address that answered the image request.
 * @param limit - largest accepted file in bytes.
 * @param signal - cancellation of the download.
 * @returns the complete file.
 * @throws {LlmError} `IMAGE_DOWNLOAD_FAILED` when the address is refused or the file cannot be read.
 */
export async function downloadImage(
  source: string, endpoint: string, limit: number, signal: AbortSignal = new AbortController().signal,
): Promise<Uint8Array> {
  let host = source
  let failure: unknown
  try {
    const url = new URL(source, endpoint)
    ;({ host } = url)
    const sameOrigin = url.origin === new URL(endpoint).origin
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
      try {
        return await fetchImage(url, sameOrigin, limit, signal)
      } catch (error: unknown) {
        signal.throwIfAborted()
        failure = error
        // A refused address stays refused.
        if (error instanceof WebError && error.code === 'WEB_BLOCKED_URL') break
      }
    }
  } catch (error: unknown) {
    signal.throwIfAborted()
    failure = error
  }
  throw new LlmError(`The image was generated, but it could not be downloaded from ${host}: ${networkReason(failure)}. `
    + 'If this computer uses a proxy tool, let it connect to that host.', 'IMAGE_DOWNLOAD_FAILED', { cause: failure })
}

/** Read a successful reply; any other status becomes the failure's reason. */
async function readImage(response: Parameters<typeof readWebResponseBytes>[0] & Pick<Response, 'ok' | 'status'>, limit: number): Promise<Uint8Array> {
  if (response.ok) return await readWebResponseBytes(response, limit)
  await response.body?.cancel()
  throw new Error(`HTTP ${String(response.status)}`)
}

/** One download attempt. */
async function fetchImage(url: URL, sameOrigin: boolean, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const request = sameOrigin
    ? { response: await fetch(url, { redirect: 'error', signal }), close: () => Promise.resolve() }
    : await requestPublicWeb(url, { accept: 'image/*' }, signal, url.protocol === 'https:' ? { resolve: resolveThroughProxyTool } : {})
  try {
    return await readImage(request.response, limit)
  } finally { await request.close() }
}
