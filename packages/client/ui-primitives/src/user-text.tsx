/**
 * Display projection of reference forms in sent user text (bubble and queue
 * rows). The logged model text remains the single truth; this is presentation
 * only, and every part renders inline so a single-line message never breaks
 * across lines. Four decoration sources, by precedence: the wire session form
 * `@[label](dsh-session:...)` folds to its label; exact session labels
 * supplied by an adjacent recall decorate their bare `@label` mention; plain
 * `@name` word-boundary tokens decorate by shape alone; and a plain `/name`
 * token decorates only when the caller names it — a skill the host actually
 * loaded for that message (ui-chat reads the step's `skill-invocation`
 * injections) or the command a command-input bubble echoes — so `/123` or a
 * stray `/word` stays plain text. A `/name` token is whitespace-bounded like
 * the host skill gesture (`dsh-tool-skill`): it ends at whitespace or the
 * text end, so slash paths (`/nfs-hg/xxx`, `/plan.md`) and punctuation-glued
 * tokens (`/plan。`) stay plain even for a loaded name.
 */
import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import clsx from 'clsx'
import { CredentialScanner } from './credential-scanner.ts'
import { formatTables } from './format-tables.ts'
import { ReferenceIcon } from './ReferenceIcon.tsx'
import { SecretText, type SecretTextLabels } from './SecretText.tsx'
import css from './user-text.module.css'
import markdownCss from './markdown/MarkdownText.module.css'

/** The wire form a session chip serializes to; label is the display text. */
const SESSION_WIRE_RE = /@\[([^\]\n]+)\]\(dsh-session:[^)\s]+\)/gu

/** Shared credential scanner; `match` reuses its memo only while the same text is queried. */
const SECRET_SCANNER = new CredentialScanner(formatTables())

/**
 * Check whether showing sent text in a plain editor would expose a masked credential.
 * @param text - original user message.
 * @returns whether the message renderer masks any part of the text.
 */
export function hasMaskedCredential(text: string): boolean {
  let masked = false
  SECRET_SCANNER.scan(text, () => { masked = true })
  return masked
}

/** Display form of one recognized credential; the original characters never render. */
interface SecretDecoration {
  readonly start: number
  readonly end: number
  readonly raw: string
  readonly masked: string
}

/** Sentence punctuation a bare `@name` token may carry without being part of the reference. */
const TRAILING_PUNCTUATION_RE = /[.,;:!?，。；：！？]+$/u
const SESSION_LABEL_END_RE = /[.,;:!?，。；：！？]*(?:\s|\p{Script=Han}|$)/uy

interface DecorationRange {
  readonly start: number
  readonly end: number
  /** Matched source text (hover title). */
  readonly label: string
  readonly kind: 'session' | 'plain' | 'secret'
  /** Pre-resolved display text (wire folds); derived from label when absent. */
  readonly display?: string
}

/** A consumer can bind path discovery to its Session's current workspace and authorization. */
export const FileMentionContext = createContext<((path: string) => {
  getSnapshot(this: void): boolean
  subscribe(this: void, listener: () => void): () => void
}) | undefined>(undefined)

const unverified = { getSnapshot: () => true, subscribe: () => () => {} }

function FileMention({ path, raw, children }: { path: string; raw: string; children: ReactNode }) {
  const presence = useContext(FileMentionContext)
  const source = useMemo(() => presence?.(path) ?? unverified, [presence, path])
  const visible = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  return visible ? children : <span className={css.plainRun}>{raw}</span>
}

/** Optional navigation supplied by consumers that can preview references. */
export interface UserTextReferences {
  /** Open a file path decoded from an `@` mention. */
  openFile: (path: string) => void
  /** Open the source of a skill loaded for this message. */
  openSkill?: ((name: string) => void) | undefined
}

/**
 * Split one sent text into inline plain runs and reference chips.
 * @param text - the logged model text of the message or queue row.
 * @param sessionLabels - exact session mention labels associated by an adjacent recall.
 * @param slashNames - names a `/name` token may decorate as: the skills the
 * host loaded for this message, or the command a command bubble echoes
 * (unsent queue rows pass none).
 * @param slashKind - the chip kind those tokens render as.
 * @param references - optional file and skill preview actions; session and command tokens stay labels.
 * @param secretLabels - accessible names of the reveal control; without them credentials still mask but carry no toggle.
 * @returns inline nodes covering the whole text.
 */
export function projectUserText(
  text: string,
  sessionLabels: readonly string[],
  slashNames: readonly string[] = [],
  slashKind: 'skill' | 'command' = 'skill',
  references?: UserTextReferences,
  secretLabels?: SecretTextLabels,
): ReactNode {
  const secrets: SecretDecoration[] = []
  SECRET_SCANNER.scan(text, (secret) => {
    secrets.push({ start: secret.start, end: secret.end, raw: text.slice(secret.start, secret.end), masked: secret.data.masked })
  })
  const ranges: DecorationRange[] = []
  SESSION_WIRE_RE.lastIndex = 0
  let wire: RegExpExecArray | null
  while ((wire = SESSION_WIRE_RE.exec(text)) !== null) {
    ranges.push({
      start: wire.index,
      end: wire.index + wire[0].length,
      label: wire[0],
      kind: 'session',
      display: wire[1] as string, // non-optional capture in SESSION_WIRE_RE
    })
  }
  for (const rawLabel of [...new Set(sessionLabels)].sort((a, b) => b.length - a.length)) {
    const label = `@${rawLabel}`
    let start = text.indexOf(label)
    while (start >= 0) {
      const end = start + label.length
      SESSION_LABEL_END_RE.lastIndex = end
      if (SESSION_LABEL_END_RE.test(text)) ranges.push({ start, end, label, kind: 'session' })
      start = text.indexOf(label, end)
    }
  }
  // A `/` token ends at whitespace or the text end like the host skill
  // gesture; only `@` tokens shed sentence punctuation below.
  const re = /(^|\s)(\/[\w-]+(?=\s|$)|@"[^"\n]+"|@[^\s]+)/gu
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const tokenStart = m.index + (m[1] as string).length // (^|\s) captures '' at line start
    const rawLabel = m[2] as string // non-optional alternation capture
    const label = rawLabel.startsWith('@"')
      ? rawLabel
      : rawLabel.replace(TRAILING_PUNCTUATION_RE, '')
    if (label.length <= 1) continue
    if (label.startsWith('/') && !slashNames.includes(label.slice(1))) continue
    ranges.push({ start: tokenStart, end: tokenStart + label.length, label, kind: 'plain' })
  }
  for (const s of secrets) {
    ranges.push({ start: s.start, end: s.end, label: s.raw, kind: 'secret', display: s.masked })
  }
  // A credential outranks every other decoration at the same start, so no
  // token inside a secret range survives to draw the original characters.
  const rankOf = (range: DecorationRange): number => range.kind === 'secret' ? -1 : range.kind === 'session' ? 0 : 1
  ranges.sort((a, b) => a.start - b.start || rankOf(a) - rankOf(b) || b.end - a.end)
  const parts: ReactNode[] = []
  let cursor = 0
  const pushPlain = (from: number, to: number): void => {
    parts.push(<span key={`t${from}`} className={css.plainRun}>{text.slice(from, to)}</span>)
  }
  for (const range of ranges) {
    if (range.start < cursor) continue
    const { start: tokenStart, end, label, kind } = range
    if (tokenStart > cursor) pushPlain(cursor, tokenStart)
    if (kind === 'secret') {
      parts.push(
        <SecretText
          key={tokenStart}
          raw={label}
          masked={range.display ?? label}
          interactive={secretLabels !== undefined}
          labels={secretLabels ?? { reveal: '', hide: '' }}
        />,
      )
      cursor = end
      continue
    }
    const referenceKind = kind === 'session'
      ? 'session'
      : label.startsWith('@')
        ? label.replace(/^@"|"$/gu, '').endsWith('/') ? 'folder' : 'file'
        : undefined
    const displayLabel = range.display
      ?? (referenceKind === undefined
        ? label
        : referenceKind === 'session'
          ? label.slice(1)
          : label.slice(1).replace(/^"|"$/gu, '').split(/[\\/]/u).filter(Boolean).at(-1) ?? label.slice(1))
    const contents = <>
      {referenceKind !== undefined && (
        <ReferenceIcon kind={referenceKind} size={16} className={css.refIcon} />
      )}
      {displayLabel}
    </>
    const openSkill = references?.openSkill
    const open = references === undefined ? undefined
      : referenceKind === 'file'
        ? () => { references.openFile(label.slice(1).replace(/^"|"$/gu, '')) }
        : referenceKind === undefined && slashKind === 'skill' && openSkill !== undefined
          ? () => { openSkill(label.slice(1)) }
          : undefined
    const className = clsx(css.refChip, referenceKind === undefined && css.slashChip)
    const chip = open === undefined
      ? <span key={tokenStart} className={className} data-ref-chip={referenceKind ?? slashKind} title={label}>
        {contents}
      </span>
      : <button
        key={tokenStart}
        type="button"
        className={clsx(className, markdownCss.fileMention)}
        data-ref-chip={referenceKind ?? slashKind}
        title={label}
        onClick={(event) => {
          if (event.detail > 1 || (event.detail !== 0 && event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)) return
          open()
        }}
      >
        {contents}
      </button>
    parts.push(referenceKind === 'file' || referenceKind === 'folder'
      ? <FileMention key={tokenStart} path={label.slice(1).replace(/^"|"$/gu, '')} raw={text.slice(tokenStart, end)}>{chip}</FileMention>
      : chip)
    cursor = end
  }
  if (parts.length === 0) return <span className={css.plainRun}>{text}</span>
  if (cursor < text.length) pushPlain(cursor, text.length)
  return <>{parts}</>
}
