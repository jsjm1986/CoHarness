/** Local Gateway Runtime session requests against disposable PostgreSQL fixtures. */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { NodeContentStore } from '../src/node-content-store.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { PostgresConversationStore } from '../src/postgres/conversation-repository.ts'
import { PostgresInstanceRepository } from '../src/postgres/instance-repository.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import { createRuntimeApiHandler } from '../src/runtime-api.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'

/**
 * Send a single authenticated request through the production Runtime handler.
 * @param context - disposable database, organization and node.
 * @param runtimeId - the fixture's private Runtime.
 * @param path - path relative to the Runtime Session API, including any query.
 * @param options - optional content volume, completion service and POST payload.
 * @returns the HTTP status and decoded response after the server closes.
 */
export async function sessionRuntimeHttp(
  context: PostgresRuntimeContext, runtimeId: RuntimeId, path: string,
  options: {
    content?: NodeContentStore
    push?: Parameters<typeof createRuntimeApiHandler>[0]['push']
    body?: object
  } = {},
): Promise<{ status: number; body: unknown }> {
  const token = randomUUID()
  const tokenHash = createHash('sha256').update(token).digest()
  await context.pool.query(`UPDATE harness.instances SET runtime_token_hash=$3,runtime_token_issued_at=now(),
    generation=1,desired_state='running',observed_state='ready' WHERE organization_id=$1 AND runtime_id=$2`,
  [context.organizationId, runtimeId, tokenHash])
  const handler = createRuntimeApiHandler({
    context, instances: new PostgresInstanceRepository(context, 47300),
    conversations: new PostgresConversationStore(context.pool, options.content),
    collaboration: new PostgresCollaborationService(context, undefined, options.content),
    principals: new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, context.organizationSlug, 60_000),
    governance: { resolveOrganizationCredential: async () => { throw new Error('No model provider in a Session fixture') } },
    ...(options.content === undefined ? {} : { nodeContent: options.content }),
    ...(options.push === undefined ? {} : { push: options.push }),
  })
  const server = createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = []
      for await (const part of req) parts.push(Buffer.from(part))
      const url = new URL(req.url!, 'http://127.0.0.1')
      if (!await handler(req, res, url.pathname, Buffer.concat(parts).toString('utf8'))) res.writeHead(404).end()
    })().catch((error: Error) => { res.destroy(error) })
  })
  try {
    await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Runtime HTTP listener unavailable')
    const response = await fetch(`http://127.0.0.1:${address.port}/internal/runtime/session/${path}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(options.body === undefined ? {} : { method: 'POST', body: JSON.stringify(options.body) }),
    })
    return { status: response.status, body: await response.json() }
  } finally {
    if (server.listening) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
  }
}
