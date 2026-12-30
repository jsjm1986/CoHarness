/** Normal resource observations for disposable Gateway organizations. */
import assert from 'node:assert/strict'

/**
 * Capture the configured serving window before the first pressure sample.
 * @param pool - disposable Gateway database pool.
 * @param organizationId - fixture organization that owns the node.
 * @param budget - real node resource coordinator for the fixture.
 * @param parallelism - simulated host capacity in the scenario.
 * @returns a publisher bound to that window, including subsequent samples.
 */
export async function normalPressureReporter(pool, organizationId, budget, parallelism) {
  await budget.configure()
  const { rows: [serving] } = await pool.query(
    "SELECT maintenance_epoch FROM harness.cluster_control WHERE organization_id=$1 AND mode='serving'",
    [organizationId],
  )
  assert.ok(serving, 'the configured organization must be serving')
  const maintenanceEpoch = BigInt(serving.maintenance_epoch)
  return () => budget.observe({ capturedAt: performance.now(), maintenanceEpoch, cpu: 0, memory: 'normal', eventLoopMs: 0, parallelism })
}
