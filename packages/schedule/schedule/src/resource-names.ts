/**
 * Canonicalize a resource request at the input, storage or inbox reader.
 * @param input - Untrusted list of names.
 * @param batch - True for the union of already bounded task lists in a single inbox item.
 * @returns Sorted distinct names, or undefined for a malformed declaration.
 */
export function normalizeResources(input: unknown, batch = false): string[] | undefined {
  if (!Array.isArray(input) || (!batch && input.length > 16)) return undefined
  const resources = new Set<string>()
  for (const raw of input) {
    if (typeof raw !== 'string') return undefined
    const name = raw.trim().normalize('NFKC').toLowerCase()
    if (name.length > 128 || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M}._:/-]*$/u.test(name)) return undefined
    resources.add(name)
  }
  return [...resources].sort()
}
