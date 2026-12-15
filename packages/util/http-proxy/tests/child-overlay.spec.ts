/** Child proxy overrides applied to synthetic parent variables. */
import { expect, it } from 'vitest'
import { childProxyOverlay } from '../src/install.ts'

it('clears an inherited Node flag when retaining another client’s proxy scheme', () => {
  const policy = { source: 'env', noProxy: '', httpProxy: 'http://proxy.example' } as const
  const inherited = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'socks4://proxy.example' }
  const child = { ...inherited, ...childProxyOverlay(policy, inherited) }
  expect(child.HTTPS_PROXY).toBe(inherited.HTTPS_PROXY)
  expect(child.NODE_USE_ENV_PROXY).toBeUndefined()
  expect(childProxyOverlay(policy, {}).NODE_USE_ENV_PROXY).toBe('1')
})
