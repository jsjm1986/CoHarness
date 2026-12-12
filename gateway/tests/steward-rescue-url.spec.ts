import { expect, it } from 'vitest'
import { parseStewardRescueUrls, stewardRescueUrl } from '../src/steward-rescue-url.ts'

const node = '10000000-0000-4000-8000-000000000001', other = '10000000-0000-4000-8000-000000000002'

it('normalizes explicit per-node discovery roots without issuing an access credential', () => {
  expect([...parseStewardRescueUrls(undefined)]).toEqual([])
  expect([...parseStewardRescueUrls(JSON.stringify({ [node]: 'https://RESCUE.example.test:443' }))]).toEqual([[node, { publicUrl: 'https://rescue.example.test/' }]])
})

it.each(['http://rescue.example.test/', 'javascript:alert(1)', 'data:text/html,rescue',
  'https://operator:password@rescue.example.test/', 'https://rescue.example.test/?token=not-a-discovery-value',
  'https://rescue.example.test/#token', 'https://rescue.example.test/nested/', '/relative', 'not a URL'])('rejects a non-root or credential-carrying discovery URL: %s', value => {
  expect(() => stewardRescueUrl(value)).toThrow()
})

it('admits direct and tunnel roots through the same node-discovery parser', () => {
  const entries = parseStewardRescueUrls(JSON.stringify({ [node]: { publicUrl: 'https://192.0.2.10:19099',
    fallbackUrl: 'https://TUNNEL.example.test:443/' } }))
  expect([...entries]).toEqual([[node, { publicUrl: 'https://192.0.2.10:19099/', fallbackUrl: 'https://tunnel.example.test/' }]])
  for (const fallbackUrl of ['http://tunnel.example.test/', 'https://tunnel.example.test/?token=secret', 'https://192.0.2.10:19099/']) {
    expect(() => parseStewardRescueUrls(JSON.stringify({ [node]: { publicUrl: 'https://192.0.2.10:19099/', fallbackUrl } }))).toThrow()
  }
  expect(() => parseStewardRescueUrls(JSON.stringify({ [node]: { publicUrl: 'https://192.0.2.10:19099/', fallbackUrl: 'https://tunnel.example.test/' },
    [other]: 'https://tunnel.example.test/' }))).toThrow('own HTTPS origin')
})

it('rejects ambiguous node identities and shared cookie origins', () => {
  expect(() => parseStewardRescueUrls(JSON.stringify({ invalid: 'https://rescue.example.test/' }))).toThrow()
  expect(() => parseStewardRescueUrls(JSON.stringify({ [node]: 'https://rescue.example.test/', [other]: 'https://rescue.example.test:443/' }))).toThrow('own HTTPS origin')
})

it('publishes a console on the primary rescue origin', () => {
  const entries = parseStewardRescueUrls(JSON.stringify({ [node]: {
    publicUrl: 'https://rescue.example.test/',
    consoleUrl: 'https://RESCUE.example.test:443/console/',
  } }))
  expect([...entries]).toEqual([[node, {
    publicUrl: 'https://rescue.example.test/', consoleUrl: 'https://rescue.example.test/console/',
  }]])
})

it.each(['/console/', 'http://rescue.example.test/console/', 'https://tunnel.example.test/console/',
  'https://operator:password@rescue.example.test/console/', 'https://rescue.example.test/',
  'https://rescue.example.test/console/?token=secret', 'https://rescue.example.test/console/#token',
])('rejects an invalid rescue console destination: %s', consoleUrl => {
  expect(() => parseStewardRescueUrls(JSON.stringify({ [node]: {
    publicUrl: 'https://rescue.example.test/', fallbackUrl: 'https://tunnel.example.test/', consoleUrl,
  } }))).toThrow()
})

it('uses the database UUID spelling and rejects duplicates across case variants', () => {
  const id = 'a0000000-0000-4000-8000-000000000001'
  const upper = id.toUpperCase()
  expect([...parseStewardRescueUrls(JSON.stringify({ [upper]: 'https://rescue.example.test/' }))].map(([key]) => key)).toEqual([id])
  expect(() => parseStewardRescueUrls(JSON.stringify({ [upper]: 'https://rescue.example.test/', [id]: 'https://other.example.test/' }))).toThrow('compute-node UUID')
})
