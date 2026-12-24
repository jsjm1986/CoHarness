/** The General section: one column rendering feature-owned item contributions. */
import { downloadTextFile } from '@deepseek-ai/dsh-client-runtime/client'
import { Button, IconDownloadOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './GeneralSection.module.css'

/** Full component props: section owner share plus item render share and optional settings export. */
export type GeneralSectionComponentProps =
  PropsRuntime<'settings.section'>
  & PropsRenderSlots<'settings.general.item'>
  & Partial<PropsLocale<'settings'>>
  & { exportSettingsJson?: () => string | undefined }

/**
 * Render the General section content column.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the section element tree.
 */
export function GeneralSection({ renderSlot, exportSettingsJson, t }: GeneralSectionComponentProps) {
  const exported = exportSettingsJson?.()
  return (
    <div className={css.section}>
      {renderSlot('settings.general.item', {})}
      {exported !== undefined && t !== undefined && (
        <div className={css.export}>
          <Button
            variant="outline"
            size="sm"
            icon={<IconDownloadOutline16 size={14} />}
            onClick={() => { downloadTextFile(exported, 'coharness-settings.json', 'application/json; charset=utf-8') }}
          >
            {t('exportSettings')}
          </Button>
        </div>
      )}
    </div>
  )
}
