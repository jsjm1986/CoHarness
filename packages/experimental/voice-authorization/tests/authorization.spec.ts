/** Host grants cannot outlive or escape the caller, Session, action, destination or provider. */
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { expect, it, onTestFinished, vi } from 'vitest'
import { VoiceGrants, voiceDestination, voiceHeaders, voiceReadiness, type VoiceOperation } from '../src/index.ts'

const scope: VoiceOperation = {
  purpose: 'read-reply', sessionId: 'session' as SessionId, messageId: 'reply', provider: 'tts', destination: 'https://speech.invalid',
}
const live = new AbortController().signal

function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const participant = { userId: 5, scope: { kind: 'project', projectId: 7 } }
  const access = new AbortController(), provider = new AbortController(), client = new AbortController()
  const authorize = vi.fn(async () => {})
  ctx.provide('collaboration', { capture: () => ({ participant, signal: access.signal, authorize }) } as never)
  const grants = new VoiceGrants(ctx)
  const stream = grants.issue(scope, provider.signal, client.signal)[Symbol.asyncIterator]()
  return { ctx, grants, stream, client, provider, access, authorize, participant }
}

it('binds a grant to the operation, principal and project, checking Session access again for each segment', async () => {
  const { ctx, grants, stream, client, authorize, participant } = fixture()
  const first = await stream.next()
  if (first.done) throw new Error('No approval')
  const claim = (change: Partial<VoiceOperation> = {}) => grants.claim(first.value, { ...scope, ...change }, '0', live)
  const project = participant.scope
  Object.assign(participant, { scope: { kind: 'personal' } })
  await expect(claim()).rejects.toThrow('approval required')
  participant.scope = project
  expect(authorize).toHaveBeenCalledWith(scope.sessionId, 'read')
  for (const change of [
    { sessionId: 'other' as SessionId }, { messageId: 'other' }, { provider: 'asr' },
    { purpose: 'send-recording' as const }, { destination: 'https://other.invalid' },
  ]) await expect(claim(change)).rejects.toThrow('approval required')
  participant.userId++
  await expect(claim()).rejects.toThrow('approval required')
  participant.userId--
  participant.scope.projectId++
  await expect(claim()).rejects.toThrow('approval required')
  participant.scope.projectId--
  await expect(new VoiceGrants(ctx).claim(first.value, scope, '0', live)).rejects.toThrow('approval required')
  authorize.mockRejectedValueOnce(new Error('access revoked'))
  await expect(claim()).rejects.toThrow('access revoked')
  const competing = await Promise.allSettled([claim(), claim()])
  expect(competing.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  await expect(claim()).rejects.toThrow('already used')
  client.abort()
  expect((await stream.next()).done).toBe(true)
  await expect(claim()).rejects.toThrow('approval required')
})

it.each(['client', 'provider', 'access', 'credential', 'controller'])('revokes an active request when its %s leaves', async (kind) => {
  const { ctx, grants, stream, client, provider, access } = fixture()
  const first = await stream.next()
  if (first.done) throw new Error('No approval')
  const pending = stream.next()
  const signal = await grants.claim(first.value, scope, '0', live)
  if (kind === 'credential') ctx.emit('credentials/reference-updated', credentialRef('TEST_CLOUD_KEY'))
  else if (kind === 'controller') await ctx.fiber.dispose()
  else if (kind === 'access') access.abort()
  else if (kind === 'provider') provider.abort()
  else client.abort()
  expect(signal.aborted).toBe(true)
  expect((await pending).done).toBe(true)
  await expect(grants.claim(first.value, scope, '1', live)).rejects.toThrow()
})

it('fails closed without the required collaboration provider', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('collaborationRequired', true)
  const stream = new VoiceGrants(ctx).issue(scope, live, live)[Symbol.asyncIterator]()
  await expect(stream.next()).rejects.toThrow('collaboration provider')
})

it('accepts a separate credential reference for a custom HTTPS deployment and refuses URL secrets', () => {
  expect(voiceDestination('https://deployment.invalid/asr', 'SPEECH_KEY')).toEqual({
    endpoint: 'https://deployment.invalid/asr', reference: 'SPEECH_KEY',
  })
  for (const endpoint of ['http://deployment.invalid', 'https://key@deployment.invalid', 'https://deployment.invalid/#x', 'https://deployment.invalid/?q=1']) {
    expect(() => voiceDestination(endpoint, 'SPEECH_KEY')).toThrow('HTTPS')
  }
  expect(() => voiceDestination('https://deployment.invalid', 'DEEPSEEK_API_KEY')).toThrow('separate')
})

it('keeps secrets and credential failures out of availability and discards a late credential after cancellation', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const resolve = vi.fn(async () => ({ value: 'test-secret' }))
  const describe = vi.fn(async () => ({ configured: true }))
  ctx.provide('credentials', { resolve, describe } as never)
  const target = voiceDestination('https://deployment.invalid/asr', 'SPEECH_KEY')
  expect(await voiceReadiness(ctx, target)).toEqual({ phase: 'ready' })
  describe.mockResolvedValueOnce({ configured: false })
  expect(await voiceReadiness(ctx, target)).toMatchObject({ phase: 'unavailable' })
  describe.mockRejectedValueOnce(new Error('test-secret'))
  expect(await voiceReadiness(ctx, target)).toEqual({ phase: 'failed', message: 'Cannot inspect the speech credential' })
  expect(resolve).not.toHaveBeenCalled()
  expect(await voiceHeaders(ctx, target, live)).toEqual({ authorization: 'Bearer test-secret' })
  resolve.mockRejectedValueOnce(new Error('test-secret'))
  expect(await voiceHeaders(ctx, target, live)).toBeUndefined()
  const stop = new AbortController()
  const pending = voiceHeaders(ctx, target, stop.signal)
  stop.abort(new Error('revoked'))
  await expect(pending).rejects.toThrow('revoked')
})
