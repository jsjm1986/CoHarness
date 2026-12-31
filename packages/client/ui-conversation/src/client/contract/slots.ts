/** Conversation slot declarations and their composed component props. */
import type { ReactNode, RefObject } from 'react'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  FactoryComponentPropsOf, FactoryLocalComponentPropsOf, HostObservable, InjectFace, MaybeSnapshotSelectorHook,
  PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, PropsStore,
  SlotHookFactory, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  CommandNode, CompactionSummaryNode, ConversationIntent, ConversationIntentsSnapshot, ConversationSnapshot,
  ConversationTurnDataMap, ConversationViewportSnapshot, ObservableSnapshot, PendingWait, ProjectUiPolicySnapshot,
  SessionId, SessionPendingEntry, ToolCallBlock, TurnLocation, WorkspaceId,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { MarkdownFileMentions, MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MessageId } from '@deepseek-ai/dsh-client-connection/client'
import type { PermissionCatalog } from '@deepseek-ai/dsh-permission-presets/client'
import type { PermissionAvailability } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ComposerBlock } from '../input/blocks.ts'
import type {
  ComposerKeyboard, DraftAttachmentId, DraftDocument, DraftDocumentId, DraftSnapshot, EditSelection, InputActions, InputNotice, InputState,
} from '../input/contract.ts'
import type { createConversationViewportStore } from '../viewport.ts'
import type { createChatStore } from '../stores.ts'
import type { ConversationDisplaySettingsSnapshot } from '../display-settings.ts'
import type { BusyEnterBehavior } from './composer-submission.ts'
import type { ChatPresentationPolicy } from '../presentation-policy.ts'
import type { ChatNode, ChatNodeKind } from './chat-nodes.ts'
import type { ToolCallId, SelectionTarget, ViewTab } from './views.ts'

/** Browser-owned image that has not crossed the durable host boundary. */
export interface ComposerAttachment {
  kind: 'image'
  id: DraftAttachmentId
  file: File
  previewUrl: string
}

/** Browser-owned document draft projected by the optional Host upload service. */
export interface ComposerDocument extends DraftDocument {
  kind: 'document'
}

/** Input state handed to the optional attachment presentation plugin. */
export interface ComposerAttachmentsOwnerProps {
  /** Browser-owned draft images in input order. */
  attachments: readonly ComposerAttachment[]
  /** Draft images reserved for admission remain available to preview. */
  lockedImageIds?: readonly DraftAttachmentId[] | undefined
  /** Whether a document-level file drop may add images now. */
  canAcceptDrop: boolean
  /** Whether this composer owns page-level drop gestures. */
  active?: boolean
  /** Add one dropped batch through the composer's validation path. */
  onAddImages: (files: readonly File[]) => void
  /** Remove one draft image through the conversation service. */
  onRemoveImage: (id: DraftAttachmentId) => void
  /** Display-ready limits for the drop invitation. */
  dropLimits?: { readonly count: number; readonly size: string } | undefined
}

/** Historical image group handed to the optional attachment presentation plugin. */
export type MessageImageSource =
  | { readonly attachment: ImageAttachmentRef }
  | {
    readonly preview: {
      /** Browser-owned preview URL (lifecycle stays with the submitter). */
      readonly url: string
      readonly name?: string
      /** Intrinsic pixel width, when known. */
      readonly width?: number
      /** Intrinsic pixel height, when known. */
      readonly height?: number
    }
  }

/** Durable image loader with an optional synchronous cache read. */
export type MessageImageLoader = ((attachment: ImageAttachmentRef) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined
}

/** Historical image group handed to the optional attachment presentation plugin. */
export interface MessageImagesOwnerProps {
  /** Durable references or submission-echo previews in source order. */
  images: readonly MessageImageSource[]
  /** Session-authorized durable image loader. */
  loadImage: MessageImageLoader
  /** Message-side alignment. */
  align: 'start' | 'end'
}

/** Slot-backed renderer used by chat nodes without importing an attachment implementation. */
export type RenderMessageImages = (owner: Omit<MessageImagesOwnerProps, 'loadImage'>) => ReactNode

/** Original model-provided reasoning offered to the expanded Body Slot. */
export interface ReasoningBodyOwnerProps {
  /** Complete or streaming reasoning text. */
  readonly text: string
  /** Whether the reasoning tail is still streaming. */
  readonly running: boolean
}

/** Session-independent original or derived display input to the Content Factory. */
export interface ReasoningContentInput extends ReasoningBodyOwnerProps {
  /** Localized Markdown controls, used unchanged when supplied; omission uses Chat's defaults. */
  readonly labels?: MarkdownLabels
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Auxiliary-panel control bound to this exact conversation pane. */
    'conversation.session.header.corner': { kind: 'single'; scope: 'session' }
    /** Workbench controls rendered above the multi-pane surface. */
    'conversation.workbench.toolbar': { kind: 'single'; scope: 'root'; owner: ConversationWorkbenchToolbarOwnerProps }
    /** Empty state rendered when the workbench has no selected panes. */
    'conversation.workbench.empty': { kind: 'single'; scope: 'root'; owner: ConversationWorkbenchEmptyOwnerProps }
    /** Per-pane header actions contributed by the workbench plugin. */
    'conversation.workbench.pane.header': { kind: 'list'; scope: 'session'; owner: ConversationWorkbenchPaneHeaderOwnerProps }
    /**
     * Conversation display settings rendered inside the sidebar workbench
     * panel. The merge stays in this package — the display-settings domain
     * owner — so the filler needs no dependency on the declaring entry's
     * package; the declaring entry lives under `sidebar.workspaces.workbench`.
     */
    'conversation.workbench.display': { kind: 'single'; scope: 'root'; owner: ConversationWorkbenchDisplayOwnerProps }
    /**
     * The entire body of one session: taking this seat means rendering that
     * session's conversation yourself. The occupant also owns the per-session
     * draft mirror and the active view ring, so a replacement inherits both
     * duties and an empty one leaves a blank session pane — nothing here
     * degrades gracefully. To ADD rather than replace, take a seat inside the
     * flow instead: `conversation.view` for a whole tab, the input regions for
     * composer chrome.
     */
    'conversation.session': { kind: 'single'; scope: 'session'; owner: ConversationSessionOwnerProps }
    /**
     * The strip above the session's scrollport: title, view tabs, and the
     * action row. Taking this seat means rendering all three yourself, and it
     * also collapses `conversation.session.header.actions` — that additive
     * seat is declared by whoever occupies this one, so replacing the header
     * takes every action entry down with it.
     */
    'conversation.session.header': { kind: 'single'; scope: 'session'; owner: ConversationSessionHeaderOwnerProps }
    /**
     * One breadcrumb title and its lineage controls. The render site keeps
     * the ordinary title as fallback; an occupant receives plain title data
     * and may replace a subagent title with one combined navigation control.
     */
    'conversation.session.header.lineage': {
      kind: 'single'
      scope: 'session'
      owner: ConversationHeaderLineageOwnerProps
    }
    /**
     * Each registration folds as a unit, including text or sibling elements.
     * To report activity, use a single root element with data-header-status
     * set to running, approval, waiting (input) or failed. Plugins own
     * rendering, actions and lifetime. Return null when inactive.
     * Reserve negative order for activity and identity.
     */
    'conversation.session.header.titleMeta': { kind: 'list'; scope: 'session'; owner: ConversationHeaderActionOwnerProps }
    /**
     * One button in the session header's action row — the additive way to put
     * a per-session control beside the title without replacing the header.
     * Entries render by ascending `order`; negative values are reserved for
     * static session context that precedes interactive actions. The owner
     * passes nothing: everything a control needs comes from the framework
     * session kit (`sessionId`, `useSession`, `useInput`, `inputActions`) and
     * from the registrant's own inject face, so an empty owner share means
     * self-sufficient, not starved.
     */
    'conversation.session.header.actions': { kind: 'list'; scope: 'session'; owner: ConversationHeaderActionOwnerProps }
    /**
     * Right-aligned Session utilities kept outside the title-adjacent action
     * group, so an optional utility cannot reorder session context or lineage.
     */
    'conversation.session.header.utilities': { kind: 'list'; scope: 'session'; owner: ConversationHeaderActionOwnerProps }
    /**
     * The conversation view ring: one list entry per view tab (chat here;
     * trajectory/waterfall from ui-trajectory), rendered one-at-a-time by
     * the session body via `only: <active id>`. Declared by this package's
     * body entry (declaring is claiming). Session scope: views read the
     * conversation snapshot through the standard kit.
     */
    'conversation.view': { kind: 'list'; scope: 'session'; owner: ConvViewOwnerProps }
    /** Final business node renderer, dispatched by `ChatConversationViewNode.kind`. */
    'conversation.chat.node': {
      kind: 'keyed'
      scope: 'session'
      owner: ChatNodeOwnerProps
      keyProps: { [Kind in ChatNodeKind]: { node: ChatNode<Kind> } }
      hookContext: ChatNodeHookContext
      inject: ChatNodeInjected
    }
    /** Session actions next to Copy on a durable user prompt. */
    'conversation.chat.user-actions': { kind: 'list'; scope: 'session'; owner: UserActionOwnerProps }
    /** Optional renderer for one consecutive group of durable message images. */
    'conversation.message.images': { kind: 'single'; scope: 'session'; owner: MessageImagesOwnerProps }
    /** Current instructions for a skill named in a sent user message. */
    'conversation.chat.skill-preview': {
      kind: 'single'
      scope: 'session'
      owner: { skillName: string; onClose: () => void }
    }
    /**
     * The chat view's per-command row hole: keyed dispatch on the command
     * name (`command/run.name`; a run-less cross-window node has none and
     * always lands on the fallback). Declared by the chat view entry; the
     * render site dispatches via `entryKey: name` with GenericCommandCard as
     * the `fallback` — a slash command renders durably with zero
     * registration, and a domain upgrades by registering one row component.
     */
    'conversation.chat.commandview': { kind: 'keyed'; scope: 'session'; owner: CommandRowOwnerProps }
    /**
     * Expanded reasoning body with the unchanged model text. The official entry
     * has priority 100 and calls the reasoning Content Factory; smaller priority
     * values replace it. Contributions must preserve access to the original text.
     */
    'conversation.chat.reasoning.body': { kind: 'single'; scope: 'session'; owner: ReasoningBodyOwnerProps }
    /**
     * The completed Turn Node's extension list, rendered before that Node's
     * IconActions. Entries derive a match from the engine-owned Turn and
     * closing seq before mounting, so presentation components never mount
     * only to return null; entries render by ascending `order` and each
     * self-gates on its own Turn data.
     */
    'conversation.chat.turnTail': { kind: 'list'; scope: 'session'; owner: TurnTailOwnerProps }
    /**
     * Action strip attached to one finalized assistant message, rendered
     * inside that message's IconActions row. The chat entry owns the render
     * site and passes the addressed message identity; contributors add
     * per-message actions without importing the conversation implementation.
     * Entries render by ascending `order`.
     */
    'conversation.chat.assistant-actions': {
      kind: 'list'
      scope: 'session'
      owner: AssistantActionOwnerProps
    }
    /**
     * The body of the details panel for the tool call the user selected —
     * one occupant, so taking it means rendering every tool's output, not just
     * the ones you know. The owner passes a frozen `block` whose two lifecycle
     * forms must both be handled: branch on `'kind' in block` (a settled
     * `ToolResultNode` has it, a still-running call does not), and treat
     * `cwd` as display-only, for shortening workspace-rooted paths.
     * A per-tool renderer belongs in the keyed `tool.call.toolview` seat
     * instead; this one is the whole panel.
     */
    'conversation.details.tool': { kind: 'single'; scope: 'session'; owner: DetailsToolOwnerProps }
    /**
     * The details panel's image-gallery seat for a `read_image` result. The
     * chat transcript's images slot is already declared under
     * `conversation.view` (slot names are global), so the panel's owner-side
     * gallery renderer reaches the same attachment presentation through this
     * sibling seat.
     */
    'conversation.details.images': { kind: 'single'; scope: 'session'; owner: MessageImagesOwnerProps }
    /**
     * The composer takeover chain: entries are selector-routed replacements
     * of the default InputBar. Declared by this package's 'conversation'
     * entry; the owner dispatches the {@link ComposerChainProps} currency and
     * routing lives in entry selectors — new takeover kinds register with
     * zero owner changes.
     */
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerChainProps }
    /**
     * The hero-phase Workspace picker hole: rendered by ConversationRoot
     * while the session is blank (picking another Workspace opens its latest
     * history, or a blank fallback; an unsent draft requires confirmation).
     * Root scope: the picker reads the global Workspace list.
     */
    'conversation.hero.workspace': { kind: 'single'; scope: 'root'; owner: EmptyWorkspaceOwnerProps }
    /** Passive metadata for the blank conversation's Workspace and execution location. */
    'conversation.hero.context': { kind: 'list'; scope: 'root'; owner: { conversationId?: SessionId; compact: boolean } }
    /**
     * Brand mark leading the blank-session headline. Declared by this
     * package's `conversation` entry; the shell supplies the CoHarness mark as
     * its fallback.
     */
    'conversation.hero.brand.mark': { kind: 'single'; scope: 'root'; owner: HeroBrandMarkOwnerProps }
    /**
     * The agent-preset chip beside the workspace picker on the new-session
     * screen. A blank Session uses its own Runtime. Without a Session the
     * entry roster supplies choices for the next conversation.
     */
    'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe'; owner: HeroAgentPresetOwnerProps }
    /**
     * Per-Session option rows of the hero's workspace row: rendered only while a
     * Session exists, so a blank Session can still offer start-in-worktree-style
     * choices before its first turn.
     */
    'conversation.hero.options': { kind: 'list'; scope: 'session' }
    // 'conversation.input.overlay' merges in ui-input-trigger (the dependency
    // direction is the hard constraint — ui-input-trigger cannot import
    // this package, while this package's input contract already imports
    // ui-input-trigger, so the type arrives transitively). The runtime declaration
    // (children table in apply.ts) stays here with the other input slots.
    /**
     * A full-width row of its own, stacked above the composer card — the seat
     * for anything that needs a line to itself (queue rows, a todo strip, a
     * goal bar). Pick this over the three seats below when your content wraps
     * or carries prose; pick `conversation.composer.dock` for an ambient
     * readout under the card, and `conversation.input.left` /
     * `.right` for a small control INSIDE the card's tool row.
     * Read only `session`/`input` off the owner share ({@link InputZone}) —
     * both are point-in-time snapshots re-rendered for you, never subscribe.
     */
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: InputZone }
    /**
     * The band under the composer card, inside the bar's width column — the
     * seat for an ambient readout about the conversation (the shipped stats
     * line lives here). Same {@link InputZone} owner share as the other
     * regions. Anything the user must click belongs in the tool row instead
     * (`conversation.input.left` / `.right`); anything needing its own line
     * above the card belongs in `conversation.input.dock`.
     */
    'conversation.composer.dock': { kind: 'list'; scope: 'session'; owner: InputZone }
    /**
     * The left end of the tool row INSIDE the composer card, after the
     * resident chrome (access mode, plan, attach) — the seat for a small
     * always-visible control. Entries sit beside that chrome, never replace
     * it. Same {@link InputZone} owner share; use `.right` for a control that
     * belongs next to the send button, and the docks for anything taller than
     * one row.
     */
    'conversation.input.left': { kind: 'list'; scope: 'session'; owner: InputZone }
    /**
     * The right end of the same tool row, before the primary send button —
     * the seat for a control the user reaches on the way to sending (the
     * model select sits in its own named seat just left of here). Same
     * {@link InputZone} owner share and the same one-row height budget as
     * `conversation.input.left`.
     */
    'conversation.input.right': { kind: 'list'; scope: 'session'; owner: InputZone }
    /**
     * The default composer body: a single slot rendered as the composer
     * chain's fallback (a real entry, not a chain rider, so a
     * takeover election hides rather than unmounts it and the textarea DOM
     * survives). Session-maybe: the bar stays mounted across the
     * no-session/session transition — the no-workspace hero renders the SAME
     * textarea DOM as a read-only Workspace-picker trigger instead of a
     * parallel inert tree — with the machine hooks absent until a session is
     * current. InputBar registers
     * here from this package's apply; its machine state arrives through the
     * standard provide channel (useInput + inputActions), the keyboard
     * command face through its own inject.
     */
    'conversation.composer.bar': { kind: 'single'; scope: 'session-maybe'; owner: ComposerBarOwnerProps }
    /** Optional draft-image rail, drop target, and preview surface inside the composer. */
    'conversation.input.attachments': {
      kind: 'single'
      scope: 'session-maybe'
      owner: ComposerAttachmentsOwnerProps
    }
    /** Localized inline hint for the current writable Session. */
    'conversation.input.placeholder': { kind: 'chain'; scope: 'session'; owner: { sessionId: SessionId } }
    /**
     * The named plan-status seat in the composer tool row, immediately right
     * of the access-mode control — one occupant, so taking it means rendering
     * the plan affordance yourself. The owner passes only `locked` (see
     * {@link InputControlOwnerProps}): honour it by refusing interaction, and
     * take everything else from the framework session kit or your own inject.
     * Unoccupied, the seat renders nothing at all — the bar paints no
     * placeholder, so an absent plan plugin costs no layout.
     */
    'conversation.input.plan': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /**
     * The named model-select seat at the right end of the composer tool row,
     * left of the send button — one occupant, so taking it means rendering the
     * whole model affordance yourself. Same `locked`-only owner share and same
     * renders-nothing-while-empty contract as the plan seat. Note the composer
     * deliberately keeps this seat LIVE while it refuses text for a
     * model-related block: every such block is one the user clears by picking
     * a model here.
     */
    'conversation.input.model': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /** A session status trigger beside the composer tools, moved below the card after the context meter when compact space runs out. */
    'conversation.input.status': { kind: 'single'; scope: 'session'; owner: {} }
    /**
     * Marks drawn over the usage bar of the open context panel. An entry
     * positions itself absolutely by window share: `left: 70%` sits where the
     * bar reads 70%. The layer takes no pointer input; anything the user must
     * operate belongs in `conversation.context.control`.
     */
    'conversation.context.marker': { kind: 'list'; scope: 'session'; owner: ContextUsageOwnerProps }
    /**
     * Controls about context capacity, stacked under the composition rows of
     * the open context panel. Entries mount when the panel opens, so a read on
     * mount is a read on open.
     */
    'conversation.context.control': { kind: 'list'; scope: 'session'; owner: ContextUsageOwnerProps }
  }

  /**
   * ui-conversation's members of the session standard kit, provided through
   * `sessions.provide`: every session-scope slot component
   * receives the input machine's state hook and the two public actions.
   */
  interface SessionStandardProps {
    /** Selector hook over the session's live input machine state. */
    useInput: SnapshotSelectorHook<InputState>
    /** The public input action face (stable identity per session). */
    inputActions: InputActions
  }

  /** Input members for the resident composer while current session is optional. */
  interface SessionMaybeStandardProps {
    useInput: MaybeSnapshotSelectorHook<InputState>
    inputActions: InputActions | undefined
  }

  interface SlotFactoryMap {
    /**
     * Reusable Conversation content instantiated by presentation hosts: the
     * resident shell and every workbench pane render one occurrence each, and
     * embedded hosts (the sidebar chat) substitute the `views` local
     * Component to pin a fixed view.
     */
    /** Session-independent reasoning Markdown with Conversation labels and compact typography. */
    'conversation.chat.reasoning.content': {
      scope: 'root'
      props: ReasoningContentInput
      locale: 'conversation'
    }
    'conversation.content': {
      scope: 'session-maybe'
      props: ConversationContentInputProps
      children: {
        'conversation.session': { kind: 'single'; scope: 'session' }
        'conversation.session.header': { kind: 'single'; scope: 'session' }
        'conversation.composer': { kind: 'chain'; scope: 'session' }
        'conversation.composer.bar': { kind: 'single'; scope: 'session-maybe' }
        'conversation.input.overlay': { kind: 'list'; scope: 'session' }
        'conversation.input.dock': { kind: 'list'; scope: 'session' }
        'conversation.composer.dock': { kind: 'list'; scope: 'session' }
        'conversation.input.left': { kind: 'list'; scope: 'session' }
        'conversation.input.right': { kind: 'list'; scope: 'session' }
        'conversation.hero.brand.mark': { kind: 'single'; scope: 'root' }
        'conversation.hero.workspace': { kind: 'single'; scope: 'root' }
        'conversation.hero.context': { kind: 'list'; scope: 'root' }
        'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe' }
        'conversation.hero.options': { kind: 'list'; scope: 'session' }
      }
      inject: ConversationInjected
      locale: 'conversation'
      slots: {
        views: { scope: 'session'; props: ConversationViewsInputProps }
      }
    }
  }
}

/** Owner share of the hero agent-preset chip: the shell supplies nothing. */
export interface HeroAgentPresetOwnerProps {
  /** Marker field: the chip owns its own roster, staging, and menu state. */
  children?: never
}

/** Owner share of the strict session content seat. */
export interface ConversationSessionOwnerProps {
  /** Whether the shell is using the compact phone presenter. */
  compact?: boolean
  /** Pin the view ring to one fixed view id instead of the stored selection. */
  view?: string
  /**
   * Wrap the view ring in the transcript scrollport that also hosts the
   * sticky composer seat (whole `'conversation.composer'` chain output).
   * Supplied for every real session (hero/settling/active) so the composer
   * keeps one tree seat across the blank → active flip; the header stays
   * outside that wrapper as ordinary column chrome (`flex: none`), while
   * active CSS sticks the seat to the bottom of the same scrollport so wheel
   * over the footer scrolls the flow.
   * @param view - the session view-ring content (null while blank chrome is hidden).
   * @returns the scrollport containing `view` and the sticky composer seat.
   */
  wrapActiveBody?: (view: ReactNode) => ReactNode
}

/** Header actions derive their state from the standard session/global kit. */
export interface ConversationHeaderActionOwnerProps {
  /** Whether the action is being rendered inside the compact phone header. */
  compact?: boolean
}

/** Owner share of the strict session header. */
export interface ConversationSessionHeaderOwnerProps {
  /** DOM host for Session-owned tools in the desktop Workbench toolbar. */
  toolsHostId?: string | undefined
  /** Whether this Session's tools are visible in the shared host. */
  toolsActive?: boolean | undefined
  /** Optional root-owned navigation rendered beside the session title. */
  leading?: ReactNode
  /** Whether the shell is using the compact phone presenter. */
  compact?: boolean
}

/** Plain breadcrumb data handed to the optional lineage renderer. */
export interface ConversationHeaderLineageOwnerProps {
  /** Session represented by this breadcrumb title. */
  lineageSessionId: SessionId
  /** Display title available to a renderer that combines the title with a control. */
  displayTitle: string
  /** Navigate to an ancestor title when its combined control is clicked. */
  openTitle?: () => void
}

/**
 * The input-region slot currency: dock/left/right entries read
 * the conversation snapshot and the live input state as owner props (both
 * are point-in-time snapshots — the dispatching skeleton re-renders on
 * either store's change, so entries stay current without subscribing).
 */
export interface InputZone {
  readonly session: ConversationSnapshot
  readonly input: InputState
}

/**
 * View-slot owner share: the cross-view inspect handoff (otherwise views need
 * nothing from the render site — sessionId and the snapshot hook arrive as
 * framework-standard props; tool rows go through each view's own declared
 * toolview hole).
 */
export interface ConvViewOwnerProps {
  /** Whether the shell is using the compact phone presenter. */
  compact?: boolean
  /** One-shot inspect request from another view (chat's Inspect button); null when idle. */
  inspect?: { callId: ToolCallId } | null
  /** Acknowledge the inspect request once applied (clears the store field). */
  onInspectDone?: () => void
}

/**
 * Optional prose file-mention provider, consumed via `ctx.get('chatFileMentions')`
 * (optional-service convention): the chat view asks it for a closing message's
 * inline-code vocabulary and threads the result into MarkdownText. Absent
 * service — the providing plugin composed out of cordis.yml — turns the
 * surface off; the prose renders inert code.
 */
export interface ChatFileMentions {
  /**
   * Mention vocabulary for the closing message the owner currency names.
   * @param owner - Turn-tail owner currency (Turn data, closing seq, opener).
   * @returns The resolver MarkdownText consumes, or undefined when the turn
   * produced nothing worth linking.
   */
  forClosing(owner: TurnTailOwnerProps): MarkdownFileMentions | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Prose file-mention provider (ui-deliverables); reach via ctx.get — optional. */
    chatFileMentions: ChatFileMentions
  }
}

/**
 * Owner currency of the chat view's turn-tail hole: the engine-owned Turn and
 * the closing assistant's anchor. Registrants read their own typed Turn data
 * and open files through the same opener the tool rows use.
 */
export interface TurnTailOwnerProps {
  /** Engine-owned closing Turn boundary. */
  turn: TurnLocation
  /** The closing assistant's seq — the anchor the tail renders under. */
  seq: number
  /**
   * Open a filesystem path through the Host (tool-row semantics; the chat
   * view resolves relative paths against the session cwd).
   */
  openFile: (path: string) => void
}

/**
 * Owner currency of the assistant-message action strip: the durable identity
 * of the one finalized message the contributed actions address. Only finalized
 * messages reach this slot, so the id is always present.
 */
export interface AssistantActionOwnerProps {
  /** Stable identity carried from the `assistant/message` event. */
  messageId: MessageId
}

/** Hook constrained to business data published on the current Chat Node's Turn. */
export type UseChatNodeTurnData = <Key extends Extract<keyof ConversationTurnDataMap, string>>(
  key: Key,
) => Readonly<ConversationTurnDataMap[Key]> | undefined

/**
 * One disclosure's expansion record. `expanded` is true only while the stored
 * generation still equals the seat's current fold generation, so a reset
 * collapses every bound disclosure without unmounting its row.
 */
export interface DisclosureHandle {
  readonly expanded: boolean
  /** @param open - whether this disclosure is expanded. */
  readonly setExpanded: (open: boolean) => void
  readonly toggle: () => void
}

/**
 * Hook owning one disclosure bound to the seat's fold generation. Each
 * invocation is independent; rows pass no seed and a standalone row without a
 * seat binds generation 0 forever.
 */
export type UseDisclosure = () => DisclosureHandle

/** Hook reading the seat's current disclosure fold generation. */
export type UseDisclosureReset = () => number

/**
 * Per-render currency of one `conversation.chat.node` dispatch. The seat
 * supplies the Node key plus its fold-generation source, which advances each
 * time the Turn's process window folds while the Node stays mounted.
 */
export interface ChatNodeHookContext {
  /** Chat Node key of the rendered business node. */
  readonly nodeKey: string
  /** Fold-generation source; child disclosures compare their expansion record to it. */
  readonly disclosureReset: ObservableSnapshot<number>
}

/** Slot-level Hook factories used by renderers reading their Node's Turn and seat state. */
export interface ChatNodeInjected {
  hooks: {
    turnData: SlotHookFactory<'conversation.chat.node', UseChatNodeTurnData>
    disclosure: SlotHookFactory<'conversation.chat.node', UseDisclosure>
    disclosureReset: SlotHookFactory<'conversation.chat.node', UseDisclosureReset>
  }
}

/** Durable user prompt supplied to each registered message action. */
export interface UserActionOwnerProps {
  /** Durable identity when the projection carries one. */
  messageId?: MessageId | undefined
  /** Plain text used by Copy. */
  text: string
  /** Images and files attached to the prompt. */
  attachmentCount: number
  /** Sequence of the owning turn/start event. */
  turnStartSeq: number
}

/** Stable owner currency delivered to one keyed Chat business renderer. */
export interface ChatNodeOwnerProps {
  /** Open an independent auxiliary detail tab when the shell provides one. */
  openCallDetails?: ((callId: ToolCallId) => void) | undefined
  /** Selected Tool call, when the shared details store names one. */
  selectedCallId?: ToolCallId | undefined
  /** Session workspace root; Tool summaries display paths relative to it. */
  cwd?: string | undefined
  /**
   * Open a Tool argument path. A caller that knows which line the call was
   * about passes it through `options`, and the opened surface lands there.
   */
  openFile: (path: string, options?: { line?: number }) => void
  /** Preview the current source of a skill referenced by a sent message. */
  openSkill?: ((name: string) => void) | undefined
  inspectCall: (callId: ToolCallId) => void
  forkAt: (seq: number) => void
  /** Render a historical image group through the attachment slot. */
  renderMessageImages: RenderMessageImages
  fileMentions: (owner: TurnTailOwnerProps) => MarkdownFileMentions | undefined
  /** Logged start missing from the loaded window, only for the matching settled turn. */
  recoveredTurnStart?: number | undefined
  /** Turn-process disclosure controller for the process summary row. `foldable`
   *  gates the toggle itself; `hasContent` reports process evidence to collapse. */
  turnProcess?: {
    readonly open: boolean
    readonly setOpen: (open: boolean) => void
    readonly foldable: boolean
    readonly hasContent: boolean
  }
  /** When set, the renderer draws only this part of a split Node (reasoning vs reply). */
  groupPart?: 'reasoning' | 'response' | undefined
  /** Active work-details presentation policy; absent in runtimes without the preference. */
  presentation?: ChatPresentationPolicy | undefined
}

/** Full props of one registered keyed Chat business renderer. */
export type ChatNodeViewProps<Kind extends ChatNodeKind = ChatNodeKind> =
  PropsRuntime<'conversation.chat.node', Kind> & PropsLocale<'conversation'>

/** Owner currency of the details panel's Tool output renderer. */
export interface DetailsToolOwnerProps {
  /** Frozen selected call slice. */
  block: ToolCallBlock
  /** Session workspace root for card cwd and relative-path display. */
  cwd?: string | undefined
  /**
   * Slot-backed image gallery renderer for a settled image-bearing call. The
   * details composition supplies the same renderer the chat node hands to its
   * Tool rows, so an image card draws its gallery at both render sites.
   */
  renderMessageImages?: RenderMessageImages | undefined
}

/**
 * Owner share of the per-command row slot: the frozen {@link CommandNode}
 * slice off the snapshot (cache-stable reference — memo premise). The node
 * carries the whole lifecycle (structured name/args, pairing id, and
 * outcome-or-executing). A successful domain command may also carry the
 * explicitly linked projection node needed to fold two log records into one
 * presentation row.
 */
export interface CommandRowOwnerProps {
  /** Folded command lifecycle node (run + optional done). */
  node: CommandNode
  /** Explicitly linked compaction checkpoint for the settled `/compact` presentation. */
  compaction?: CompactionSummaryNode
}

/** Full props of a registered command-row component. */
export type CommandRowProps = PropsRuntime<'conversation.chat.commandview'>

/**
 * Base props of a conversation view entry: the framework standard kit for the
 * session-scope 'conversation.view' slot (useSession narrowed to the
 * conversation snapshot by the runtime merge, sessionId, useSessions).
 * Entries declaring the shared store or an inject face compose their shares
 * on top (the chat entry's {@link ChatViewSlotProps}); store-less pure
 * readers (ui-trajectory) take this base alone.
 */
export type ConvViewProps = PropsRuntime<'conversation.view'>

/** The shared chat store handle type declared by the Session header/body, details, and chat-view registrations. */
export type ChatStore = ReturnType<typeof createChatStore>

/** Options for entering a Workspace from the Hero picker. */
export interface WorkspaceSelectionOptions {
  /** Clear only the unchanged draft that initiated the selection. */
  discardDraft?: boolean
}

/** Business callbacks injected into the conversation slot. */
export interface ConversationInjected {
  /**
   * Open the selected Workspace's latest historical Session, falling back to
   * its reusable/new blank Session when no history exists. Only an unchanged
   * draft may be discarded or moved into an empty same-Runtime Session.
   * @param workspaceId - target Workspace.
   * @param options - optional confirmed draft-discard instruction.
   */
  selectWorkspace: (workspaceId: WorkspaceId, options?: WorkspaceSelectionOptions) => Promise<void>
  /**
   * Framework-bound sources. `composerBlock` is this session's block when a
   * plugin raised one; the reason is the blocker's own localized copy, which
   * the root renders as the inert composer's placeholder.
   */
  hooks: {
    composerBlock: ObservableSnapshot<ComposerBlock | undefined>
    /** Account-backed transcript width and font-size preferences. */
    displaySettings: ObservableSnapshot<ConversationDisplaySettingsSnapshot>
    /**
     * Runtime-owned account scope policy (the projectUiPolicy service face):
     * the pane reads the steward marker for the composer placeholder without
     * importing the collaboration plugin that publishes it.
     */
    projectPolicy: ObservableSnapshot<ProjectUiPolicySnapshot>
  }
  /** Persist a transcript width from the desktop resize handle. */
  setDisplayWidth: (value: number) => void
}

/** Business callbacks injected into the strict Session body seat. */
export interface ConversationSessionInjected {
  /** Views projected from the `conversation.view` slot ledger. */
  views: {
    list: () => readonly ViewTab[]
    subscribe: (fn: () => void) => () => void
    version: () => number
  }
  /** Release historical image URLs when this rendered session scope unmounts. */
  releaseSessionImages: (sessionId: SessionId) => void
  /** Restore an empty input from storage, then mirror its semantic draft until unbound. */
  bindDraftMirror: (
    write: (draft: string | DraftSnapshot) => void,
  ) => () => void
}

/** Business callbacks injected into the strict session header seat. */
export interface ConversationSessionHeaderInjected {
  /** Live per-Session activity providers and an optional authenticated preference namespace. */
  panel?: {
    hub: import('../panel/activities.ts').SessionPanelActivityHub
    preferenceKey: string | undefined
  }
  /** Views projected from the `conversation.view` slot ledger. */
  views: {
    list: () => readonly ViewTab[]
    subscribe: (fn: () => void) => () => void
    version: () => number
  }
  /** Select a real Session through the runtime navigation owner. */
  open: (sessionId: SessionId) => void
}

/**
 * Owner share of the composer-bar slot: ConversationRoot's layout-phase
 * inputs plus the input-region child-slot content it renders (the region
 * slots stay declared/rendered by the conversation entry; the bar hosts the
 * results as chrome).
 */
export interface ComposerBarOwnerProps {
  /** Hero = empty-state centered card; composer = resident bottom bar. */
  variant: 'hero' | 'composer'
  /** Focus ownership and compact controls supplied by a multi-pane surface. */
  active?: boolean
  compact?: boolean
  /**
   * A block another plugin raised for this session: the bar refuses input and
   * shows the blocker's reason as the placeholder, but — unlike `disabled` —
   * keeps the model seat live. Model availability and pending conversation
   * preparation can hold input; stopping an existing run remains available.
   */
  blocked?: { readonly reason: string }
  /**
   * Inert no-workspace state: the bar locks message actions while preserving
   * its normal DOM so the Workspace pick transitions in place.
   */
  disabled?: boolean
  /** Whether the shared Workspace picker menu is expanded, regardless of which trigger opened it. */
  workspacePickerOpen?: boolean
  /** Open the existing Workspace picker from the inert textarea. */
  onRequestWorkspace?: () => void
  placeholder?: string
  /** Optional content rendered above the textarea. */
  accessory?: ReactNode
  /** Floating overlay anchor content (menu / popup shell entries), rendered inside the card. */
  overlay?: ReactNode
  /** input.left slot entries (tool row, beside the resident chrome). */
  leftItems?: ReactNode
  /** input.right slot entries (tool row, before the primary button). */
  rightItems?: ReactNode
  /** composer.dock entries (stats line), rendered under the card inside the bar's width column. */
  footer?: ReactNode
}

/** Injected share of the composer-bar entry (package-internal faces). */
export interface ComposerBarInjected {
  /** Resolve one in-document Session row into a reference at the current insertion point. */
  dropSession?: (id: string, offset: number, signal: AbortSignal) => Promise<void>
  /** The InputBar-exclusive keyboard/DOM command face (private plane); absent with the session. */
  keyboard: ComposerKeyboard | undefined
  /** Report the first painted editable textarea; omitted after readiness and without a session. */
  onFirstEditablePaint?: () => void
  /** Create previews and append image ids to the session input. */
  addImages: ((files: readonly File[]) => string | null) | undefined
  /** Start document uploads and append document ids to the session input. */
  addDocuments: ((files: readonly File[]) => string | null) | undefined
  /** Release one preview and remove its id from session input. */
  removeImage: ((id: DraftAttachmentId) => void) | undefined
  /** Cancel/remove one document draft and its durable upload when present. */
  removeDocument: ((id: DraftDocumentId) => void) | undefined
  /** Retry a failed document upload. */
  retryDocument: ((id: DraftDocumentId) => void) | undefined
  /** Resolve ordered input ids to browser-owned draft images. */
  draftImages: ((ids: readonly DraftAttachmentId[]) => readonly ComposerAttachment[]) | undefined
  /** Toggle the shared slash menu with only its command source; absent without ui-input-trigger or a session. */
  toggleCommandMenu: ((selection: EditSelection) => void) | undefined
  /** Cancel the in-flight turn; absent with the session. */
  stop: (() => void) | undefined
  /**
   * Submit one slash-command line against this session's agent (the chrome
   * controls' write path — the permission chip submits `/permission <preset>`);
   * absent with the session.
   * Resolves admission: false = rejected/unmatched/transport failure.
   */
  command: ((line: string) => Promise<boolean>) | undefined
  /**
   * Registrant hooks compartment: the renderer binds these to
   * useNotices/useLexicon (static absent sources without a session — hook
   * order stays constant).
   */
  hooks: {
    /** Effective stop-sequence key labels while the shortcuts service is composed; empty otherwise. */
    stopShortcut: ObservableSnapshot<readonly string[]>
    /** Account preference used by Enter and the primary Send button. */
    busyEnter: ObservableSnapshot<BusyEnterBehavior>
    /** Latest surfaced notice (null after none; seq keys re-render of repeats). */
    notices: ObservableSnapshot<InputNotice | null>
    /** Hot plain-text reference lexicon for the decoration scan (plain-text-reference decision;
     *  see .agents/notes/implemented/architecture/2026-07-25-web-input-machine-and-slash-pipeline.md). */
    lexicon: ObservableSnapshot<ReadonlyMap<'/' | '@', readonly string[]>>
    /** Source name opened by the programmatic menu launcher, or null. */
    menuLauncher: ObservableSnapshot<string | null>
    /** Draft document descriptors and upload status. */
    documents: ObservableSnapshot<readonly ComposerDocument[]>
    /** Host permission catalog; `undefined` until the remote read settles or on a permission-less host. */
    permissionCatalog: ObservableSnapshot<PermissionCatalog | undefined>
    /** Current account eligibility combined with this Session's own connection generation. */
    permissionAvailability: ObservableSnapshot<PermissionAvailability>
  }
}

/**
 * Owner share of the two named composer control seats (plan / model): the
 * bar passes its disable state; the filling entry owns everything else.
 */
export interface InputControlOwnerProps {
  /** Session-removed lock (the bar's chrome disable state). */
  locked: boolean
  /** Whether the occupant renders its normal trigger or a section in the shared mobile sheet. */
  presentation?: 'trigger' | 'section'
  /** Section opened when a mobile trigger is activated. */
  settingsSection?: 'model' | 'reasoning' | 'permission'
  /** Shared mobile session-settings opener supplied by InputBar. */
  onOpenSettings?: (section: 'model' | 'reasoning' | 'permission') => void
}

/** Owner share of the context panel's marker and control entries. */
export interface ContextUsageOwnerProps {
  /** Estimated size of the next request, as shown in the panel header. */
  usedTokens: number
  /** Context capacity of the newest request route. */
  contextWindow: number
}

/** Full composer-bar props: standard kit & owner share & control-seat render share & injected share (hooks bound) & locale seat. */
export type ComposerBarProps =
  PropsRuntime<'conversation.composer.bar'>
  & PropsRenderSlots<
    'conversation.input.attachments' | 'conversation.input.placeholder' | 'conversation.input.plan' | 'conversation.input.model' | 'conversation.input.status'
    | 'conversation.context.marker' | 'conversation.context.control'
  >
  & InjectFace<ComposerBarInjected>
  & PropsLocale<'conversation'>

/**
 * Composer chain currency: what ConversationRoot dispatches at its
 * renderSlotChain site. The owner declares the currency only — never a
 * per-entry contract; takeover packages narrow it in their own selectors
 * (`interactions.find(i => i.kind === ...)`), so new takeover kinds register
 * with zero owner changes.
 */
export interface ComposerChainProps {
  /** Whether this pane may request automatic input focus. */
  active?: boolean
  interactions: readonly SessionPendingEntry[]
  /** Current conversation facts for feature-owned takeover selectors. */
  session: ConversationSnapshot | undefined
}

/** Presentation props supplied to the blank-session brand-mark occupant. */
export interface HeroBrandMarkOwnerProps {
  /** Requested square edge in pixels. */
  size: number
  /** Host CSS class for preserving the default hero mark color and hover motion. */
  className?: string | undefined
}

/**
 * Full conversation-slot component props: runtime & child-render (view ring
 * + composer chain/bar + input-region + hero picker slots) & store & injected
 * shares & the locale seat.
 */
/** Host-supplied input for one reusable Conversation content occurrence. */
export interface ConversationContentInputProps {
  /** DOM host for this Session's header in the desktop Workbench toolbar. */
  toolsHostId?: string | undefined
  /** Whether this pane supplies the visible shared tools, including a maximized pane. */
  toolsActive?: boolean | undefined
  /** Presentation variant: the resident/workbench panes are `main`; embedded hosts pass `embedded`. */
  variant?: 'main' | 'embedded'
  /** Optional root-owned navigation for the session header. */
  headerLeading?: ReactNode
  /** Whether the shell is using the compact phone presenter. */
  compact?: boolean
  /** Multiple panes use compact content controls even with a desktop header. */
  multiplePanes?: boolean
  /** Whether the pane owns focus and global input gestures. */
  active?: boolean
  /** Whether this pane is rendered inside the multi-session Workbench. */
  workbench?: boolean
  /** Live preparation intent: the frame shows no session surface and the
      composer seat edits `pendingIntent.text` while the Session is acquired.
      The provisional `sessionId` is not a Session yet, and an ambient
      committed Session must not leak its header, transcript, or takeovers. */
  pendingIntent?: ConversationIntent | undefined
  onIntentInput?: ((id: string, text: string) => void) | undefined
  onIntentRetry?: ((id: string) => void) | undefined
  onIntentHide?: (() => void) | undefined
}

/** Values passed from shared content to its occurrence-selected view position. */
export interface ConversationViewsInputProps {
  /** Whether the shell is using the compact phone presenter. */
  compact?: boolean
}

/** Width preset the layout menu can apply to the current pane set. */
export type WorkbenchLayoutPreset = 'equal' | 'lead' | 'trail' | 'tabbed'

/** Owner share for the root-level workbench toolbar. */
export interface ConversationWorkbenchToolbarOwnerProps {
  /** DOM id of the host for the selected Session's header tools. */
  toolsHostId?: string | undefined
  /** Show the selector in a desktop chat. An open workbench keeps its own toolbar at every width. */
  inline?: boolean
  /** Current viewport state, supplied as immutable render data. */
  viewport: ConversationViewportSnapshot
  /** Show tabs when the conversation container cannot fit parallel panes. */
  tabbed: boolean
  /** Preset matching the current arrangement; absent for a custom layout. */
  layout?: WorkbenchLayoutPreset | undefined
  /** Apply a width preset or switch to the single-pane tabbed presentation. Absent in inline mode. */
  onSelectLayout?: ((preset: WorkbenchLayoutPreset) => void) | undefined
}

/** Owner share for the empty workbench state. */
export interface ConversationWorkbenchEmptyOwnerProps {
  /** Current saved-layout verification state. */
  viewport: ConversationViewportSnapshot
}

/** Owner share for the sidebar workbench display-settings hole. */
export interface ConversationWorkbenchDisplayOwnerProps {
  /** Marker owner share for the workbench display-settings seat. */
  children?: never
}

/** Owner share for one workbench pane header. */
export interface ConversationWorkbenchPaneHeaderOwnerProps {
  /** Use a single identity row while Session tools occupy the shared toolbar. */
  condensed?: boolean | undefined
  /** Whether this pane has focus. */
  active: boolean
  /** Focus this pane. */
  onFocus: () => void
  /** Remove this pane from the workbench. */
  onClose: () => void
  /** Whether this pane occupies the entire workbench surface. */
  maximized: boolean
  /** Toggle temporary full-width presentation for this pane. */
  onMaximize: () => void
  /** Whether this pane is collapsed to its identity strip. */
  collapsed?: boolean
  /** Whether collapsing still leaves one expanded pane. */
  collapsible?: boolean
  /** Toggle the collapsed identity strip. */
  onToggleCollapse?: () => void
  /** Whether every other pane is collapsed behind this one. */
  solo?: boolean
  /** Collapse every other pane to focus this one, or restore them while solo. */
  onSolo?: () => void
}

/** Full props of the reusable Conversation Factory definition. */
export type ConversationContentProps = FactoryComponentPropsOf<'conversation.content'>

/** Full props of the Factory's caller-selectable Conversation view position. */
export type ConversationViewsProps = FactoryLocalComponentPropsOf<'conversation.content', 'views'>

/** Root viewport navigation and plugin-availability callbacks. */
export interface ConversationViewportInjected {
  onViewportFocus: (sessionId: SessionId) => void
  onViewportRemove: (sessionId: SessionId) => void
  onViewportRatios: (ratios: readonly number[]) => void
  /** Move one pane to an absolute index in the retained order. */
  onViewportReorder: (sessionId: SessionId, index: number) => void
  /** Park or restore one pane's surface as an identity strip. */
  onViewportCollapse: (sessionId: SessionId, collapsed: boolean) => void
  /** Collapse every pane except one, or restore all when soloed. */
  onViewportSolo: (sessionId: SessionId) => void
  onViewportMaximize: (sessionId: SessionId, maximized: boolean) => void
  onIntentInput: (id: string, text: string) => void
  onIntentRetry: (id: string) => void
  onIntentHide: () => void
  onRetryNodeDraft: (sessionId: SessionId) => void
  hooks: {
    viewportAvailable: ObservableSnapshot<boolean>
    conversationIntents: ObservableSnapshot<ConversationIntentsSnapshot>
    draftFailures: ObservableSnapshot<readonly { sessionId: SessionId; versionUnavailable: boolean }[]>
  }
}

/** Full props of the current-session or multi-pane conversation host. */
export type ConversationSlotProps =
  PropsRuntime<'main'> & PropsRenderSlots<
    'conversation.workbench.toolbar' | 'conversation.workbench.empty'
    | 'conversation.workbench.pane.header'
  >
  & PropsStore<ReturnType<typeof createConversationViewportStore>>
  & InjectFace<ConversationViewportInjected>
  & PropsRenderFactories
  & PropsLocale<'conversation'>

/** Full strict-session body props: per-session store, view ring, and draft mirror. */
export type ConversationSessionSlotProps =
  PropsRuntime<'conversation.session'>
  & PropsRenderSlots<'conversation.view'>
  & PropsStore<ChatStore>
  & InjectFace<ConversationSessionInjected>

/** Full strict-session header props: shared store, tabs/actions render shares, navigation, and locale. */
export type ConversationSessionHeaderSlotProps =
  PropsRuntime<'conversation.session.header'>
  & PropsRenderSlots<
    'conversation.session.header.lineage'
    | 'conversation.session.header.titleMeta'
    | 'conversation.session.header.actions'
    | 'conversation.session.header.utilities'
    | 'conversation.session.header.corner'
  >
  & PropsStore<ChatStore>
  & ConversationSessionHeaderInjected
  & PropsLocale<'conversation'>

/** The pending approval carrier the owner dispatches into the composer chain. */
export type ApprovalWait = PendingWait<'approval'>

/**
 * Approval domain face over the carrier (the ui-user-questions PendingQuestion
 * pattern): render identity and question material forwarded transparently;
 * answer owns the wire encoding — the ApprovalResponsePayload value shape
 * with the audit correlation the host reconciles — and turns a rejected
 * carrier receipt into a thrown error. Minted per carrier via useMemo.
 */
export class PendingApproval {
  /**
   * @param wait - the runtime carrier for one pending approval question.
   */
  constructor(private readonly wait: ApprovalWait) {}

  /** Opaque render identity (React key / one-shot latch remount axis), forwarded from the carrier. */
  get key(): string {
    return this.wait.key
  }

  /** The tool the question is about (headline fallback), forwarded from the carrier payload. */
  get toolName(): string {
    return this.wait.payload.toolName
  }

  /** The asker's human-readable WHY (headline when present), forwarded from the carrier payload. */
  get reason(): string | undefined {
    return this.wait.payload.reason
  }

  /** The asker's localized presentation copy; the audit `reason` stays unchanged. */
  get displayReason(): { readonly en: string; readonly [locale: string]: string } | undefined {
    return this.wait.payload.displayReason
  }

  /** The paired tool call's id when the ask names one (command-line lookup key), forwarded from the carrier payload. */
  get callId(): string | undefined {
    return this.wait.payload.callId
  }

  /**
   * Deliver the user's decision; a rejected carrier receipt throws. Panel
   * removal stays frame-driven: the broadcast `approval/resolved` settles the
   * wait and drops it from the pending list.
   * @param outcome - the only two client-answerable outcomes.
   */
  async answer(outcome: 'allowed-once' | 'rejected'): Promise<void> {
    const receipt = await this.wait.respond({
      ok: true,
      value: { sessionId: this.wait.sessionId, approvalId: this.wait.payload.approvalId, outcome },
    })
    if (!receipt.accepted) {
      throw new Error(`approval response rejected: ${receipt.reason}`)
    }
  }
}

/** Injected share of the approval takeover: the localized-copy resolver bound from the locale service. */
export interface ApprovalInjected {
  /**
   * Resolve one localized-text map to the active locale's copy.
   * @param reason - the asker's displayReason map (English required).
   * @returns the resolved prompt text.
   */
  resolveReason(reason: { readonly en: string; readonly [locale: string]: string }): string
}

/**
 * Full approval-composer props: the framework runtime share (chain currency +
 * session/global standard kit) plus the chain `matched` share — the entry's
 * selector result, already narrowed to the approval carrier — plus the
 * injected resolver seat and the standard locale seat; the paired command
 * line derives from useSession in-component.
 */
export type ApprovalComposerProps =
  PropsRuntime<'conversation.composer'> & { matched: ApprovalWait } & InjectFace<ApprovalInjected> & PropsLocale<'conversation'>

/** In-memory reader position resilient to transcript width reflow. */
export interface ChatScrollPosition {
  /** Stable rendered node/call identity nearest the visible reading edge. */
  readonly anchorKey: string
  /** Anchor top relative to the transcript scrollport when saved. */
  readonly anchorTop: number
  /** Approximate offset used before the semantic anchor is measured. */
  readonly scrollTop: number
}

/**
 * Injected share of the chat view entry: the two callbacks whose targets live
 * outside the view (layout orchestration; the session object layer).
 */
export interface ChatViewInjected {
  /** Append selected visible message text to the owning unsent draft if still editable. */
  quote?: (text: string) => boolean
  /** Address a local file preview to the Runtime and Session that own the transcript. */
  fileMediaAddress?: (url: string) => string | undefined
  /** Open an HTTP(S) link beside this Session; absent delegates preserve native navigation. */
  openExternalLink?: ((url: string) => void) | undefined
  /** Selection write + details panel opening in one gesture (store action + layout orchestration). */
  openDetails: (target: SelectionTarget) => void
  /**
   * Open a Session-authorized workspace preview at an optional line. Independent
   * loopback Hosts may fall back to their desktop application. Gateway Hosts
   * never open server-desktop paths. A refusal rejects with the reason shown
   * by the chat view and preserved for retry.
   */
  openFile: (path: string, options?: { line?: number }) => Promise<void>
  /** Observe the path against the same Session and runtime that own preview reads. */
  filePresence?: (path: string, cwd: string | undefined) => HostObservable<boolean>
  loadOlder: () => void
  /** Materialize older pages for a clipped or index-only turn before scrolling. Without it, readers can page manually. */
  loadHistoryUntil?: (targetSeq: number) => Promise<boolean>
  /** Resolve a session-authorized historical image for inline display. */
  loadImage: (attachment: ImageAttachmentRef) => Promise<string>
  /** Hand a call off to the trajectory view: write the one-shot inspect target and switch tabs. */
  inspectCall: (callId: ToolCallId) => void
  /**
   * Per-session scroll memory surviving view switches (in-memory, never
   * persisted): the view samples reader scrolls and restores on remount.
   * Subsequent reflow preserves the restored row until the reader moves or
   * navigates. A fresh page load keeps the open-jump-to-bottom default.
   */
  chatScroll: {
    /** Record a semantic reader position; null clears it when pinned. */
    save: (position: ChatScrollPosition | null) => void
    /** Last reader position, or null when pinned or never recorded. */
    read: () => ChatScrollPosition | null
  }
  /** Fork through the completed turn ending at the eligible message `seq`, then open the child. */
  forkAt: (seq: number) => void
  /**
   * Registrant hooks compartment: the renderer binds the pending cross-plugin
   * reveal request for this Session to useRevealTarget (absent source when no
   * viewport request exists — hook order stays constant).
   */
  hooks: {
    /** Latest unrevealed scroll request naming a session-log seq in this Session. */
    revealTarget: ObservableSnapshot<{ seq: number; nonce: number } | undefined>
  }
  /** Acknowledge the pending reveal request after the surface honors it. */
  ackReveal: () => void
  /** Live work-details presentation policy derived from the persisted transcriptView preference. */
  presentation: ObservableSnapshot<ChatPresentationPolicy>
  /**
   * Prose file-mention vocabulary for one closing message, from the optional
   * {@link ChatFileMentions} service (resolved lazily per call, so composing
   * the provider in or out takes effect live). Undefined when the service is
   * absent or the turn produced nothing worth linking.
   */
  fileMentions: (owner: TurnTailOwnerProps) => MarkdownFileMentions | undefined
}

/** Full chat-view component props: runtime & its Tool/command/tail render shares & store & injected & locale seat. */
export type ChatViewSlotProps =
  PropsRuntime<'conversation.view'>
  & PropsRenderSlots<'conversation.chat.node' | 'conversation.message.images' | 'conversation.chat.skill-preview'>
  & PropsStore<ChatStore> & InjectFace<ChatViewInjected> & PropsLocale<'conversation'>

/** Full props of the attachment plugin's composer entry. */
export type ComposerAttachmentsProps =
  PropsRuntime<'conversation.input.attachments'> & PropsLocale<'conversation'>

/** Full props of the attachment plugin's message-gallery entry. */
export type MessageImagesProps = PropsRuntime<'conversation.message.images'> & PropsLocale<'conversation'>

/**
 * Injected call reader and layout close action for explicitly addressed details.
 */
export interface DetailsInjected {
  /** Read a call independently of the visible chat window; authorization errors reject. */
  readCall: (callId: string, signal: AbortSignal) => Promise<ToolCallBlock | undefined>
  /** Session-authorized image loader backing the Tool output's image gallery. */
  loadImage: MessageImageLoader
  /** Close the details panel (layout geometry stays with ctx.layout). */
  closeDetails: () => void
}

/** Full details-slot props: addressed call, Tool output + image seats, read/close callbacks, and locale. */
export type DetailsSlotProps = PropsRuntime<'details'>
  & PropsRenderSlots<'conversation.details.tool' | 'conversation.details.images'>
  & DetailsInjected & PropsLocale<'conversation'>

/** Owner share common to the hero / New-Session Workspace pickers. */
export interface EmptyWorkspaceOwnerProps {
  open: boolean
  anchorRef?: RefObject<HTMLElement | null>
  /** Currently active workspace (renders a trailing check in the picker list). */
  selectedId?: WorkspaceId | undefined
  onPick: (workspaceId: WorkspaceId) => void
  onClose: () => void
}
