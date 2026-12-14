/** Pure patch parsing and text application, independent of filesystem providers. */

export { parsePatch, PatchParseError } from './parse.ts'
export { applyHunks } from './apply.ts'
export {
  detectLineEndings, normalizeLineEndings, restoreLineEndings, restoreEditText, splitEditText, type EditText, type LineEndings,
} from './line-endings.ts'
export type { ApplyHunksResult, HunkApplyFailure, PatchHunk, PatchOperation } from './types.ts'
