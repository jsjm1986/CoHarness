/**
 * Structural secret redaction for settings values. `role('secret')` fields are
 * removed from a value before it crosses a wire boundary; a sidecar records
 * each schema-declared secret position and whether it currently holds a value,
 * so a configuration surface can render a write-only input without ever
 * receiving the secret itself.
 * @module @deepseek-ai/dsh-settings/redact
 */

import type z from '@deepseek-ai/schemastery'

/**
 * Minimal structural view of a live schemastery node. Only the relations the
 * redactor walks are named; everything else on the instance is ignored.
 */
interface SchemaNode {
  type?: string
  meta?: { role?: unknown }
  /** `object` properties, keyed by property name. */
  dict?: Record<string, SchemaNode>
  /** `dict`/`array` element schema. */
  inner?: SchemaNode
  /** Union/tuple/intersection branch schemas. */
  list?: SchemaNode[]
}

/** One schema-declared secret position inside a redacted value. */
export interface RedactedSecret {
  /** Path from the section root to the removed field (concrete dict keys and array indexes included). */
  path: string[]
  /** Whether the field held a value before redaction. */
  set: boolean
}

/** A value with every `role('secret')` field removed, plus the removal record. */
export interface RedactedValue {
  /** Value with secret fields omitted. It may share references with the input. */
  value: unknown
  /**
   * Every reachable secret position: object properties always (even unset, so
   * a form knows the slot exists), dict entries and array items only where the
   * value has them.
   */
  secrets: RedactedSecret[]
}

interface SerializedSchemaNode {
  type?: unknown
  meta?: Record<string, unknown>
  inner?: unknown
  sKey?: unknown
  list?: unknown
  dict?: unknown
}

interface SerializedSchemaEnvelope {
  refs?: Record<string, SerializedSchemaNode>
}

/** Whether a value is a plain data object the walker may recurse into. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function schemaReferenceIds(node: SerializedSchemaNode | undefined): number[] {
  if (node === undefined) return []
  const ids: number[] = []
  const add = (value: unknown): void => {
    if (typeof value === 'number' && Number.isSafeInteger(value)) ids.push(value)
  }
  add(node.inner)
  add(node.sKey)
  if (Array.isArray(node.list)) for (const value of node.list) add(value)
  if (isRecord(node.dict)) for (const value of Object.values(node.dict)) add(value)
  return ids
}

/** Mark every node that can reach a secret, including ancestors along cycles. */
function secretAncestors<Node>(
  roots: Iterable<Node>,
  children: (node: Node) => Iterable<Node>,
  isSecret: (node: Node) => boolean,
): Set<Node> {
  const pending = new Set(roots)
  const parents = new Map<Node, Node[]>()
  const marked = new Set<Node>()
  for (const node of pending) {
    if (isSecret(node)) marked.add(node)
    for (const child of children(node)) {
      const incoming = parents.get(child)
      if (incoming === undefined) parents.set(child, [node])
      else incoming.push(node)
      pending.add(child)
    }
  }
  for (const node of marked) {
    for (const parent of parents.get(node) ?? []) marked.add(parent)
  }
  return marked
}

/**
 * Remove serialized defaults from every schema node that can contain a secret.
 * @param schema - serialized schemastery schema envelope.
 * @returns a copy for envelopes with a `refs` record, or the original input otherwise.
 */
export function redactSchemaDefaults(schema: unknown): unknown {
  if (!isRecord(schema) || !isRecord(schema.refs)) return schema
  const envelope = schema as SerializedSchemaEnvelope
  const refs = envelope.refs
  if (refs === undefined) return schema
  const marked = secretAncestors(
    Object.keys(refs),
    id => schemaReferenceIds(refs[id]).map(String).filter(child => Object.hasOwn(refs, child)),
    id => refs[id]?.meta?.role === 'secret',
  )
  const cloned = structuredClone(schema) as SerializedSchemaEnvelope
  if (!isRecord(cloned.refs)) return cloned
  for (const [id, node] of Object.entries(cloned.refs)) {
    if (!marked.has(id) || node.meta === undefined) continue
    const { default: _default, ...safeMeta } = node.meta
    node.meta = safeMeta
  }
  return cloned
}

function redactOpaque(value: unknown, path: string[], secrets: RedactedSecret[]): undefined {
  secrets.push({ path, set: value !== undefined })
  return undefined
}

/** Schema dependencies that can contribute a secret to a live value. */
function* schemaChildren(node: SchemaNode): Iterable<SchemaNode> {
  if (node.inner !== undefined) yield node.inner
  if (node.list !== undefined) yield* node.list
  if (node.dict !== undefined) yield* Object.values(node.dict)
}

function walk(
  node: SchemaNode | undefined,
  value: unknown,
  path: string[],
  secrets: RedactedSecret[],
  containsSecret: (node: SchemaNode) => boolean,
): unknown {
  if (node === undefined) return value
  if (node.meta?.role === 'secret') {
    secrets.push({ path, set: value !== undefined })
    return undefined
  }
  switch (node.type) {
    case 'object': {
      const properties = node.dict ?? {}
      const source = isRecord(value) ? value : undefined
      const rebuilt: Record<string, unknown> = {}
      if (source !== undefined) {
        for (const [key, entry] of Object.entries(source)) {
          if (Object.hasOwn(properties, key)) continue
          Object.defineProperty(rebuilt, key, { configurable: true, enumerable: true, value: entry, writable: true })
        }
      }
      for (const [key, child] of Object.entries(properties)) {
        const entry = source !== undefined && Object.hasOwn(source, key) ? source[key] : undefined
        const stripped = walk(child, entry, [...path, key], secrets, containsSecret)
        if (stripped !== undefined) Object.defineProperty(rebuilt, key, {
          configurable: true, enumerable: true, value: stripped, writable: true,
        })
      }
      return source === undefined && Object.keys(rebuilt).length === 0 ? value : rebuilt
    }
    case 'dict': {
      if (!isRecord(value)) return value
      const rebuilt: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        const stripped = walk(node.inner, entry, [...path, key], secrets, containsSecret)
        if (stripped !== undefined) Object.defineProperty(rebuilt, key, {
          configurable: true, enumerable: true, value: stripped, writable: true,
        })
      }
      return rebuilt
    }
    case 'array': {
      if (!Array.isArray(value)) return value
      return value.map((entry, index) => walk(node.inner, entry, [...path, String(index)], secrets, containsSecret))
    }
    // Leaf schemas do not contain child positions. Preserve their values even
    // when they carry non-secret renderer metadata such as `credential-ref`.
    case 'any':
    case 'never':
    case 'const':
    case 'string':
    case 'number':
    case 'boolean':
    case 'bitset':
    case 'function':
    case 'is':
    case 'regexp':
    case 'json':
      return value
    case 'union':
    case 'intersect':
    case 'tuple':
    case 'transform':
    case 'lazy':
    default:
      // The runtime schema can carry secret fields behind these nodes, but the
      // redactor cannot select a branch without re-running owner code. Never
      // return a secret-bearing value verbatim. Schemas without a secret
      // descendant are safe to preserve (for example a union of enum values).
      if (containsSecret(node)) {
        redactOpaque(value, path, secrets)
        return undefined
      }
      return value
  }
}

/**
 * Remove every `role('secret')` field a schema declares from a value. The
 * walker follows `object`, `dict`, and `array` containers. A union, tuple,
 * intersection, transform, or lazy node is treated as opaque: its value is
 * omitted and recorded rather than returned, because the redactor cannot
 * prove which nested fields are safe without executing schema owner code. The
 * input is never mutated.
 * @param schema - live schemastery schema describing the value.
 * @param value - the value to strip; `undefined` yields an empty record with
 *   object-property secret slots still enumerated.
 * @returns the stripped value, which may share references with the input, and the ordered secret positions.
 */
export function redactSecrets(schema: z<never>, value: unknown): RedactedValue {
  const secrets: RedactedSecret[] = []
  let marked: Set<SchemaNode> | undefined
  const containsSecret = (node: SchemaNode) =>
    (marked ??= secretAncestors<SchemaNode>([schema], schemaChildren, child => child.meta?.role === 'secret')).has(node)
  const stripped = walk(schema, value, [], secrets, containsSecret)
  return { value: stripped, secrets }
}
