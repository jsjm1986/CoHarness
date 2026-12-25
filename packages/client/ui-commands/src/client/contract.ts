/**
 * Frozen contract of the client command surface. Types only. The
 * CommandUiRuntime (`ctx.commandUi`) implements this face; business packages
 * consume its registration and dismissal operations.
 */
import type { ComponentType } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'

/** Copy for an option that must be acknowledged before onSelect can run. */
export interface SelectConfirmation {
  readonly title: string
  readonly description: string
  readonly acknowledgeLabel: string
  readonly cancelLabel: string
  readonly confirmLabel: string
}

/** Caller-owned group name and localized heading for popup options. */
export interface SelectOptionGroup {
  readonly name: string
  readonly label: string
}

/** Search behavior selected by the popup owner. */
export type PopupSearchMode = 'substring' | 'fuzzy-label'

/** One option row of a popupSelect shell. */
export interface SelectOption {
  readonly id: string
  readonly label: string
  /** Optional short marker rendered as a superscript beside the label. */
  readonly badge?: string
  readonly detail?: string
  /** Equal group names share a sticky heading; groups retain first-occurrence order. */
  readonly group?: SelectOptionGroup
  /**
   * The row the shell's highlight parks on when the panel opens, so an accept
   * gesture made without looking confirms the value in use. A business package
   * that marks a row `active` for presentation alone would make that row the
   * default pick.
   */
  readonly active?: boolean
  /** Display the option and its explanation without allowing selection. */
  readonly disabled?: boolean
  /** Optional in-page risk gate owned by the shared popup shell. */
  readonly confirmation?: SelectConfirmation
}

/** Command-owned search copy, resolved when its popup opens. */
export interface PopupSearchLabels {
  readonly placeholder: string
  /** Empty catalog, before filtering. */
  readonly empty: string
  /** Nonempty catalog with no matching rows. */
  readonly noResults: string
}

/**
 * Business registration for the popupSelect command kind. Data is
 * self-served: options/onSelect use the business package's own protocol.
 * The shell component is owned by ui-commands; business never sees it. Both
 * callbacks receive the ClientSessionContext captured at popup open.
 */
export interface PopupSelectSpec {
  readonly kind: 'popupSelect'
  /** Labels use fuzzy matching within groups. The legacy fuzzy-label policy excludes detail text. */
  readonly searchMode?: PopupSearchMode
  /**
   * Supply localized search copy for this opening; omitted uses the shell's generic copy.
   * @returns search placeholder and empty-state labels.
   */
  searchLabels?(): PopupSearchLabels
  options(session: ClientSessionContext, signal: AbortSignal): Promise<readonly SelectOption[]>
  onSelect(option: SelectOption, session: ClientSessionContext): void | Promise<void>
  /** Subscribe only while this popup is open; a change invalidates its captured options. */
  subscribeInvalidation?(session: ClientSessionContext, listener: () => void): () => void
}

/** Bare command action that leaves attachments intact and submits nothing to the Host. */
export interface ActionSpec {
  readonly kind: 'action'
  /** Run against the Session captured by a successfully consumed trigger token. */
  run(session: ClientSessionContext): void
}

/** A command's selection panel or immediate client action. */
export type CommandUiSpec = PopupSelectSpec | ActionSpec

/**
 * One client-owned command contribution: a slash-menu entry whose behavior
 * lives entirely on the client (no host descriptor). Merged with the host
 * catalog by name — a collision with a host command fails loud at candidate
 * synthesis, never shadows.
 */
export interface CommandContribution {
  /** Command name without the leading slash (unique across contributions). */
  readonly name: string
  /** Localized menu row title; the name itself when absent. */
  readonly label?: string | (() => string)
  /** Localized menu row description; the row shows none when absent. */
  readonly description?: string | (() => string)
  /** Menu row glyph from the shared icon set. */
  readonly icon?: ComponentType<IconProps>
  /** Capability filter, called with a fresh projection per candidate pass. */
  available(session: ClientSessionContext): boolean
  /** The command's UI behavior (popup selection or non-submitting action). */
  readonly ui: CommandUiSpec
}

/**
 * A UI decoration hung on one HOST command: what its BARE invocation does on
 * this client. Not a second command — the host command keeps its catalog
 * row, its argument claim (space / argued enter), and its lifecycle logging;
 * the decoration replaces only the bare menu-pick/enter with a popup whose
 * onSelect typically submits a completed line back through command.execute.
 * A decoration never manufactures a row: a name with no host catalog entry
 * in the session's directory simply never reaches the decoration.
 */
export interface CommandDecoration {
  /** The HOST command name this decorates (without the leading slash). */
  readonly name: string
  /** Capability filter, called with a fresh projection per bare invocation. */
  available(session: ClientSessionContext): boolean
  /** The bare-invocation UI (popup selection or non-submitting action). */
  readonly ui: CommandUiSpec
}

/** The `ctx.commandUi` service face visible to business packages. */
export interface CommandUiContract {
  /**
   * Register one client command contribution; effect disposer. Duplicate
   * names throw at registration.
   */
  register(contribution: CommandContribution): () => void
  /**
   * Hang a bare-invocation decoration on one host command; effect disposer.
   * Duplicate names throw at registration.
   */
  decorate(decoration: CommandDecoration): () => void
  /** Close this command's open popups and confirmations without consuming composer drafts. */
  dismiss(name: string): void
  /** Resolve the per-session popup controller for one session scope (wiring/overlay layer). */
  popupFor(actx: ClientContext): unknown
}
