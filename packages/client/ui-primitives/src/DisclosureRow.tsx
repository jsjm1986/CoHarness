import { memo, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import { IconChevronDownOutline14, IconChevronUpOutline14 } from './icons/index.tsx'
import { TextShimmer } from './TextShimmer.tsx'
import css from './DisclosureRow.module.css'

/** Shared 24px disclosure chrome for compact flow rows. */
export interface DisclosureRowProps {
  icon: ReactNode
  title: string
  open: boolean
  expandable: boolean
  onToggle: () => void
  /** Animate the complete header while its owning operation is running. */
  running?: boolean | undefined
  /** Makes the complete title row the disclosure target. */
  expandOnRowClick?: boolean | undefined
  /** Replaces the collapsed icon with a chevron while the row is hovered. */
  previewChevron?: boolean | undefined
  /** Keeps `collapsedContent` inline while open. */
  keepContentWhenOpen?: boolean | undefined
  collapsedContent?: ReactNode
  /** Interactive control beside the disclosure, outside its accessible name and focus target. */
  headerAction?: ReactNode
  children?: ReactNode
  className?: string | undefined
  rowClassName?: string | undefined
  /** Sizing class for the header text area, beside the leading icon. */
  contentClassName?: string | undefined
  /** Layout class shared by the header text and its decorative copy. */
  contentLayoutClassName?: string | undefined
  leadingClassName?: string | undefined
  chevronClassName?: string | undefined
  titleClassName?: string | undefined
}

/**
 * Render one disclosure header and its controlled expanded content.
 * Shallow prop comparison requires stable callbacks and React nodes to skip unchanged renders.
 * @param props - Visual content, controlled state, and interaction policy.
 * @returns the disclosure row.
 */
export const DisclosureRow = memo(function DisclosureRow({
  icon,
  title,
  open,
  expandable,
  onToggle,
  running = false,
  expandOnRowClick = false,
  previewChevron = expandable,
  keepContentWhenOpen = false,
  collapsedContent,
  headerAction,
  children,
  className,
  rowClassName,
  contentClassName,
  contentLayoutClassName,
  leadingClassName,
  chevronClassName,
  titleClassName,
}: DisclosureRowProps) {
  const rowExpands = expandable && expandOnRowClick
  const toggleFromLeading = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    onToggle()
  }
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!rowExpands || event.target !== event.currentTarget || event.nativeEvent.isComposing
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    onToggle()
  }
  const collapsedLeading = previewChevron
    ? (
      <>
        <span className={css.iconIdle}>{icon}</span>
        <IconChevronDownOutline14 className={clsx(chevronClassName, css.chevronHover)} />
      </>
    )
    : icon
  const leading = open
    ? <IconChevronUpOutline14 className={chevronClassName} />
    : collapsedLeading

  const row = (
    <div
      className={clsx(css.row, rowClassName)}
      data-disclosure-row
      data-expandable={rowExpands || undefined}
      role={rowExpands ? 'button' : undefined}
      tabIndex={rowExpands ? 0 : undefined}
      aria-expanded={rowExpands ? open : undefined}
      onClick={rowExpands ? (event) => {
        const control = event.target instanceof Element ? event.target.closest('button, a, input, textarea, select, [role="button"]') : null
        if (control !== null && control !== event.currentTarget) return
        onToggle()
      } : undefined}
      onKeyDown={rowExpands ? toggleFromKeyboard : undefined}
    >
      {expandable && !rowExpands ? (
        <button
          type="button"
          className={clsx(css.leading, leadingClassName)}
          aria-expanded={open}
          aria-label={title}
          onClick={toggleFromLeading}
        >
          {leading}
        </button>
      ) : (
        <span className={clsx(css.leading, leadingClassName)}>
          {leading}
        </span>
      )}
      <span className={clsx(css.contentWrap, contentClassName)}>
        <span className={clsx(css.contentLine, contentLayoutClassName)}>
          {/* Only the title shimmers: the decorative copy duplicates its
              DOM, and collapsing the whole content column would duplicate
              every interactive summary fragment (file links, buttons). */}
          <TextShimmer className={clsx(css.title, titleClassName)} active={running}>{title}</TextShimmer>
          {(keepContentWhenOpen || !open) && collapsedContent}
        </span>
      </span>
    </div>
  )

  return (
    <div className={clsx(css.root, className)} data-open={open || undefined}>
      {headerAction == null ? row : (
        <div className={css.headerWithAction}>
          {row}
          {headerAction}
        </div>
      )}
      {open && children}
    </div>
  )
})
