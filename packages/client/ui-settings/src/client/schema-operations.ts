/** Synchronous schema inspection, validation, and path edits for browser settings. */
import Schema from '@deepseek-ai/schemastery'

/** Live schemastery node used for settings introspection and validation. */
export type SchemaNode = Schema

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reconstruct the reference graph using the serializable Schemastery fields consumed by settings. */
function rehydrateDescription(description: unknown): SchemaNode {
  if (!record(description) || !record(description.refs)) throw new TypeError('Invalid settings schema description')
  const nodes = new Map<string, { wire: Record<string, unknown>; live: SchemaNode }>()
  for (const [id, wire] of Object.entries(description.refs)) {
    if (!record(wire) || typeof wire.type !== 'string' || Object.hasOwn(Object.prototype, wire.type)) {
      throw new TypeError('Invalid settings schema node')
    }
    const fields: Record<string, unknown> = {}
    for (const key of ['meta', 'bits', 'value', 'preserve', 'constructor'] as const) {
      if (Object.hasOwn(wire, key)) fields[key] = wire[key]
    }
    if (wire.type === 'transform') fields.callback = (input: unknown) => input
    nodes.set(id, { wire, live: new Schema({ type: wire.type, ...fields }) })
  }
  const reference = (id: unknown): SchemaNode => {
    const node = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? nodes.get(String(id)) : undefined
    if (!node) throw new TypeError('Invalid settings schema reference')
    return node.live
  }
  for (const { live, wire } of nodes.values()) {
    if (wire.inner !== undefined) live.inner = reference(wire.inner)
    if (wire.sKey !== undefined) live.sKey = reference(wire.sKey)
    if (wire.list !== undefined) {
      if (!Array.isArray(wire.list)) throw new TypeError('Invalid settings schema list')
      live.list = wire.list.map(reference)
    }
    if (wire.dict !== undefined) {
      if (!record(wire.dict)) throw new TypeError('Invalid settings schema dictionary')
      live.dict = Object.fromEntries(Object.entries(wire.dict).map(([key, child]) => [key, reference(child)]))
    }
  }
  return reference(description.uid)
}

function cloneContainer(container: unknown, key: string): Record<string, unknown> | unknown[] {
  if (Array.isArray(container)) return [...container as unknown[]]
  if (typeof container === 'object' && container !== null) return { ...container as Record<string, unknown> }
  return /^\d+$/.test(key) ? [] : {}
}

function cloneSpine(root: Record<string, unknown>, path: readonly string[]): {
  result: Record<string, unknown>
  parent: Record<string, unknown> | unknown[]
  leaf: string
} {
  const result = { ...root }
  let target: Record<string, unknown> | unknown[] = result
  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index] as string
    const child = cloneContainer(
      Array.isArray(target) ? target[Number(key)] : target[key],
      path[index + 1] as string,
    )
    if (Array.isArray(target)) target[Number(key)] = child
    else target[key] = child
    target = child
  }
  return { result, parent: target, leaf: path[path.length - 1] as string }
}

/** Stateless schema operations for the settings service and the standalone Admin editor. */
export const settingsSchemaOperations = {
  /**
   * Rehydrate the data and input constraints of a remote settings schema.
   * @param serialized - serialized Schemastery node.
   * @returns live schema node.
   */
  rehydrate(serialized: unknown): SchemaNode {
    return rehydrateDescription(serialized)
  },

  /**
   * Validate a settings draft.
   * @param schema - live schema node.
   * @param draft - candidate settings value.
   * @param source - a Host-resolved value has already passed its transforms.
   * @returns validation failure text, or `undefined` when valid.
   */
  validate(schema: SchemaNode, draft: unknown, source: 'draft' | 'resolved' = 'draft'): string | undefined {
    try {
      schema(draft, source === 'resolved' ? { ignore: (_value, node) => node.type === 'transform' } : {})
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  },

  /**
   * Resolve an object, dict, or array schema node at a settings path.
   * @param root - schema node to traverse.
   * @param path - object keys or array indexes.
   * @returns the resolved node, or `undefined` when the path is absent.
   */
  nodeAtPath(root: SchemaNode, path: readonly string[]): SchemaNode | undefined {
    let node: SchemaNode | undefined = root
    for (const key of path) {
      if (node === undefined) return undefined
      if (node.type === 'object') node = (node.dict as Record<string, SchemaNode> | undefined)?.[key]
      else if (node.type === 'dict' || node.type === 'array') node = node.inner as SchemaNode | undefined
      else return undefined
    }
    return node
  },

  /**
   * Read a nested value by a string-key or array-index path.
   * @param value - value to traverse.
   * @param path - object keys or array indexes.
   * @returns the resolved value, or `undefined` when the path is absent.
   */
  getPath(value: unknown, path: readonly string[]): unknown {
    let current: unknown = value
    for (const key of path) {
      if (Array.isArray(current)) {
        current = current[Number(key)]
        continue
      }
      if (typeof current !== 'object' || current === null) return undefined
      current = (current as Record<string, unknown>)[key]
    }
    return current
  },

  /**
   * Report whether the final path key exists independently of its value.
   * @param value - value to traverse.
   * @param path - object keys or array indexes.
   * @returns whether the path exists.
   */
  hasPath(value: unknown, path: readonly string[]): boolean {
    if (path.length === 0) return value !== undefined
    const parent = settingsSchemaOperations.getPath(value, path.slice(0, -1))
    const key = path[path.length - 1] as string
    if (Array.isArray(parent)) return Number(key) < parent.length
    if (typeof parent !== 'object' || parent === null) return false
    return key in parent
  },

  /**
   * Immutably set a nested value, materializing missing containers.
   * @param root - settings object to copy.
   * @param path - non-empty object-key or array-index path.
   * @param value - replacement value.
   * @returns copied root containing the replacement.
   * @throws when `path` is empty.
   */
  setPath(root: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
    if (path.length === 0) throw new Error('ui-settings: setPath needs a non-empty path')
    const { result, parent, leaf } = cloneSpine(root, path)
    if (Array.isArray(parent)) parent[Number(leaf)] = value
    else parent[leaf] = value
    return result
  },

  /**
   * Immutably remove a nested key, preserving an unchanged missing root.
   * @param root - settings object to copy.
   * @param path - non-empty object-key or array-index path.
   * @returns copied root without the key, or `root` when the path is absent.
   * @throws when `path` is empty.
   */
  deletePath(root: Record<string, unknown>, path: readonly string[]): Record<string, unknown> {
    if (path.length === 0) throw new Error('ui-settings: deletePath needs a non-empty path')
    if (!settingsSchemaOperations.hasPath(root, path)) return root
    const { result, parent, leaf } = cloneSpine(root, path)
    if (Array.isArray(parent)) parent.splice(Number(leaf), 1)
    else Reflect.deleteProperty(parent, leaf)
    return result
  },
} as const
