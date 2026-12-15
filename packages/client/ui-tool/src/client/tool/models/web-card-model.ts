/**
 * Pure derivation of the web-card props from a frozen call slice: the
 * `card:'web'` render intent the `web_search`/`web_fetch` tools declare at
 * result time arrives on the snapshot as `resultView`, and this is the one
 * place that turns it into what {@link WebBlock} draws. Both conversation
 * render sites (the chat tool row's resident/expanded body and the details
 * panel's Output section) call this, so the sources and fetch summary they
 * show are derived once.
 *
 * The web card is result-only by contract: those tools keep a generic pending
 * call view, so there is nothing to derive while the call is still running and
 * a running call always takes the generic path.
 * @module
 */
import type { WebBlockProps, WebSourceView } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallBlock } from './tool-call-model.ts'
import { parsedToolCall } from './raw-tool-call.ts'
import { detailRecord } from './detail-model-shared.ts'

/** Distributive `Omit` over a discriminated union. */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

/** Web-card data owned by the presenter; render sites add localized labels and classes. */
export type WebCardModelProps = DistributiveOmit<WebBlockProps, 'labels' | 'className'>

/**
 * Derive the web-card props for a tool call, or null when this call is not a
 * web card and belongs on the generic path.
 *
 * The result side supplies the whole card: the sources and answer for a
 * `search`, the URL and status for a `fetch`. Cases producing null, all of
 * them the documented generic-card default:
 *
 * - A running call (no `resultView` yet): the web tools keep a generic pending
 *   card, so nothing web-shaped exists until the call settles.
 * - A settled call whose result view is not a web card — including a `card`
 *   value this UI version does not know, which arrives over the wire and so
 *   cannot be trusted to be one of the compiled variants, and a generic result
 *   view (a web tool's error path returns the generic card, whose text the
 *   generic path preserves).
 * - A web card with an unknown `kind` or invalid display fields.
 * @param block - RunningToolCall or ToolResultNode off the snapshot caches.
 * @returns the web-card props, or null for the generic path.
 */
export function webCardModel(block: ToolCallBlock): WebCardModelProps | null {
  // Running calls have no result view; the web card is result-only.
  if (!('kind' in block)) return null
  const result: unknown = block.resultView
  if (!detailRecord(result) || result.card !== 'web' || typeof result.truncated !== 'boolean') return null
  if (result.kind === 'search') {
    const { answer, sources: entries } = result
    if ((answer !== undefined && typeof answer !== 'string') || !Array.isArray(entries)) return null
    const candidates: readonly unknown[] = entries
    const sources: WebSourceView[] = []
    for (const source of candidates) {
      if (!detailRecord(source)) return null
      const { url, title, snippet, publishedAt } = source
      if (typeof url !== 'string' || (title !== undefined && typeof title !== 'string')
        || (snippet !== undefined && typeof snippet !== 'string')
        || (publishedAt !== undefined && typeof publishedAt !== 'string')) return null
      sources.push({ url, title, snippet, publishedAt })
    }
    return { kind: 'search', answer, sources, truncated: result.truncated }
  }
  if (result.kind === 'fetch') {
    if (typeof result.url !== 'string' || typeof result.statusCode !== 'number' || !Number.isInteger(result.statusCode)) return null
    return {
      kind: 'fetch',
      url: result.url,
      statusCode: result.statusCode,
      truncated: result.truncated,
      ...(result.bodyOmitted === true ? { bodyOmitted: true } : {}),
    }
  }
  return null
}

/**
 * Read the openable URL of a web_fetch call from its arguments.
 * @param block - running or settled Tool block.
 * @returns the http(s) URL, or undefined for another tool, protocol, or unparsable argument.
 */
export function webFetchHref(block: ToolCallBlock): string | undefined {
  const call = parsedToolCall(block)
  if (call?.name !== 'web_fetch' || typeof call.args.url !== 'string') return undefined
  const { url } = call.args
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:' ? url : undefined
  } catch {
    // An unparsable URL stays plain summary text.
    return undefined
  }
}
