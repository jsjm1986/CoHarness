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
 * @returns after application boot and the native push registration attempt.
 * @throws when application startup fails before it can report its own error.
 */
export async function startWebApp(container: HTMLElement, earlyRemoteFetch?: EarlyRemoteFetch): Promise<void> {
  await new AppWebEntry(container, undefined, earlyRemoteFetch).run()
  try {
    await setupNativePush()
  } catch (error) {
    // A registration failure leaves the mounted application available.
    console.error(error)
  }
}
