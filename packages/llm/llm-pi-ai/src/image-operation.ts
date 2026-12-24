/** Image generation bound to a prepared provider route. */
import type { Api, Model } from '@earendil-works/pi-ai'
import { prepareImageRequest } from '@deepseek-ai/dsh-image-generation'
import { LlmError, type LlmImageApi, type LlmOperationFactories } from '@deepseek-ai/dsh-llm'
import type { PiAiAdapterOptions } from './adapter.ts'
import type { ResolvedPiAiProviderProfile } from './config.ts'

/**
 * Bind an image request to the captured model endpoint and credential resolver.
 * @param profile - captured provider profile.
 * @param model - exact image model from the prepared generation.
 * @param baseURLs - endpoint candidates selected by the owning adapter, preferred first.
 * @param api - request format set on the model; absent chooses one from the endpoint and model.
 * @param resolveApiKey - credential resolver for that profile.
 * @returns the image operation of this route.
 */
export function piAiImageOperations(
  profile: ResolvedPiAiProviderProfile,
  model: Model<Api>,
  baseURLs: readonly string[],
  api: LlmImageApi | undefined,
  resolveApiKey: PiAiAdapterOptions['resolveApiKey'],
): LlmOperationFactories {
  return {
    'image-generation': (parameters, config) => {
      if (profile.apiKeyEnv === undefined && profile.api === undefined) {
        throw new LlmError('Image generation requires an explicit API-key reference or a configured route;'
          + ' provider-native login cannot be projected onto this request.', 'MODEL_OPERATION_AUTH_UNSUPPORTED')
      }
      const prepared = prepareImageRequest({
        baseURLs, model: config.model, protocol: model.api, ...api === undefined ? {} : { api },
      }, parameters)
      return {
        request: prepared.request,
        async run(options, observer) {
          const references = await prepared.loadReferences(options.signal)
          const credential = await resolveApiKey(config.provider, profile)
          const key = typeof credential === 'object' ? credential.value : credential
          const source = typeof credential === 'object' ? credential.source : undefined
          return observer.dispatch(() => prepared.run(
            references,
            { headers: new Headers({ ...model.headers, ...profile.headers }), ...key === undefined ? {} : { apiKey: key } },
            (usage) => { observer.usage(usage, source) },
            options.signal,
          ), source)
        },
      }
    },
  }
}
