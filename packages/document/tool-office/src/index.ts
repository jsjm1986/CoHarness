/** Compatibility entry for configurations that still use the office_* tool names. */
import type { Context } from '@deepseek-ai/cordis'
import { legacyOfficeConfig, registerDocumentTools, type Config as DocumentConfig } from '@deepseek-ai/dsh-tool-document'

export { inject } from '@deepseek-ai/dsh-tool-document'

/** Cordis plugin name retained for existing installations. */
export const name = 'tool-office'

/** Activation and rendering limits accepted by the original Office plugin. */
export type Config = DocumentConfig

/** Original activation defaults, including format-specific skills. */
export const Config: typeof legacyOfficeConfig = legacyOfficeConfig

/**
 * Register only the original Office tool names.
 * @param ctx - owning plugin scope.
 * @param config - validated activation and rendering limits.
 */
export function apply(ctx: Context, config: Config): void {
  registerDocumentTools(ctx, config, 'office')
}
