/** Gateway-owned documents served by the keyless assembled Web snapshot. */
export { projectHandoffPage } from '../../src/project-handoff-page.ts'
import { stoppedPage } from '../../src/html.ts'

/**
 * Render the authenticated project's explicit restart page.
 * @param handoff - account, project, Runtime, and node assigned to this browser.
 * @returns the production Gateway document used by the snapshot.
 */
export function stoppedProjectPage(handoff) {
  return stoppedPage({ kind: 'project', id: handoff.projectId, runtimeId: handoff.runtimeId }, 'en', handoff)
}
