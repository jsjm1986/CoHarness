/** Wire names used by the Host endpoint policy checks. */
const REMOTE = /^\s*@Remote\b(?:\(['"]([^'"]+)['"]\)|\([^)]*\))?\s*(?:public\s+|static\s+|async\b\s*)*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm

/** The service binding determines the wire namespace of its decorated methods. */
export interface BoundService {
  namespace: string
  source: string
}

interface CatalogService {
  key: string
  methods: readonly { signature: string }[]
}

/**
 * Include new declarations even when the service already has a catalog entry.
 * @param catalog - generated service signatures
 * @param bound - source declarations by service key
 * @returns unique wire names and the count independently discovered in the catalog
 */
export function remoteEndpoints(catalog: readonly CatalogService[], bound: ReadonlyMap<string, BoundService>) {
  const endpoints = new Set<string>()
  const add = (namespace: string, source: string) => {
    for (const match of source.matchAll(REMOTE)) endpoints.add(namespace + '/' + (match[1] ?? match[2]!))
  }
  for (const { key, methods } of catalog) {
    const namespace = bound.get(key)?.namespace ?? key
    for (const { signature } of methods) add(namespace, signature)
  }
  const catalogSize = endpoints.size
  for (const { namespace, source } of bound.values()) add(namespace, source)
  return { endpoints, catalogSize }
}
