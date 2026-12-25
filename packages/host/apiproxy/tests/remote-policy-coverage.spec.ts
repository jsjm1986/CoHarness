/** Every @Remote-exposed endpoint must be classified for project participants. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SERVICE_API } from '@deepseek-ai/dsh-cordis-host-runner/src/api-catalog.ts'
import { REMOTE_SESSION_POLICIES } from '../src/api/remote-session-routing.ts'
import {
  ADMIN_TERMINAL_ENDPOINTS,
  PROJECT_TYPERT_MANAGER_CONFIGURATION,
  PROJECT_TYPERT_PERSONAL_CONFIGURATION,
  PROJECT_TYPERT_PROCESS_WIDE_OPERATIONS,
  PROJECT_TYPERT_PROCESS_WIDE_READS,
  PROJECT_TYPERT_REGISTRY_AUTHORIZED,
  SHARE_TYPERT_WRITE_ENDPOINTS,
  USER_TERMINAL_ENDPOINTS,
} from '../src/api-proxy.ts'
import { type BoundService, remoteEndpoints } from './fixtures/remote-policy-endpoints.ts'

const SERVICE_NAMESPACE = /super\(ctx, '([^']+)'(?:,\s*\{\s*namespace:\s*'([^']+)'\s*\})?\s*\)/

/** Wire namespaces declared by TypertRemoteService bindings, keyed by catalog service key. */
function boundServices(root: string): Map<string, BoundService> {
  const services = new Map<string, BoundService>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'tests' || entry.name.startsWith('.')) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !entry.name.includes('.spec.')) {
        const source = readFileSync(path, 'utf8')
        for (const match of source.matchAll(new RegExp(SERVICE_NAMESPACE, 'g'))) {
          services.set(match[1]!, { namespace: match[2] ?? match[1]!, source })
        }
      }
    }
  }
  for (const plane of ['packages', 'apps']) walk(join(root, plane))
  return services
}

describe('remote endpoint policy coverage', () => {
  const classified = new Set<string>([
    ...Object.keys(REMOTE_SESSION_POLICIES),
    ...PROJECT_TYPERT_PROCESS_WIDE_READS,
    ...PROJECT_TYPERT_REGISTRY_AUTHORIZED,
    ...PROJECT_TYPERT_MANAGER_CONFIGURATION,
    ...PROJECT_TYPERT_PERSONAL_CONFIGURATION,
    ...PROJECT_TYPERT_PROCESS_WIDE_OPERATIONS,
    ...ADMIN_TERMINAL_ENDPOINTS,
    ...USER_TERMINAL_ENDPOINTS,
  ])

  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url))
  const bound = boundServices(repoRoot)
  const { endpoints, catalogSize } = remoteEndpoints(SERVICE_API, bound)

  it('discovers a non-empty Remote surface from the generated catalog', () => {
    expect(catalogSize).toBeGreaterThan(20)
  })

  it.each([...endpoints])(
    'classifies %s for project participants',
    (endpoint) => {
      expect(classified.has(endpoint), `${endpoint} has no project-scope policy`).toBe(true)
    },
  )

  it.each([...SHARE_TYPERT_WRITE_ENDPOINTS])('share write entry %s is a declared Session write', (endpoint) => {
    expect(endpoints.has(endpoint), `${endpoint} names no declared endpoint`).toBe(true)
    expect(REMOTE_SESSION_POLICIES[endpoint]?.action).toBe('write')
  })

  it.each([...classified])('policy entry %s resolves to a declared endpoint', (endpoint) => {
    expect(endpoints.has(endpoint), `policy entry ${endpoint} names no declared endpoint`).toBe(true)
  })
})
