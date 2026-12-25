/**
 * Pure Markdown renderer for exporting a live browser Session transcript
 * independently of the Host raw-artifact ZIP endpoint (so SQLite and
 * Gateway project scopes always have a clean local export and Save to My
 * Documents path).
 */

import {
  safeDownloadFilename,
  type AssistantBlock,
  type ConversationNode,
  type ConversationSnapshot,
  type SessionId,
} from '@deepseek-ai/dsh-client-runtime/client'

function extractContentText(content: readonly unknown[]): string {
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'object' && item !== null && 'type' in item) {
      const block = item as { type?: unknown; text?: unknown }
      if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
        parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function extractAssistantText(blocks: readonly AssistantBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.kind === 'text' && block.text.trim() !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

function formatNode(node: ConversationNode): string | null {
  switch (node.kind) {
    case 'user': {
      const text = extractContentText(node.content)
      return text === '' ? null : `## User\n\n${text}`
    }
    case 'steering': {
      const text = extractContentText(node.content)
      return text === '' ? null : `## User (Steering)\n\n${text}`
    }
    case 'assistant': {
      const text = extractAssistantText(node.blocks)
      return text === '' ? null : `## Assistant\n\n${text}`
    }
    case 'tool-result': {
      const name = node.call?.name ?? node.callId
      const text = node.content
        .map(item => (item.type === 'text' ? item.text : JSON.stringify(item, null, 2)))
        .join('\n')
        .trim()
      if (text === '') return null
      return `### Tool: ${name}\n\n\`\`\`\n${text}\n\`\`\``
    }
    case 'turn-error':
      return `> Error: ${node.message}`
    default:
      return null
  }
}

/**
 * Format a Session conversation snapshot as a readable Markdown document.
 * @param snapshot - loaded conversation snapshot.
 * @param title - optional Session title used as the top-level heading.
 * @returns UTF-8 Markdown ending with a trailing newline.
 */
export function formatSessionMarkdown(snapshot: ConversationSnapshot, title?: string): string {
  const heading = (title ?? '').trim() || String(snapshot.sessionId)
  const sections: string[] = [`# ${heading}`]
  for (const node of snapshot.nodes) {
    const rendered = formatNode(node)
    if (rendered !== null) sections.push(rendered)
  }
  return `${sections.join('\n\n')}\n`
}

/**
 * Build a safe Markdown download filename for one Session.
 * @param sessionId - Session id used as fallback base name.
 * @param title - optional Session title.
 * @returns single-segment `.md` filename.
 */
export function sessionMarkdownFilename(sessionId: SessionId, title?: string): string {
  const fallback = `dsh-session-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}`
  return safeDownloadFilename(title ?? '', fallback, 'md')
}
