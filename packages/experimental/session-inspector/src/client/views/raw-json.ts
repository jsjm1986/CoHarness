/** Bounded JSON previews of live objects, including cyclic Location stores. */

class PreviewLimit extends Error {}
const MAX_NODES = 256
const MAX_DEPTH = 12
const MAX_TEXT_UNITS = 8192
/** Field count per raw-data page. */
export const RAW_PAGE_SIZE = 50
/** UTF-16 code units per inspection page for a single large string. */
export const RAW_STRING_PAGE_SIZE = 512

class InspectorJsonWriter {
  private readonly ancestors: object[] = []
  private readonly containers = new WeakMap<object, object>()
  private nodes = 0
  private units = 0

  write(value: unknown): string {
    const replace = this.replace.bind(this)
    const result: unknown = JSON.stringify(value, function (this: object, _key, item: unknown) {
      return replace(this, item)
    }, 2)
    return typeof result === 'string' ? result : ''
  }

  private replace(parent: object, value: unknown): unknown {
    if (++this.nodes > MAX_NODES) throw new PreviewLimit()
    if (typeof value === 'bigint') value = `${value}n`
    if (typeof value === 'string') {
      this.units += value.length
      if (this.units > MAX_TEXT_UNITS || value.length > RAW_STRING_PAGE_SIZE) throw new PreviewLimit()
    }
    if (value === null || typeof value !== 'object') return value
    while (this.ancestors.length > 0 && this.ancestors.at(-1) !== parent) this.ancestors.pop()
    if (this.ancestors.length >= MAX_DEPTH) throw new PreviewLimit()
    let rendered = value
    if (value instanceof Map || value instanceof Set) {
      if (value.size > RAW_PAGE_SIZE) throw new PreviewLimit()
      const container: object = this.containers.get(value)
        ?? (value instanceof Map && [...value.keys()].every(key => typeof key === 'string')
          ? Object.fromEntries<unknown>(value) : [...value])
      this.containers.set(value, container)
      rendered = container
    }
    // Only ancestors are circular; sibling references retain their complete values.
    if (this.ancestors.includes(rendered)) return '[Circular]'
    if (Array.isArray(rendered)) {
      if (rendered.length > RAW_PAGE_SIZE) throw new PreviewLimit()
    } else {
      let fields = 0
      for (const key in rendered) {
        if (!Object.hasOwn(rendered, key)) continue
        this.units += key.length
        if (++fields > RAW_PAGE_SIZE || this.units > MAX_TEXT_UNITS || key.length > RAW_STRING_PAGE_SIZE) throw new PreviewLimit()
      }
    }
    this.ancestors.push(rendered)
    return rendered
  }
}

/**
 * Serialize raw details without allowing a formatting failure to retire the View.
 * @param value - String-key Maps become objects, other Maps and Sets become arrays, and bigint becomes an n-suffixed string.
 * @returns A bounded JSON preview, a request to page the original value, or a formatting error.
 */
export function inspectorJson(value: unknown): { readonly text: string; readonly failed: boolean; readonly paged?: true } {
  try {
    return { text: new InspectorJsonWriter().write(value), failed: false }
  } catch (error) {
    if (error instanceof PreviewLimit) return { text: '', failed: false, paged: true }
    return { text: error instanceof Error ? error.message : String(error), failed: true }
  }
}
