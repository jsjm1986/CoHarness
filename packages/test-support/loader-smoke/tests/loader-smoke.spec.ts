import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const configPath = '/tmp/fixture.cordis.yml'
const tsconfigPath = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}.ts`, import.meta.url))
// macOS realpaths temp dirs into /private; TMPDIR may live under /var or /tmp.
const canonicalTempPath = (path: string): string => path.replace(/^\/private(?=\/(?:var|tmp)\/)/, '')

describe('runLoaderSmoke', () => {
  it('does not reintroduce credentials omitted from a caller-owned environment', async () => {
    const previous = process.env.LOADER_SMOKE_MARKER
    process.env.LOADER_SMOKE_MARKER = 'ambient-secret-fixture'
    try {
      for (const marker of [undefined, 'controlled-fixture']) {
        const result = await runLoaderSmoke({
          label: 'explicit environment fixture',
          tempDirPrefix: 'loader-smoke-env-',
          binScript: fixture('success'),
          libBinScript: fixture('success'),
          configPath,
          tsconfigPath,
          mode: 'lib',
          extendEnv: false,
          env: marker === undefined ? {} : { LOADER_SMOKE_MARKER: marker },
        })
        const output = JSON.parse(result.stdout) as { marker?: string; execArgv: string[] }
        expect(output.marker).toBe(marker)
        // lib mode launches plain `node <libBin>`, so the child reports no loader flags.
        expect(output.execArgv).toEqual([])
      }
    } finally {
      if (previous === undefined) delete process.env.LOADER_SMOKE_MARKER
      else process.env.LOADER_SMOKE_MARKER = previous
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('isolates the process, closes stdin, captures output, and removes the cwd', async () => {
    const result = await runLoaderSmoke({
      label: 'success fixture',
      tempDirPrefix: 'loader-smoke-success-',
      binScript: fixture('success'),
      configPath,
      tsconfigPath,
      mode: 'src',
      sourceImport: 'tsx/esm',
      env: { LOADER_SMOKE_MARKER: 'present' },
    })
    const output = JSON.parse(result.stdout) as {
      configPath: string
      args: string[]
      execArgv: string[]
      cwd: string
      dshHome: string
      agentsHome: string
      marker: string
      input: string
    }
    expect(output).toMatchObject({
      configPath,
      args: [configPath],
      execArgv: ['--import', import.meta.resolve('tsx/esm')],
      marker: 'present',
      input: '',
    })
    expect(canonicalTempPath(output.dshHome)).toBe(canonicalTempPath(join(output.cwd, '.dsh')))
    expect(canonicalTempPath(output.agentsHome)).toBe(canonicalTempPath(join(output.cwd, '.agents')))
    expect(result.stderr).toContain('fixture stderr')
    expect(existsSync(output.cwd)).toBe(false)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('passes an arbitrary bin argv and inspects world state before cleanup', async () => {
    let inspected = ''
    let marker = ''
    const result = await runLoaderSmoke({
      label: 'argv fixture',
      tempDirPrefix: 'loader-smoke-argv-',
      binScript: fixture('success'),
      libBinScript: fixture('success'),
      configPath,
      binArgs: ['--config', configPath, '--output-format', 'json', 'task with spaces'],
      tsconfigPath,
      prepare: cwd => writeFile(join(cwd, 'marker.txt'), 'prepared'),
      inspect: async (cwd) => {
        inspected = cwd
        marker = await readFile(join(cwd, 'marker.txt'), 'utf8')
      },
    })
    const output = JSON.parse(result.stdout) as { args: string[]; cwd: string }
    expect(output.args).toEqual(['--config', configPath, '--output-format', 'json', 'task with spaces'])
    expect(canonicalTempPath(inspected)).toBe(canonicalTempPath(output.cwd))
    expect(marker).toBe('prepared')
    expect(existsSync(inspected)).toBe(false)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('reuses a caller-provided cwd and leaves its world state in place', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-smoke-provided-'))
    try {
      let inspected = ''
      const result = await runLoaderSmoke({
        label: 'provided cwd fixture',
        cwd: dir,
        binScript: fixture('success'),
        libBinScript: fixture('success'),
        configPath,
        tsconfigPath,
        prepare: cwd => writeFile(join(cwd, 'prepared.txt'), 'kept'),
        inspect: async (cwd) => {
          inspected = cwd
          expect(await readFile(join(cwd, 'prepared.txt'), 'utf8')).toBe('kept')
        },
      })
      const output = JSON.parse(result.stdout) as { cwd: string }
      expect(canonicalTempPath(output.cwd)).toBe(canonicalTempPath(dir))
      expect(canonicalTempPath(inspected)).toBe(canonicalTempPath(dir))
      // The caller owns the directory, so the harness removes nothing.
      expect(existsSync(join(dir, 'prepared.txt'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('rejects a non-zero exit with captured diagnostics', async () => {
    await expect(runLoaderSmoke({
      label: 'failure fixture',
      tempDirPrefix: 'loader-smoke-fail-',
      binScript: fixture('fail'),
      libBinScript: fixture('fail'),
      configPath,
      tsconfigPath,
    })).rejects.toThrow('failure fixture exited 7 (expected 0). stdout:\n\nstderr:\nfixture failed')
  })

  it('accepts a declared expected failure exit and rejects any other outcome', async () => {
    // A scenario pinning a designed failure surface declares its exit code…
    const declared = await runLoaderSmoke({
      label: 'declared failure fixture',
      tempDirPrefix: 'loader-smoke-declared-fail-',
      binScript: fixture('fail'),
      libBinScript: fixture('fail'),
      configPath,
      tsconfigPath,
      expectedExitCode: 7,
    })
    expect(declared.stderr).toBe('fixture failed\n')

    // …and a run that succeeds instead still fails the smoke.
    await expect(runLoaderSmoke({
      label: 'unexpectedly clean fixture',
      tempDirPrefix: 'loader-smoke-clean-',
      binScript: fixture('success'),
      libBinScript: fixture('success'),
      configPath,
      tsconfigPath,
      expectedExitCode: 7,
    })).rejects.toThrow(/exited 0 \(expected 7\)/)
  })

  it('kills a process at its deadline and reports captured output', async () => {
    const failure = await runLoaderSmoke({
      label: 'hanging fixture',
      tempDirPrefix: 'loader-smoke-hang-',
      binScript: fixture('hang'),
      libBinScript: fixture('hang'),
      mode: 'lib',
      configPath,
      tsconfigPath,
      processTimeoutMs: 1_500,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const message = (failure as Error).message
    expect(message).toContain('hanging fixture did not exit within 1.5s.')
    expect(message).toContain('command: ')
    expect(message).toContain('signal: ')
    expect(message).toContain('fixture hanging')
  })
})
