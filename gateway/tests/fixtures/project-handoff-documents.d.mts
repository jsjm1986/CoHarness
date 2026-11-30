/**
 * Render the authenticated project handoff for the assembled Web snapshot.
 * @param language - display language for the test account.
 * @param principalId - signed-in account ID.
 * @param original - authorized row, null for an inaccessible row, or omitted to load the project list.
 * @returns the production Gateway document.
 */
export declare function projectHandoffPage(language: 'en' | 'zh', principalId: number, original?: Record<string, unknown> | null): string

/**
 * Render the authenticated project's explicit restart page.
 * @param handoff - account, project, Runtime, and node assigned to this browser.
 * @returns the production Gateway document.
 */
export declare function stoppedProjectPage(handoff: { projectId: number; principalId: number; runtimeId: string; nodeId: string }): string
