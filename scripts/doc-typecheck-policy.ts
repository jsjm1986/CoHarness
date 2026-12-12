/** Keep TypeScript examples in the documentation check even when the input glob changes. */

/**
 * Diagnose empty or excessively opted-out example sets after deduplicating translations.
 * @param checked - examples selected for compilation.
 * @param ignored - examples explicitly exempted from compilation.
 * @returns the gate diagnostic, or undefined when the selection is acceptable.
 */
export function exampleSelectionError(checked: number, ignored: number): string | undefined {
  if (checked === 0) return `no TypeScript examples selected for compilation (${ignored} ignored).`
  const total = checked + ignored
  if (total >= 4 && ignored > checked) {
    return `too many blocks opt out of checking (${ignored}/${total}). Make them compile or delete them.`
  }
  return undefined
}
