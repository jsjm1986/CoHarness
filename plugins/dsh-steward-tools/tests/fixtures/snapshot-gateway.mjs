/** External Gateway response fixture for the steward dry-run snapshot. */
export const name = 'steward-query-snapshot-gateway'

/**
 * Provide the external Gateway response for the dry-run snapshot.
 * @param ctx - plugin context receiving the Gateway service fixture.
 */
export function apply(ctx) {
  ctx.provide('executionAuthority', {
    capture: agent => ({ parentSessionId: agent.session.id, scopeId: 'snapshot-scope', unverifiedHistory: false }),
  })
  ctx.provide('gatewayRuntime', {
    request: async (path, init) => {
      const input = JSON.parse(init.body)
      if (path === '/internal/runtime/steward/diagnostics' && input.scopeId === 'snapshot-scope' && input.sessionId) {
        return Response.json({
          scope: 'local-node', checkedAt: '2026-12-28T02:05:00.000Z', adminPath: '/admin/computers/8f033107-bb42-4fb9-814c-37de30ae60b6/plugins', total: 2,
          overview: { spaces: 2, currentReports: 1, runtimeIssues: 1, pluginIssues: 1, restartNotices: 1 },
          rows: [{ kind: 'user', id: 1, runtimeId: 'bcc79688-53c6-437b-a493-08985e79acf9', label: 'Alice', steward: false, generation: 3,
            reportedAt: '2026-12-28T01:57:00.000Z', observed: 'stopped', stopReason: 'failed', savedRevision: '5',
            appliedRevision: '5', reportGeneration: 2, report: 'historical', failedEntries: 1, bundleErrors: 0, issue: 'runtime',
            allocation: 'possible', readyRecorded: false, profile: 'match',
            protection: { phase: 'paused', reason: 'process-exited' },
            launchFailure: { generation: 3, claimed: true, failedAt: '2026-12-28T02:03:00.000Z', lastCompleted: 'launcherReturned',
              readinessProbes: 0, reason: 'process-exited' } },
          { kind: 'project', id: 2, runtimeId: 'e14de221-16ca-42a6-a3a6-a52de573a8bb', steward: false, label: 'Reports',
            restartNotice: { target: 'charts', reason: 'no-hmr' },
            generation: 3, reportedAt: '2026-12-28T02:00:00.000Z', observed: 'ready', stopReason: null, savedRevision: '4',
            appliedRevision: '4', reportGeneration: 3, report: 'current', failedEntries: 1, bundleErrors: 0, issue: 'plugin',
            allocation: 'possible', readyRecorded: true, failedEntryExamples: ['export'], bundleErrorExamples: [] }],
          nextOffset: null,
        })
      }
      if (path !== '/internal/runtime/steward/query' || input.dryRun !== true || input.rowLimit !== 1) {
        throw new Error('Unexpected steward snapshot request')
      }
      return new Response(JSON.stringify({
        classification: 'write', dryRun: true, columns: ['QUERY PLAN'], rows: null,
        plan: [{ 'QUERY PLAN': 'Update on projects' }], rowCount: 2, truncated: true,
      }), { headers: { 'content-type': 'application/json' } })
    },
  })
}
