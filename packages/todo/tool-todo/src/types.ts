/**
 * Shared TodoItem and todos projection types. The package root and the
 * client entry re-export these types without introducing Host value imports.
 *
 * @module @deepseek-ai/dsh-tool-todo/client
 */

import type { TodoItem } from '@deepseek-ai/dsh-session/types'

export type { TodoItem } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    todos: TodoItem[] | null
  }
  interface SessionProjectionMap {
    /**
     * The agent's current whole todo list (the latest `todo/write` snapshot),
     * or `null` before the first write. Whole-value rule: every `todo/write`
     * carries the complete replacement list, so the fold is last-wins.
     */
    todos: TodoItem[] | null
  }
}
