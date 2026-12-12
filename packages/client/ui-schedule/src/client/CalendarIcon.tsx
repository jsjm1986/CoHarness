/** Calendar glyph for the date row's picker trigger. */
import type { ReactNode } from 'react'
import { IconCalendarOutline14 } from '@deepseek-ai/dsh-client-ui-primitives'

/** Inputs of the calendar glyph, matching the product icon set's props. */
export interface CalendarIconProps {
  /** Extra class for layout placement; color rides currentColor. */
  readonly className?: string | undefined
}

/**
 * Render the shared 14px calendar glyph for the date picker trigger.
 * @param props - extra class for layout placement.
 * @returns the decorative glyph.
 */
export function IconCalendarOutlineRegular({ className }: CalendarIconProps): ReactNode {
  return <IconCalendarOutline14 className={className} aria-hidden="true" />
}
