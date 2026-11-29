/**
 * Deferred web application entry loaded in parallel with any early remote
 * bootstrap fetch initiated by `main.ts`.
 */
import { AppWebEntry, type EarlyRemoteFetch } from '@deepseek-ai/dsh-client-web/boot'
import { setupNativePush } from './native-push.ts'

/**
 * Boot the web application inside the mounted root container.
 * @param container - Root DOM element.
 * @param earlyRemoteFetch - Optional structured bootstrap request already started by `main.ts`.
 * @returns completion of application boot and native push registration.
 */
export async function startWebApp(container: HTMLElement, earlyRemoteFetch?: EarlyRemoteFetch): Promise<void> {
  await new AppWebEntry(container, undefined, earlyRemoteFetch).run()
  await setupNativePush()
}
