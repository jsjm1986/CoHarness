/** Reading install specs and classifying pnpm failures: pure, table-driven. */

import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyInstallFailure, InvalidInstallSpecError, parseInstallSpec } from '@deepseek-ai/dsh-plugin-manager'
import { dependencySpec } from '../src/install-spec.ts'

describe('parseInstallSpec', () => {
  it('classifies named dependencies by the requested package source', () => {
    const registry = 'project-tools@npm:@acme/utilities@^1.2'
    expect(parseInstallSpec(registry)).toEqual({
      kind: 'registry', spec: registry, alias: 'project-tools', name: '@acme/utilities', range: '^1.2',
    })
    const archive = 'company-tools@https://packages.example.test/company-tools.tgz'
    expect(parseInstallSpec(archive)).toEqual({ kind: 'tarball', spec: archive, alias: 'company-tools', host: 'packages.example.test' })
  })
  it('reads registry names with an optional range, scoped or not', () => {
    expect(parseInstallSpec(' dsh-better-sidebar ')).toEqual({ kind: 'registry', spec: 'dsh-better-sidebar', name: 'dsh-better-sidebar' })
    expect(parseInstallSpec('@acme/dsh-tool@^1.2')).toEqual({ kind: 'registry', spec: '@acme/dsh-tool@^1.2', name: '@acme/dsh-tool', range: '^1.2' })
    expect(parseInstallSpec('pkg@latest')).toEqual({ kind: 'registry', spec: 'pkg@latest', name: 'pkg', range: 'latest' })
  })

  it('reads absolute paths, with or without a file: or link: prefix, and tarballs on disk', () => {
    expect(parseInstallSpec('/plugins/dsh-x')).toEqual({ kind: 'path', spec: '/plugins/dsh-x', path: '/plugins/dsh-x' })
    expect(parseInstallSpec('file:/plugins/dsh-x')).toEqual({ kind: 'path', spec: 'file:/plugins/dsh-x', path: '/plugins/dsh-x' })
    expect(parseInstallSpec('link:/plugins/dsh-x')).toEqual({ kind: 'path', spec: 'link:/plugins/dsh-x', path: '/plugins/dsh-x' })
    expect(parseInstallSpec('/packs/dsh-x-1.0.0.tgz')).toEqual({ kind: 'tarball', spec: '/packs/dsh-x-1.0.0.tgz', path: '/packs/dsh-x-1.0.0.tgz' })
  })

  it('reads git hosts and tarball URLs, naming the host the spec itself is fetched from', () => {
    const hosts: Record<string, string> = {
      'github:someone/dsh-plugin': 'github.com', 'gitlab:a/b#main': 'gitlab.com', 'bitbucket:a/b': 'bitbucket.org', 'gist:0123abcd': 'gist.github.com',
      'https://code.example.org:8443/org/group/private.git#v2': 'code.example.org:8443',
      'git+ssh://git@code.example.org:2222/org/group/private.git#v2': 'code.example.org:2222',
      'git@code.example.org:org/group/private.git': 'code.example.org',
      'git+ssh://git@github.com/a/b.git': 'github.com', 'git://host/a/b': 'host', 'git@github.com:a/b.git': 'github.com',
      'https://github.com/a/b': 'github.com', 'https://github.com/a/b.git#v1': 'github.com', 'git+https://Git.Example.com:8443/a/b.git': 'git.example.com:8443',
    }
    for (const [spec, host] of Object.entries(hosts)) {
      expect(parseInstallSpec(spec)).toEqual({ kind: 'git', spec, host })
    }
    expect(parseInstallSpec('https://cdn.example.com/x/y/z/dsh-x-1.0.0.tgz')).toEqual({ kind: 'tarball', spec: 'https://cdn.example.com/x/y/z/dsh-x-1.0.0.tgz', host: 'cdn.example.com' })
  })

  it.each(['org/repo', 'org/group/private'])('can inspect a saved Git query and revision for %s', (path) => {
    const url = `https://code.example.org/${path}.git?ref=v1#rev`
    const source = dependencySpec('dsh-plugin', url, '/profile')
    expect(parseInstallSpec(source)).toEqual({ kind: 'git', spec: url, host: 'code.example.org' })
  })

  it('refuses what neither the registry nor pnpm would take, naming why', () => {
    const refusal = (spec: string): string => {
      try {
        parseInstallSpec(spec)
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidInstallSpecError)
        const failure = error as InvalidInstallSpecError
        expect(failure.spec).toBe(spec.trim())
        expect(failure.message).toBe(`plugin-manager: ${failure.reason}: ${spec.trim()}`)
        return failure.reason
      }
      throw new Error(`${spec} was accepted`)
    }
    expect(refusal('https://bad host/pkg.tgz')).toBe('the package source URL is invalid')
    expect(refusal('git+https://bad host/team/pkg.git')).toBe('the package source URL is invalid')
    expect(refusal('   ')).toBe('the package spec must not be empty')
    expect(refusal('./dsh-x')).toBe('a local path must be absolute')
    expect(refusal('../dsh-x')).toBe('a local path must be absolute')
    expect(refusal('file:./dsh-x')).toBe('a local path must be absolute')
    expect(refusal('https://example.com/group/project/issues/1')).toBe('a URL must point at a git repository or a tarball')
    expect(refusal('https://example.com/not-a-package')).toBe('a URL must point at a git repository or a tarball')
    expect(refusal('Dsh-Upper')).toBe('not a package name the registry accepts')
    expect(refusal('.hidden')).toBe('not a package name the registry accepts')
    expect(refusal('has space')).toBe('not a package name the registry accepts')
    expect(refusal('a'.repeat(215))).toBe('not a package name the registry accepts')
    expect(refusal('pkg@')).toBe('a version after @ must not be empty')
    expect(() => parseInstallSpec('pkg@npm:alias@npm:other')).toThrow('a named source must specify one package source')
    expect(refusal('pkg@another@^1.2')).toBe('a registry alias must prefix its package name with npm:')
  })
})

describe('dependencySpec', () => {
  it('spells registry values as name@range and local directories as resolved file:/link: paths', () => {
    const dir = resolve('/profiles/main')
    expect(dependencySpec('dsh-x', '^1.2.3', dir)).toBe('dsh-x@^1.2.3')
    expect(dependencySpec('@acme/dsh-x', '2.0.0', dir)).toBe('@acme/dsh-x@2.0.0')
    expect(dependencySpec('dsh-x', 'file:../addons/dsh-x', dir)).toBe(`file:${resolve(dir, '../addons/dsh-x')}`)
    expect(dependencySpec('dsh-x', 'link:~/addons/dsh-x', dir)).toBe(`link:${resolve(homedir(), 'addons/dsh-x')}`)
  })

  it('keeps non-registry values as recorded, stripping credentials a git-over-HTTP URL carries', () => {
    const dir = resolve('/profiles/main')
    expect(dependencySpec('dsh-x', 'git+https://ci:secret@github.com/a/b.git', dir)).toBe('git+https://github.com/a/b.git')
    expect(dependencySpec('dsh-x', 'github:a/b#main', dir)).toBe('github:a/b#main')
    expect(dependencySpec('dsh-x', 'dsh-y@https://cdn.example.com/dsh-y-1.0.0.tgz', dir)).toBe('dsh-y@https://cdn.example.com/dsh-y-1.0.0.tgz')
  })

  it('spells the alias form when the installed manifest name differs from the dependency key', () => {
    const dir = resolve('/profiles/main')
    expect(dependencySpec('dsh-x', '^1.2.3', dir, 'dsh-y')).toBe('dsh-x@^1.2.3')
    expect(dependencySpec('dsh-x', 'file:../addons/dsh-y', dir, 'dsh-y')).toBe(`dsh-x@file:${resolve(dir, '../addons/dsh-y')}`)
  })
})

describe('classifyInstallFailure', () => {
  it.each([401, 403, 404])('leaves Git HTTP %s responses out of connection recovery', (status) => {
    expect(classifyInstallFailure({ log: `fatal: unable to access 'https://github.com/acme/private.git/': The requested URL returned error: ${String(status)}` })).toBe('unknown')
  })

  it('names the run\'s end before reading its output, then the most specific code in the output', () => {
    expect(classifyInstallFailure({ log: 'ENOSPC', timedOut: true })).toBe('timeout')
    expect(classifyInstallFailure({ log: '', cause: Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' }) })).toBe('pnpm-missing')
    expect(classifyInstallFailure({ log: 'ERR_PNPM_IGNORED_BUILDS  Ignored build scripts: node-pty' })).toBe('build-blocked')
    expect(classifyInstallFailure({ log: 'npm error code E404\nnpm error 404 Not Found - GET https://registry/x' })).toBe('not-found')
    expect(classifyInstallFailure({ log: 'ERR_PNPM_NO_MATCHING_VERSION  No matching version found for x@9' })).toBe('no-matching-version')
    expect(classifyInstallFailure({ log: 'npm error code ETARGET' })).toBe('no-matching-version')
    expect(classifyInstallFailure({ log: 'ENOSPC: no space left on device, write' })).toBe('disk-full')
    expect(classifyInstallFailure({ log: 'EACCES: permission denied, mkdir' })).toBe('permission')
    expect(classifyInstallFailure({ log: 'ERR_PNPM_TARBALL_INTEGRITY  Got sha512-...' })).toBe('integrity')
    expect(classifyInstallFailure({ log: 'ERR_PNPM_META_FETCH_FAIL  GET https://registry/x: request to https://registry/x failed, reason: getaddrinfo ENOTFOUND registry' })).toBe('network')
    expect(classifyInstallFailure({ log: 'ECONNRESET' })).toBe('network')
    expect(classifyInstallFailure({ log: 'ERR_PNPM_FETCH_502  GET https://registry/x: Bad Gateway' })).toBe('network')
    expect(classifyInstallFailure({ log: 'fatal: unable to access https://github.com/a/b/: Could not resolve host' })).toBe('network')
    // An offline cache miss is no registry's failure, so it is not one another registry could change.
    expect(classifyInstallFailure({ log: 'ERR_PNPM_NO_OFFLINE_META  Failed to resolve x@1 in package mirror' })).toBe('unknown')
    expect(classifyInstallFailure({ log: 'npm error code FETCH_ERROR\nnpm error errno FETCH_ERROR' })).toBe('network')
    expect(classifyInstallFailure({ log: 'exited with 1', cause: new Error('no code') })).toBe('unknown')
    expect(classifyInstallFailure({ log: '' })).toBe('unknown')
  })
})
