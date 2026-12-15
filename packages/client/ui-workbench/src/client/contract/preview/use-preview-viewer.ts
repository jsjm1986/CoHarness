/** A mounted preview owns its selected viewer import independently of its authorized content read. */
import { createElement, lazy, useEffect, useMemo, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ComponentType, LazyExoticComponent } from 'react'

/**
 * Download the selected viewer alongside metadata and the authorized content read.
 * An import cannot be cancelled, but its completion mounts no content or Worker;
 * the caller renders the returned component only after its read succeeds.
 * @param load - stable loader for this preview's renderer, excluding all other document types.
 * @param ready - the selected preview is mounted and access has not been denied.
 * @param unavailable - message for a failed viewer download.
 * @param retry - label for retrying only this viewer download.
 * @returns a lazy viewer with a local retry action for import failures.
 */
export function usePreviewViewer<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  ready: boolean,
  unavailable: string,
  retry: string,
): LazyExoticComponent<ComponentType<P>> {
  const [attempt, setAttempt] = useState(0)
  const viewer = useMemo(() => {
    let pending: Promise<{ default: ComponentType<P> }> | undefined
    const read = () => pending ??= load()
    const Body = lazy(async () => {
      try {
        return await read()
      } catch {
        // A failed import belongs to this preview. Keep the shared file slot available.
        return { default: () => createElement('div', { role: 'alert' }, unavailable,
          createElement(Button, { type: 'button', size: 'sm', onClick: () => { setAttempt(value => value + 1) } }, retry)) }
      }
    })
    return { Body, preload: read }
  }, [load, attempt, unavailable, retry])
  useEffect(() => {
    if (!ready) return
    void viewer.preload().catch(() => {
      // The lazy viewer offers a retry if the authorized read succeeds.
    })
  }, [viewer, ready])
  return viewer.Body
}
