/** An ignorable record on the child identifies the durable fork without extending the v7 header. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'

/** Record name under which a side conversation identifies its own fork. */
export type SidechatForkedRecordType = 'plugin:client-ui-sidechat/forked'

/**
 * The ids name the two endpoints. Descendants ignore the inherited record.
 */
export interface SidechatForkedRecord {
  readonly sourceId: SessionId
  readonly childId: SessionId
  readonly childCreatedAt: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** A side conversation forked from the Session carrying the record. */
    'plugin:client-ui-sidechat/forked': SidechatForkedRecord
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** True only on the originating side conversation, never on its ordinary forks. */
    sideConversation: boolean
  }
}
