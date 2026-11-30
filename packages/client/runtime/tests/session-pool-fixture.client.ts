/** Session pool fixture with the same target Workspace mirrors as the browser runtime. */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ProjectUiPolicyRuntime } from '../src/client/project-policy.ts'
import type { ConversationRuntime } from '../src/client/sessions/conversation-assembler.ts'
import { SessionRuntimePool } from '../src/client/sessions/pool.ts'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import type { SessionRuntime } from '../src/client/sessions/service.ts'
import { WorkspaceManager } from '../src/client/workspaces/manager.ts'

/** Assemble a session pool with the fixture's transports. */
export function createTestSessionRuntimePool(
  ctx: Context,
  base: SessionRuntime,
  connection: ConnectionHandle,
  remote: SessionRemotes,
  conversation?: ConversationRuntime,
  timingPolicy?: ProjectUiPolicyRuntime,
): SessionRuntimePool {
  return new SessionRuntimePool(ctx, base, connection, remote,
    api => new WorkspaceManager(api), conversation, timingPolicy)
}
