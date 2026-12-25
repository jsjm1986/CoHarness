/** Pure unified-patch serializer for exporting Forge change sets on remote Web clients. */
import type { ForgeDiffFile } from '../types.ts'

/**
 * Serialize loaded Forge diff files into a standard unified `.patch` document.
 * @param files - changed files rendered in the Changes tab.
 * @returns UTF-8 unified patch text (empty string when no file has hunks).
 */
export function formatForgeDiffPatch(files: readonly ForgeDiffFile[]): string {
  const blocks: string[] = []
  for (const file of files) {
    if (file.hunks.length === 0) continue
    const oldPath = file.status === 'added' ? '/dev/null' : `a/${file.previousPath ?? file.path}`
    const newPath = file.status === 'deleted' ? '/dev/null' : `b/${file.path}`
    const lines: string[] = [
      `diff --git a/${file.previousPath ?? file.path} b/${file.path}`,
      `--- ${oldPath}`,
      `+++ ${newPath}`,
    ]
    for (const hunk of file.hunks) {
      lines.push(`@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`)
      lines.push(...hunk.lines)
    }
    blocks.push(lines.join('\n'))
  }
  return blocks.length === 0 ? '' : `${blocks.join('\n')}\n`
}
