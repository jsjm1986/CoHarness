import { Context } from '@deepseek-ai/cordis'
import ForgeService, { type ForgeCommandRule } from '@deepseek-ai/dsh-experimental-forge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import { GLAB_COMMANDS } from '../src/commands.ts'
import * as glab from '../src/glab.ts'
import * as GitLab from '../src/index.ts'
import { HOST, app, fakeGlab, json, merge } from './fixtures.ts'

describe('GitLab provider composition', () => {
  let ctx: Context

  beforeEach(async () => {
    ctx = new Context()
    await ctx.plugin(ForgeService)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
  })

  it('replaces its permitted hosts in place and withdraws both commands and provider on unload', async () => {
    const rules = new Set<ForgeCommandRule>()
    ctx.provide('forgeCommands', {
      registerCommands(rule: ForgeCommandRule) {
        rules.add(rule)
        return () => { rules.delete(rule) }
      },
    })
    const mounted = await liveConfig(ctx, GitLab, { hosts: [HOST] })
    const remote = (host: string) => ctx.forge.repositoryFromRemote('git@' + host + ':group/sub/app.git')
    const replacement = 'another.example.test'
    expect([...rules]).toEqual([GLAB_COMMANDS])
    expect(remote(HOST)).toEqual(app)
    expect(remote(replacement)).toBeUndefined()
    await mounted.update({ hosts: [replacement] })
    expect(Object.is(mounted.entry.fiber, mounted.fiber)).toBe(true)
    expect(remote(HOST)).toBeUndefined()
    expect(remote(replacement)).toEqual({ ...app, host: replacement })
    await mounted.fiber.dispose()
    expect(remote(replacement)).toBeUndefined()
    expect(rules.size).toBe(0)
  })

  it('connects each provider write to the initiating action and denies a later unattended write', async () => {
    const cli = fakeGlab(path => path === 'user' ? json({ id: 21, username: 'alice' }) : json({ id: 8 }))
    vi.spyOn(glab, 'glabRunner').mockReturnValue(cli.run)
    await ctx.plugin(GitLab, { hosts: [HOST], glabCommand: 'fixture-only-no-glab' })
    const answer = vi.fn(async () => true)
    const add = () => ctx.forge.addComment(merge(8), 'comment', new AbortController().signal)
    await expect(ctx.forge.withWriteConfirmation(answer, add)).resolves.toBeUndefined()
    await expect(add()).resolves.toMatchObject({ code: 'failed' })
    expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ host: HOST, account: 'alice' }), expect.any(AbortSignal))
    expect(cli.calls.filter(call => call.args.includes('POST'))).toHaveLength(1)
  })

  it.each([
    ['glabCommand', '  '], ['timeoutMs', 1.5], ['timeoutMs', 0], ['timeoutMs', 2_147_483_648],
    ['maxOutputBytes', 0], ['maxReviewThreads', -1], ['maxCommits', 1.5], ['statusBatchSize', 0],
    ['maxConcurrentRequests', 0], ['maxCachedVersionBytes', 0],
  ] as const)('rejects invalid %s = %j before registration', async (key, value) => {
    await expect(ctx.plugin(GitLab, { hosts: [HOST], [key]: value })).rejects.toThrow('forge-gitlab: ' + key)
    expect(ctx.forge.viewerSources()).toEqual([])
  })
})
