/** Browser-safe identities for a single cloud voice action. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** One unpredictable capability, valid only while its approval stream stays open. */
export type VoiceGrant = Branded<'VoiceGrant'>
