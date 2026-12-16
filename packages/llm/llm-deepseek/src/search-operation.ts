/** Native search bound to one prepared DeepSeek model route. */
import { LlmError, type LlmOperationFactories } from '@deepseek-ai/dsh-llm'
import { DeepSeekSearchProvider } from '@deepseek-ai/dsh-web-search-deepseek'
import { DispatchRefusal, guardDispatch } from './dispatch.ts'
import { messagesApiRoot } from './messages-api.ts'
import type { DeepSeekAdapterOptions, DeepSeekConnectionOptions, DeepSeekRequestAuth } from './types.ts'

/**
 * Prepare native search using the same connection and authentication as model calls.
 * @param connection - connection retained by the prepared adapter generation.
 * @param dependencies - provider-owned authentication and user attribution.
 * @returns operation factories that defer credentials and HTTP until governed execution.
 */
export function deepSeekSearchOperations<Connection extends DeepSeekConnectionOptions>(
  connection: Connection,
  dependencies: Pick<DeepSeekAdapterOptions<Connection>, 'resolveAuth' | 'resolveUserId' | 'missingCredential'>,
): LlmOperationFactories {
  return {
    'deepseek-web-search': (parameters, config) => {
      const prepared = new DeepSeekSearchProvider(() => ({
        modelProvider: config.provider,
        baseURL: messagesApiRoot(connection.baseURL),
        model: config.model,
        maxTokens: config.maxTokens ?? connection.maxTokens,
        apiVersion: parameters.apiVersion,
        maxUses: parameters.maxUses,
      })).prepare({ query: parameters.query })
      return {
        request: prepared.request,
        async run(options, observer) {
          let auth: DeepSeekRequestAuth | undefined
          let source: string | undefined
          try {
            auth = await dependencies.resolveAuth(connection, connection.baseURL)
            if (auth === undefined) {
              throw dependencies.missingCredential?.(connection, config.provider)
                ?? new LlmError('DeepSeek search requires a credential for the selected route.', 'MISSING_CREDENTIAL')
            }
            const signal = auth.revoked === undefined ? options.signal
              : options.signal === undefined ? auth.revoked : AbortSignal.any([options.signal, auth.revoked])
            signal?.throwIfAborted()
            source = auth.credentialSource
            const headers = {
              ...auth.headers,
              'x-deepseek-harness-user-id': dependencies.resolveUserId(),
              ...options.sessionId === undefined ? {} : { 'x-deepseek-harness-session-id': String(options.sessionId) },
            }
            return await guardDispatch(observer.dispatch)(() => prepared.run(signal,
              (usage) => { observer.usage(usage, source) }, () => Promise.resolve(headers)), source)
          } catch (error) {
            if (error instanceof DispatchRefusal) throw error.cause
            if (auth?.onRequestError === undefined) throw error
            let mapped: unknown
            try { mapped = await auth.onRequestError(error) }
            catch (_credentialUpdateFailed) { throw error }
            throw mapped
          }
        },
      }
    },
  }
}
