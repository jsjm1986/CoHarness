/** All GitLab requests here use an in-memory runner. No CLI installation or credentials are read. */
import { Context } from '@deepseek-ai/cordis'
import ForgeService from '@deepseek-ai/dsh-experimental-forge'
import type { ForgeWriteConfirmation, ForgeWriteRequest } from '@deepseek-ai/dsh-experimental-forge/types'
import { describe, expect, it, vi } from 'vitest'
import { GitLabApi } from '../src/api.ts'
import { gitLabConfirmation } from '../src/approval.ts'
import { Config } from '../src/index.ts'
import { GitLabProvider } from '../src/provider.ts'
import { fakeGlab, HOST, json, merge, mrPath, output } from './fixtures.ts'

const signal = new AbortController().signal
const user = { id: 21, username: 'alice' }
const limits = {
  maxOutputBytes: 8_000_000, maxReviewThreads: 1000, maxCommits: 250, statusBatchSize: 2, maxConcurrentRequests: 2,
  maxCachedVersionBytes: 1_000_000,
}

function fixture(confirm: ForgeWriteConfirmation, identity = () => json(user)) {
  const mock = fakeGlab(path => path === 'user' ? identity() : json({ id: 12 }))
  const accept = gitLabConfirmation(mock.run, [HOST], confirm)
  return { mock, provider: new GitLabProvider(mock.run, [HOST], limits, accept), api: new GitLabApi(mock.run, accept) }
}

describe('GitLab host and account restrictions', () => {
  it('requires an explicit nonempty host list without URL credentials or paths', async () => {
    for (const value of [{}, { hosts: [] }, { hosts: ['https://owner@host/path'] }]) {
      expect(await Config['~standard'].validate(value)).toHaveProperty('issues')
    }
    expect(await Config['~standard'].validate({ hosts: [HOST] })).toHaveProperty('value')
  })

  it('never invokes the CLI without approval support or for an unconfigured host', async () => {
    const confirm = vi.fn(async () => true)
    const { api, mock } = fixture(confirm)
    expect(await new GitLabApi(mock.run).write(HOST, ['-X', 'POST', 'test'], signal)).toMatchObject({ ok: false })
    expect(await api.write('other.test', ['-X', 'POST', 'test'], signal)).toMatchObject({ ok: false })
    expect(mock.calls).toEqual([])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('asks independently for two writes and shows the exact account, destination and body', async () => {
    const seen: ForgeWriteRequest[] = []
    const { mock, provider } = fixture(async (request) => { seen.push(request); return seen.length === 1 })
    expect(await provider.addComment(merge(8), 'first', signal)).toBeUndefined()
    expect(await provider.addComment(merge(9), 'second', signal)).toMatchObject({ code: 'failed' })
    expect(seen).toEqual(['first', 'second'].map((body, index) => ({
      host: HOST, account: 'alice', accountId: 21,
      args: ['-X', 'POST', `${mrPath(index + 8)}/notes`, '--input', '-', '-H', 'Content-Type: application/json'],
      body: JSON.stringify({ body }),
    })))
    expect(mock.calls.filter(call => call.args.includes('POST'))).toEqual([
      { args: ['api', '--hostname', HOST, ...seen[0]!.args], input: seen[0]!.body },
    ])
  })

  it('rechecks the authenticated identity after approval and refuses an account change', async () => {
    let actor = user
    const { mock, provider } = fixture(async () => { actor = { id: 27, username: 'bob' }; return true }, () => json(actor))
    expect(await provider.addComment(merge(8), 'text', signal)).toMatchObject({ code: 'failed' })
    expect(mock.calls.map(call => call.args.at(-1))).toEqual(['user', 'user'])
  })

  it('denies a missing identity before prompting', async () => {
    const confirm = vi.fn(async () => true)
    const { provider } = fixture(confirm, () => output('', 1, 'HTTP 401'))
    expect(await provider.addComment(merge(8), 'text', signal)).toMatchObject({ code: 'failed' })
    expect(confirm).not.toHaveBeenCalled()
  })

  it('shows no body on a bodyless request and cancels it if the account disappears after consent', async () => {
    let signedIn = true
    const { api, mock } = fixture(async (request) => {
      expect(request.body).toBeNull()
      signedIn = false
      return true
    }, () => signedIn ? json(user) : output('', 1, 'HTTP 401'))
    const reply = await api.write(HOST, ['-X', 'DELETE', mrPath(8) + '/notes/2'], signal)
    expect(reply).toMatchObject({ ok: false, failure: { code: 'failed' } })
    expect(mock.calls.map(call => call.args.at(-1))).toEqual(['user', 'user'])
  })

  it('cancels the pending decision if the caller or provider is withdrawn', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(ForgeService)
      const { mock, provider } = fixture((request, operation) => ctx.forge.confirmWrite(request, operation))
      const deny = await provider.addComment(merge(8), 'unattended', signal)
      expect(deny).toMatchObject({ code: 'failed' })
      const reached = Promise.withResolvers<true>()
      let replace!: () => void
      await ctx.plugin({ inject: ['forge'], apply(child: Context) {
        const handle = child.forge.register(provider)
        replace = () => { handle.replace(provider) }
      } })
      const done = ctx.forge.withWriteConfirmation(async (_request, operation) => {
        reached.resolve(true)
        return await new Promise<boolean>((resolve) => {
          operation.addEventListener('abort', () => { resolve(false) }, { once: true })
        })
      }, () => ctx.forge.addComment(merge(8), 'pending', signal))
      await reached.promise
      replace()
      await expect(done).rejects.toThrow(/replaced/)
      expect(mock.calls.every(call => call.args.at(-1) === 'user')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
