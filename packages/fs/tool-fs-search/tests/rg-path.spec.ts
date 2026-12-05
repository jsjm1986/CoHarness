/**
 * Failure-path tests for the lazy packaged-ripgrep resolution. The success
 * path (the real `@vscode/ripgrep` module) is exercised throughout
 * tools.spec.ts; here the module is mocked to throw at evaluation, proving a
 * missing or corrupt platform package (`--omit=optional`, partial install)
 * surfaces as a per-call `SEARCH_FAILED` — not a composition-load failure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { resolveRgPath, runRipgrep } from '@deepseek-ai/dsh-tool-fs-search'

// Any access to the mocked module's surface throws — the shape a missing
// platform package produces at module evaluation.
vi.mock('@vscode/ripgrep', () => new Proxy({}, {
  get() {
    throw new Error('platform package @vscode/ripgrep-win32-x64 is not installed')
  },
}))

describe('lazy packaged-ripgrep resolution', () => {
  beforeEach(() => { vi.stubEnv('npm_config_arch', 'fixture-missing-arch') })
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([false, true])('reports binary resolution failure or cancellation (abort pending resolution: %s)', async (abort) => {
    const controller = new AbortController()
    const exec = { signal: controller.signal, name: 'glob', callId: ToolCallId('missing-platform-package') } as unknown as ToolExecution

    const search = runRipgrep(new Context(), exec, 'glob', () => ['--files'], 1_000_000, 3_000, 64 * 1024)
    if (abort) controller.abort()
    await expect(search).rejects.toMatchObject({ name: 'SearchError', code: abort ? 'SEARCH_ABORTED' : 'SEARCH_FAILED' })
  })

  it('preserves the module failure when its Windows fallback binary is missing', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    try {
      await expect(resolveRgPath()).rejects.toThrow(/platform package @vscode\/ripgrep-win32-x64/)
    } finally { Object.defineProperty(process, 'platform', platform) }
  })

  it('preserves the module failure when its POSIX fallback binary is missing', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    try {
      await expect(resolveRgPath()).rejects.toThrow(/platform package/)
    } finally { Object.defineProperty(process, 'platform', platform) }
  })

  it('retries resolution after the native artifact becomes resolvable', async () => {
    await expect(resolveRgPath()).rejects.toThrow(/platform package/)
    vi.stubEnv('npm_config_arch', undefined)
    const accepted = resolveRgPath()
    await expect(accepted).resolves.toMatch(/[\\/]bin[\\/]rg(?:\.exe)?$/u)
    expect(resolveRgPath()).toBe(accepted)
  })
})
