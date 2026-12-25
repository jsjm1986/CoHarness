/** Injected terminal commands and keyed observable state. */
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TerminalView, TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'

/** Mounted terminal screen actions exposed to the sidebar tab menu. */
export interface TerminalScreenActions {
  /** Copy selected text, or the full scrollback when nothing is selected. */
  readonly copy: () => Promise<boolean>
  /** Read browser clipboard text and send it to a writable terminal. */
  readonly paste: () => Promise<boolean>
  /** Download the terminal scrollback as a UTF-8 `.txt` file. */
  readonly exportScrollback: () => void
  /** Open Save to My Documents for the terminal scrollback, when mounted. */
  readonly saveScrollback?: (() => void) | undefined
  /** Whether the terminal currently accepts interactive input. */
  readonly writable: () => boolean
}

/** The terminal's React-free model is resolved by sidebar occurrence. */
export interface TerminalInjected {
  /** @param key - sidebar occurrence key. @returns its terminal commands. */
  readonly view: (key: string) => TerminalView
  readonly keyedHooks: { readonly terminal: (key: string) => HostObservable<TerminalViewState> }
  /** Bind mounted screen actions for tab-menu clipboard/export entries. */
  readonly bindActions?: (key: string, actions: TerminalScreenActions) => () => void
  /** Open Save to My Documents for exported terminal scrollback text. */
  readonly saveToDocuments?: (fileName: string, text: string) => void
}

/** The title's mounted editor is callable from its tab menu. */
export interface TerminalTitleInjected extends TerminalInjected {
  /** @param key - sidebar occurrence key. @param edit - mounted editor action. @returns the matching registration's disposer. */
  readonly bindRename: (key: string, edit: () => void) => () => void
}

/** Requests editing and screen actions through the terminal owned by this plugin instance. */
export interface TerminalRenameInjected {
  /** @param key - sidebar occurrence whose mounted title should edit. */
  readonly renameTitle: (key: string) => void
  /** Look up mounted screen actions for clipboard and scrollback export. */
  readonly actionsFor?: (key: string) => TerminalScreenActions | undefined
  /** Reactive availability of the optional Save to My Documents service. */
  readonly hooks?: { readonly canSaveToDocuments?: HostObservable<boolean> }
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** An existing Host terminal selected from the Session terminal list. */
    terminal: { terminalId: WebTerminalId } | { shellPath: string }
  }
}
