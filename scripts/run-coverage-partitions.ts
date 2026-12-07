/** CLI entry for partitioned Vitest coverage. */
import { resolve } from 'node:path'
import {
  COVERAGE_ARTIFACTS_DIR_ENV,
  COVERAGE_MERGE_ONLY_ENV,
  COVERAGE_PARTITIONS_ENV,
  COVERAGE_SHARD_ENV,
  CoveragePartitionCoordinator,
  forwardedCoverageArgs,
  parseCoveragePartitionCount,
  parseCoverageShard,
} from './coverage-partitions.ts'

const partitions = parseCoveragePartitionCount(process.env[COVERAGE_PARTITIONS_ENV])
if (partitions === undefined) {
  throw new Error(`${COVERAGE_PARTITIONS_ENV} is required by partitioned coverage.`)
}
const shard = parseCoverageShard(process.env[COVERAGE_SHARD_ENV], partitions)
const mergeOnly = process.env[COVERAGE_MERGE_ONLY_ENV] === '1'
const artifactsDir = process.env[COVERAGE_ARTIFACTS_DIR_ENV] || undefined
const pnpmEntrypoint = process.env.npm_execpath
if (pnpmEntrypoint === undefined || pnpmEntrypoint === '') {
  throw new Error('partitioned coverage must be invoked through a pnpm package script.')
}

const coordinator = new CoveragePartitionCoordinator({
  root: resolve(import.meta.dirname, '..'),
  partitions,
  pnpmEntrypoint,
  vitestArgs: forwardedCoverageArgs(process.argv.slice(2)),
  ...(shard === undefined ? {} : { shard }),
  ...(mergeOnly ? { mergeOnly } : {}),
  ...(artifactsDir === undefined ? {} : { artifactsDir }),
})
process.exitCode = await coordinator.run()
