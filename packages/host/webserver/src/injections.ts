/**
 * Structured index injections contributed by Host plugins. Rows are JSON-safe
 * data so the same table can be rendered into served HTML or transported to a
 * static worker page. Markup that cannot be represented by a row remains on
 * `tapIndex`, which runs after structured rows.
 */

/** Document region a rendered row lands in. */
export type IndexInjectionPlacement = 'head' | 'body'

/** One structured index injection row. */
export type IndexInjection =
  | { kind: 'global'; name: string; value: unknown }
  | { kind: 'script'; placement: IndexInjectionPlacement; text: string; role?: 'module-bootstrap' | 'theme-bootstrap' }
  | { kind: 'script-src'; placement: IndexInjectionPlacement; src: string }
  /** Advisory preload for an external classic script; static workers may ignore it. */
  | { kind: 'script-preload'; src: string }
  | { kind: 'style'; text: string; role?: 'theme-bootstrap' }
  | { kind: 'html'; placement: IndexInjectionPlacement; html: string }

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function assertNever(row: never): never {
  throw new Error(`webserver: unknown index injection row ${JSON.stringify(row)}`)
}

function renderRow(row: IndexInjection): { placement: IndexInjectionPlacement; markup: string } {
  switch (row.kind) {
    case 'global': {
      const name = JSON.stringify(row.name).replaceAll('<', '\\u003c')
      const encoded = row.value === undefined ? 'undefined' : JSON.stringify(row.value) as string | undefined
      if (encoded === undefined) throw new TypeError(`Web index global ${row.name} must be serializable as JSON.`)
      const value = encoded.replaceAll('<', '\\u003c')
      return { placement: 'head', markup: `<script>globalThis[${name}] = ${value}</script>` }
    }
    case 'script': {
      const marker = row.role === 'module-bootstrap'
        ? ' data-dsh-module-queue'
        : row.role === 'theme-bootstrap' ? ' data-dsh-theme-boot' : ''
      return { placement: row.placement, markup: `<script${marker}>${row.text}</script>` }
    }
    case 'script-src':
      return { placement: row.placement, markup: `<script src="${escapeHtmlAttribute(row.src)}"></script>` }
    case 'script-preload':
      return { placement: 'head', markup: `<link rel="preload" as="script" href="${escapeHtmlAttribute(row.src)}">` }
    case 'style':
      return { placement: 'head', markup: `<style${row.role === 'theme-bootstrap' ? ' data-dsh-theme-boot' : ''}>${row.text}</style>` }
    case 'html':
      return { placement: row.placement, markup: row.html }
    default:
      return assertNever(row)
  }
}

function splice(html: string, at: number, markup: string): string {
  return `${html.slice(0, at)}${markup}${html.slice(at)}`
}

/**
 * Tail script settling the optional boot-readiness deferred consumed by the
 * browser kernel. A preview bootstrap may create the same deferred earlier and
 * resolve it after its handshake; the served page has all rows inline and can
 * resolve it immediately.
 */
const READY_MARKUP = '<script>(globalThis.__DSH_BOOT_READY__ ??= Promise.withResolvers()).resolve()</script>'

/**
 * Render structured rows into an index.html body.
 * @param html - the raw index.html document.
 * @param rows - structured rows collected from active Host plugins.
 * @returns the document with rows inserted into their requested regions.
 */
export function renderIndexInjections(html: string, rows: readonly IndexInjection[]): string {
  let head = ''
  let body = ''
  for (const row of rows) {
    const rendered = renderRow(row)
    if (rendered.placement === 'head') head += rendered.markup
    else body += rendered.markup
  }
  let out = html
  if (head !== '') {
    const open = /<head(?:\s[^>]*)?>/i.exec(out)
    out = open === null ? `${head}${out}` : splice(out, open.index + open[0].length, head)
  }
  if (body !== '') {
    const open = /<body(?:\s[^>]*)?>/i.exec(out)
    out = open === null ? `${out}${body}` : splice(out, open.index + open[0].length, body)
  }
  return splice(out, out.length, READY_MARKUP)
}
