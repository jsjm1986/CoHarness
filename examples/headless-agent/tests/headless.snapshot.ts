import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  materializeProfilePatch,
  normalizeSessionLog,
  normalizeSessionSnapshot,
  normalizeSessionSnapshots,
  normalizeStdout,
  refreshFixtureReplacements,
  scrubModelRequestBulk,
  sessionFixtureNames,
  snapshotChildEnvironment,
  stabilizeRefreshLog,
  tokenizeSessionFixtureCwd,
  type HarvestedLog,
  type NormalizeContext,
} from '@deepseek-ai/dsh-session-snapshot'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import {
  decompressZstdFrame,
  scanZstdFrames,
} from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import { describe, expect, it } from 'vitest'

const snapshotsDir = join(dirname(fileURLToPath(import.meta.url)), 'snapshots')
// The advanced-toolchain Session corpus is owned by snapshots/session; this
// test renders the same recorded behavior through the headless stream-json
// interface, so it replays the corpus generation read-only and refreshes only
// its own stream-json oracle.
const advancedCorpusDir = join(snapshotsDir, '../../../../snapshots/session/advanced-toolchain')
const advancedScenarioDir = join(snapshotsDir, 'advanced-toolchain')
const advancedStreamExpected = join(advancedScenarioDir, 'stream-json.expected.jsonl')
const ptyScenarioDir = join(snapshotsDir, 'pty-tools')
const ptySessionFixture = join(ptyScenarioDir, `session.v${String(SESSION_FORMAT_VERSION)}.jsonl`)
const ptyStreamExpected = join(ptyScenarioDir, 'stream-json.expected.jsonl')
const ptyConfigPath = fileURLToPath(new URL('../pty.cordis.snapshot.yml', import.meta.url))
const goalScenarioDir = join(snapshotsDir, 'goal-tools')
const goalConfigPath = fileURLToPath(new URL('../goal.cordis.snapshot.yml', import.meta.url))
const retryScenarioDir = join(snapshotsDir, 'provider-retry')
const retryConfigPath = fileURLToPath(new URL('../retry.cordis.snapshot.yml', import.meta.url))
const malformedProviderScenarioDir = join(snapshotsDir, 'malformed-provider')
const malformedProviderConfigPath = fileURLToPath(new URL('../malformed-provider.cordis.snapshot.yml', import.meta.url))
const compactionScenarioDir = join(snapshotsDir, 'compaction-recovery')
const compactionSessionFixture = join(compactionScenarioDir, `session.v${String(SESSION_FORMAT_VERSION)}.jsonl`)
const compactionStreamExpected = join(compactionScenarioDir, 'stream-json.expected.jsonl')
const compactionConfigPath = fileURLToPath(new URL('../compaction.cordis.snapshot.yml', import.meta.url))
const credentialsScenarioDir = join(snapshotsDir, 'missing-credential')
const credentialsConfigPath = fileURLToPath(new URL('../credentials.cordis.snapshot.yml', import.meta.url))
const taggedThinkingScenarioDir = join(snapshotsDir, 'tagged-thinking')
const taggedThinkingStreamExpected = join(taggedThinkingScenarioDir, 'stream-json.expected.jsonl')
const taggedThinkingSessionExpected = join(taggedThinkingScenarioDir, 'session.expected.jsonl')
// Same keyless composition as the missing-credential scenario: the endpoint is
// never dialed either way, because a supplied-but-unusable key fails credential
// resolution exactly where an absent one does.
const invalidCredentialScenarioDir = join(snapshotsDir, 'invalid-credential')
const ralphScenarioDir = join(snapshotsDir, 'ralph-loop')
const ralphConfigPath = fileURLToPath(new URL('../ralph.cordis.snapshot.yml', import.meta.url))
const settlementScenarioDir = join(snapshotsDir, 'subagent-settlement')
const settlementConfigPath = fileURLToPath(new URL('../subagent-settlement.cordis.snapshot.yml', import.meta.url))
const teamConfigPath = fileURLToPath(new URL('../team.cordis.snapshot.yml', import.meta.url))
const startupFailureConfigPath = fileURLToPath(new URL('./fixtures/startup-activation-error/cordis.yml', import.meta.url))
const startupFailureExpected = join(snapshotsDir, 'startup-activation-error', 'stderr.expected.txt')
const binScript = fileURLToPath(new URL('./fixtures/headless-driver.ts', import.meta.url))
const dshBinScript = fileURLToPath(new URL('../../../apps/cli/src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const reasoningConfigPath = fileURLToPath(new URL('./fixtures/cli.cordis.yml', import.meta.url))
const deepseekDefaultsConfigPath = fileURLToPath(new URL('./fixtures/deepseek-defaults.cordis.yml', import.meta.url))
const taggedThinkingConfigPath = fileURLToPath(new URL('../tagged-thinking.cordis.snapshot.yml', import.meta.url))
const headlessOverlayPath = fileURLToPath(new URL('./fixtures/headless-profile.cordis.yml', import.meta.url))
const headlessSessionExpected = join(snapshotsDir, 'headless-profile', 'session.expected.jsonl')
const headlessFailureExpected = join(snapshotsDir, 'headless-profile', 'stderr.expected.txt')
const cliMockLlmPluginPath = fileURLToPath(new URL('./fixtures/cli-mock-llm.ts', import.meta.url))
const refreshing = process.env.DSH_SNAPSHOT === 'refresh'

interface JsonObject {
  [key: string]: unknown
}

/** Keep the cwd text priced by compaction independent of the platform's temporary-root length. */
async function compactionWorkspaceOptions(): Promise<{ tempDirParent: string; tempDirPrefix: string }> {
  const tempDirParent = await realpath(tmpdir())
  const prefix = 'headless-snapshot-compaction-recovery-'
  // mkdtemp appends six characters; JSON quoting is part of the runtime-context text.
  const unpaddedLength = JSON.stringify(join(tempDirParent, `${prefix}XXXXXX`)).length
  const paddingLength = 192 - unpaddedLength
  if (paddingLength < 0) throw new Error('compaction snapshot temporary root exceeds its fixed cwd text length')
  return { tempDirParent, tempDirPrefix: prefix + '-'.repeat(paddingLength) }
}

interface PersistedLog {
  readonly content: string
  readonly header: JsonObject
}

interface DeepSeekDefaultsServer {
  readonly url: string
  readonly requests: JsonObject[]
  readonly paths: string[]
  close(): Promise<void>
}

interface TaggedThinkingServer {
  readonly url: string
  readonly requests: JsonObject[]
  close(): Promise<void>
}

interface HtmlGatewayServer {
  readonly url: string
  readonly paths: string[]
  close(): Promise<undefined>
}

/** Serve one deterministic DeepSeek-compatible response while retaining its request body. */
async function deepseekDefaultsServer(options: { protocol?: 'messages' } = {}): Promise<DeepSeekDefaultsServer> {
  const requests: JsonObject[] = []
  const paths: string[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      requests.push(JSON.parse(body) as JsonObject)
      paths.push(request.url ?? '')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      // Keep-alive comments must span a longer silent window than the fixture's
      // streamIdleTimeoutMs so a missing watchdog reset still kills the stream,
      // while the wider per-comment gap tolerates loaded-host timer drift.
      let keepAlives = 6
      const write = (): void => {
        if (keepAlives-- > 0) {
          response.write(': keep-alive\n\n')
          setTimeout(write, 200)
          return
        }
        if (options.protocol === 'messages') {
          response.end([
            { type: 'message_start', message: { id: 'defaults-response', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'DEFAULTS_OK' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
          ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
          return
        }
        response.end([
          'data: {"choices":[{"delta":{"content":"DEFAULTS_OK"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
      }
      setTimeout(write, 60)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('DeepSeek defaults snapshot server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    paths,
    close: () => new Promise(resolve => server.close(() => { resolve() })),
  }
}

/** Serve one OpenAI-compatible response whose reasoning is ordinary content. */
async function taggedThinkingServer(): Promise<TaggedThinkingServer> {
  const requests: JsonObject[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      requests.push(JSON.parse(body) as JsonObject)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const events = [
        'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}',
        'data: {"choices":[{"delta":{"content":"<thinking>"}}]}',
        'data: {"choices":[{"delta":{"content":"plan</thinking>answer"}}]}',
        'data: {"choices":[{"delta":{"content":" <analysis>"}}]}',
        'data: {"choices":[{"delta":{"content":" is a literal tag."}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3}}',
        'data: [DONE]',
        '',
      ]
      let index = 0
      const write = (): void => {
        const event = events[index++]
        if (event === undefined) {
          response.end()
          return
        }
        response.write(`${event}\n\n`)
        setTimeout(write, 5)
      }
      write()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Tagged-thinking snapshot server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise(resolve => server.close(() => { resolve() })),
  }
}

/** Serve HTML at the root prefix and a valid SSE completion at its /v1 toggle. */
async function htmlGatewayServer(): Promise<HtmlGatewayServer> {
  const paths: string[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume()
    request.on('end', () => {
      paths.push(request.url ?? '')
      if ((request.url ?? '').startsWith('/v1/')) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end([
          'data: {"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{"content":"fallback-ok"},"index":0,"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<!doctype html><title>relay landing page</title>')
    })
  })
  await new Promise<undefined>(resolve => server.listen(0, '127.0.0.1', () => { resolve(undefined) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('HTML gateway snapshot server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    paths,
    close: () => new Promise(resolve => server.close(() => { resolve(undefined) })),
  }
}

function parseJsonl(content: string): JsonObject[] {
  return content.split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as JsonObject)
}

function contextFromLogs(contents: readonly string[]): NormalizeContext {
  const headers = contents.map(content => parseJsonl(content)[0])
  return {
    sessionIds: headers.flatMap(header => typeof header?.id === 'string' ? [header.id] : []),
    cwd: typeof headers[0]?.cwd === 'string' ? headers[0].cwd : '\0no-cwd\0',
  }
}

function normalizeHeadlessStream(rawStdout: string, cwd: string): string {
  const records = parseJsonl(rawStdout)
  if (records.length === 0) throw new Error('headless snapshot emitted no stream-json records')
  const final = records.at(-1)
  if (final?.type !== 'result') throw new Error('headless snapshot did not end with a result record')
  if (records.slice(0, -1).some(record => record.type !== 'session_event')) {
    throw new Error('headless snapshot emitted a non-event record before its result')
  }

  const sessionIds = [...new Set(records.flatMap(record => typeof record.sessionId === 'string' ? [record.sessionId] : []))]
  if (sessionIds.length !== 1) throw new Error(`headless snapshot streamed ${sessionIds.length} main session ids`)
  const context: NormalizeContext = { sessionIds, cwd }
  const events = records.slice(0, -1).map((record) => {
    if (record.event === null || typeof record.event !== 'object' || Array.isArray(record.event)) {
      throw new Error('headless snapshot emitted an invalid session event')
    }
    return record.event as JsonObject
  })
  const normalizedEvents = parseJsonl(scrubModelRequestBulk(normalizeSessionLog(
    `${events.map(event => JSON.stringify(event)).join('\n')}\n`,
    context,
  )))
  const normalizedRecords = records.map((record, index) => index < normalizedEvents.length
    ? { ...record, event: normalizedEvents[index] }
    : record)
  return normalizeStdout(`${normalizedRecords.map(record => JSON.stringify(record)).join('\n')}\n`, context)
}

/** Normalize the product `--json` projection: leading session, event rows, final text. */
function normalizeProjectedJsonStream(rawStdout: string, cwd: string): string {
  const records = parseJsonl(rawStdout)
  if (records.length === 0) throw new Error('headless --json snapshot emitted no records')
  const first = records[0]
  if (first?.type !== 'session' || typeof first.sessionId !== 'string') {
    throw new Error('headless --json snapshot did not open with a session record')
  }
  if (records.at(-1)?.type !== 'final') {
    throw new Error('headless --json snapshot did not end with a final record')
  }
  const context: NormalizeContext = { sessionIds: [first.sessionId], cwd }
  return normalizeStdout(`${records.map(record => JSON.stringify(record)).join('\n')}\n`, context)
}

/** Zero durable goal timestamps inside both metadata records and rendered XML JSON. */
function normalizeGoalTimestamps(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/("(?:createdAt|updatedAt|clearedAt)":)\d+/g, '$10')
  }
  if (Array.isArray(value)) return value.map(normalizeGoalTimestamps)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      ['createdAt', 'updatedAt', 'clearedAt'].includes(key) && typeof item === 'number'
        ? 0
        : normalizeGoalTimestamps(item),
    ]))
  }
  return value
}

/** Normalize the stream's durable goal timestamps after the shared scrubbers. */
function normalizeGoalStream(rawStdout: string, cwd: string): string {
  return parseJsonl(normalizeHeadlessStream(rawStdout, cwd))
    .map(record => JSON.stringify(normalizeGoalTimestamps(record)))
    .join('\n') + '\n'
}

async function scenarioPrompt(dir: string, label: string): Promise<string> {
  const input = JSON.parse(await readFile(join(dir, 'input.json'), 'utf8')) as {
    steps?: { op?: unknown; text?: unknown }[]
  }
  const prompt = input.steps?.find(step => step.op === 'prompt')?.text
  if (typeof prompt !== 'string') throw new Error(`${label} input has no prompt step`)
  return prompt
}

/** Extract the recorded request-header route from a corpus session fixture. */
function corpusRoute(fixture: string): { provider: string; model: string } {
  for (const record of parseJsonl(fixture)) {
    if (record.type !== 'request/header' || !isRecord(record.data)) continue
    const header = record.data.header
    if (!isRecord(header) || !isRecord(header.config)) continue
    const { provider, model } = header.config
    if (typeof provider === 'string' && typeof model === 'string') return { provider, model }
  }
  throw new Error('corpus fixture has no request/header route')
}

/** Derive the recorded user task from a corpus session's first splice. */
async function corpusPrompt(file: string, label: string): Promise<string> {
  for (const record of parseJsonl(await readFile(file, 'utf8'))) {
    if (record.type !== 'agent/inbox/spliced' || !isRecord(record.data)) continue
    const inserted = record.data.inserted
    if (!Array.isArray(inserted)) continue
    for (const message of inserted) {
      if (!isRecord(message) || !Array.isArray(message.content)) continue
      const text = (message.content as unknown[]).find(
        (block): block is JsonObject => isRecord(block) && block.type === 'text',
      )
      if (typeof text?.text === 'string') return text.text
    }
  }
  throw new Error(`${label} corpus fixture has no user prompt`)
}

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readPersistedLog(file: string): Promise<string> {
  const content = await readFile(file)
  if (!file.endsWith('.zstd')) return content.toString('utf8')
  const scan = scanZstdFrames(content)
  if (scan.tornStart !== undefined) throw new Error(`persisted snapshot log has a torn Zstandard frame: ${file}`)
  const decoded: Buffer[] = []
  for (const frame of scan.frames) {
    decoded.push(await decompressZstdFrame(content.subarray(frame.start, frame.end)))
  }
  return Buffer.concat(decoded).toString('utf8')
}

async function persistedLogs(cwd: string, root: string = join(cwd, '.sessions')): Promise<PersistedLog[]> {
  const files = (await readdir(root, { recursive: true }))
    .filter(file => file.endsWith('.jsonl') || file.endsWith('.jsonl.zstd'))
  return Promise.all(files.map(async (file) => {
    const content = await readPersistedLog(join(root, file))
    return { content, header: parseJsonl(content)[0] ?? {} }
  }))
}

/** Install the keyless product-CLI adapter into the temporary headless profile. */
async function prepareCliMockFixture(cwd: string): Promise<void> {
  const fixtureDir = join(cwd, '.dsh', 'profiles', 'headless', 'snapshot-fixtures')
  await mkdir(fixtureDir, { recursive: true })
  await Promise.all([
    copyFile(cliMockLlmPluginPath, join(fixtureDir, 'cli-mock-llm.ts')),
    writeFile(join(fixtureDir, 'package.json'), '{"type":"module"}\n'),
  ])
}

describe('headless stream-json snapshots', () => {
  it('runs one task through the product headless profile command', async () => {
    const task = 'Prove the product headless profile path with one real tool round trip.'
    const result = await runLoaderSmoke({
      label: 'product headless profile snapshot',
      tempDirPrefix: 'headless-snapshot-profile-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, task],
      tsconfigPath,
      env: {
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: prepareCliMockFixture,
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd, join(cwd, '.dsh', 'sessions'))
        expect(logs).toHaveLength(1)
        const actual = logs[0]
        if (actual === undefined) throw new Error('the headless profile did not persist its session')
        const context = contextFromLogs([actual.content])
        const session = normalizeSessionSnapshot(actual.content, context)
        if (refreshing) await writeFile(headlessSessionExpected, session)
        expect(session).toBe(await readFile(headlessSessionExpected, 'utf8'))
        expect(session).toContain(task)
        expect(session).toContain('CLI tool round trip complete: CLI_TOOL_ROUND_TRIP')
      },
    })

    expect(result.stdout).toBe('CLI tool round trip complete: CLI_TOOL_ROUND_TRIP\n')
    expect(result.stderr).toBe('')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('includes awaited Claude SessionStart context in the product headless first request', async () => {
    const overlay = fileURLToPath(new URL('./fixtures/headless-startup-hooks.cordis.yml', import.meta.url))
    const result = await runLoaderSmoke({
      label: 'headless Claude startup hook snapshot',
      tempDirPrefix: 'headless-snapshot-startup-hook-',
      binScript: dshBinScript,
      configPath: overlay,
      binArgs: ['--profile', 'headless', '--patch', overlay, 'Use startup guidance.'],
      tsconfigPath,
      env: {
        DSH_CLI_STARTUP_HOOK_CONFIG: './startup-hooks.json',
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: async (cwd) => {
        await prepareCliMockFixture(cwd)
        await writeFile(join(cwd, 'startup-hooks.json'), JSON.stringify({ hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'sleep 0.05; printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"STARTUP_HOOK_CONTEXT"}}\'' }] }],
        } }))
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd, join(cwd, '.dsh', 'sessions'))
        expect(logs).toHaveLength(1)
        expect(logs[0]!.content).toContain('STARTUP_HOOK_CONTEXT')
        expect(logs[0]!.content).toContain('hooks-claude-code')
      },
    })
    expect(result.stderr).toBe('')
    await expect(result.stdout).toMatchFileSnapshot(join(snapshotsDir, 'headless-profile', 'startup-hook.expected.txt'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it.each(['claude-code', 'codex'])('records a %s PreToolUse matcher deadline in the product headless profile', async (dialect) => {
    const overlay = fileURLToPath(new URL('./fixtures/headless-tool-matcher.cordis.yml', import.meta.url))
    const injectDeadline = new URL('./fixtures/force-hook-matcher-timeout.mjs', import.meta.url).href
    const result = await runLoaderSmoke({
      label: `headless ${dialect} matcher deadline snapshot`,
      tempDirPrefix: 'headless-snapshot-matcher-',
      binScript: dshBinScript,
      configPath: overlay,
      binArgs: ['--profile', 'headless', '--patch', overlay, 'Run the configured tool.'],
      tsconfigPath,
      env: {
        DSH_FIXTURE_HOOK_DIALECT: dialect,
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${injectDeadline}`].filter(Boolean).join(' '),
      },
      prepare: async (cwd) => {
        await prepareCliMockFixture(cwd)
        await writeFile(join(cwd, 'matcher-hooks.json'), JSON.stringify({ hooks: {
          PreToolUse: [{ matcher: '^bash$', hooks: [{ type: 'command', command: 'printf HOOK_SHOULD_NOT_RUN' }] }],
        } }))
      },
      inspect: async (cwd) => {
        const [log] = await persistedLogs(cwd, join(cwd, '.dsh', 'sessions'))
        if (log === undefined) throw new Error('the headless profile did not persist its Session')
        const audit = parseJsonl(log.content).filter(event => event.type === 'hook/invoked' || event.type === 'hook/result')
        expect(audit.map(event => event.type)).toEqual(['hook/invoked', 'hook/result'])
        const [invoked, ended] = audit.map(event => event.data as JsonObject)
        expect(invoked).toMatchObject({ dialect, point: 'PreToolUse', matcher: '^bash$' })
        expect(ended).toMatchObject({ point: 'PreToolUse', decision: 'matcher-timed-out' })
        expect(ended?.handlerId).toBe(invoked?.handlerId)
        expect(ended).not.toHaveProperty('exitCode')
      },
    })
    await expect(result.stdout).toMatchFileSnapshot(join(snapshotsDir, 'headless-profile', `matcher-timeout-${dialect}.expected.txt`))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('rejects publication without starting queued input through the product headless profile', async () => {
    const result = await runLoaderSmoke({
      label: 'product headless publication input snapshot',
      tempDirPrefix: 'headless-snapshot-publication-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, 'Unreachable task.'],
      tsconfigPath,
      expectedExitCode: 1,
      env: {
        DSH_CLI_PUBLICATION_FAILURE: '1',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: prepareCliMockFixture,
    })
    await expect(`${result.stdout}${result.stderr}`).toMatchFileSnapshot(join(snapshotsDir, 'headless-profile', 'publication-failure.expected.txt'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('prints a terminal model failure through the product headless profile command', async () => {
    const result = await runLoaderSmoke({
      label: 'product headless profile model failure snapshot',
      tempDirPrefix: 'headless-snapshot-profile-failure-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, 'Trigger the keyless model failure.'],
      tsconfigPath,
      expectedExitCode: 1,
      env: {
        DSH_CLI_MOCK_FAILURE: '1',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: prepareCliMockFixture,
    })

    expect(result.stdout).toBe('\n')
    await expect(result.stderr).toMatchFileSnapshot(headlessFailureExpected)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('prints the original Loader activation error through the assembled one-shot app', async () => {
    const result = await runLoaderSmoke({
      label: 'headless startup activation error snapshot',
      tempDirPrefix: 'headless-snapshot-startup-error-',
      binScript,
      libBinScript: binScript,
      configPath: startupFailureConfigPath,
      binArgs: [startupFailureConfigPath, 'unreachable task'],
      tsconfigPath,
      expectedExitCode: 1,
    })
    expect(result.stdout).toBe('')
    await expect(result.stderr).toMatchFileSnapshot(startupFailureExpected)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('retries a transient provider failure through the one-shot app', async () => {
    const prompt = await scenarioPrompt(retryScenarioDir, 'provider-retry')
    const streamExpected = join(retryScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'provider retry headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-provider-retry-',
      binScript,
      libBinScript: binScript,
      configPath: retryConfigPath,
      binArgs: [retryConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        const retries = records.filter(record => record.type === 'llm/retry')
        expect(retries).toHaveLength(1)
        expect(retries[0]?.data).toMatchObject({
          provider: 'deepseek-official',
          mode: 'normal',
          policyKey: '["normal",1,["RATE_LIMIT"],1,1,0]',
          retry: 1,
          maxRetries: 1,
          delayMs: 1,
          failure: { message: 'snapshot transient failure', code: 'RATE_LIMIT', status: 429 },
        })
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('diagnoses an HTML relay response through the pi-ai assembled app', async () => {
    const prompt = await scenarioPrompt(malformedProviderScenarioDir, 'malformed-provider')
    const streamExpected = join(malformedProviderScenarioDir, 'stream-json.expected.jsonl')
    const server = await htmlGatewayServer()
    let runCwd = ''
    try {
      const result = await runLoaderSmoke({
        label: 'malformed-provider headless stream-json snapshot',
        tempDirPrefix: 'headless-snapshot-malformed-provider-',
        binScript,
        libBinScript: binScript,
        configPath: malformedProviderConfigPath,
        binArgs: [malformedProviderConfigPath, prompt],
        tsconfigPath,
        env: {
          DSH_HTML_GATEWAY_BASE_URL: server.url,
          HTML_GATEWAY_KEY: 'snapshot-key',
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
        },
        prepare: (cwd) => { runCwd = cwd },
      })

      expect(result.stderr).toBe('')
      const normalized = normalizeHeadlessStream(result.stdout, runCwd)
      if (refreshing) await writeFile(streamExpected, normalized)
      expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
      expect(normalized).toContain('fallback-ok')
      expect(normalized).not.toContain('MALFORMED_RESPONSE')
      expect(normalized).not.toContain('"type":"llm/retry"')
      expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions'])
    } finally {
      await server.close()
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('recovers from context overflow through an assembled compaction', async () => {
    const prompt = await scenarioPrompt(compactionScenarioDir, 'compaction-recovery')
    let expectedSession = await readFile(compactionSessionFixture, 'utf8')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'compaction recovery headless stream-json snapshot',
      ...(await compactionWorkspaceOptions()),
      binScript,
      libBinScript: binScript,
      configPath: compactionConfigPath,
      binArgs: [compactionConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: compactionSessionFixture,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const actual = logs[0]
        if (actual === undefined) throw new Error('compaction snapshot did not persist its session')
        const records = parseJsonl(actual.content)
        const types = records.map(record => record.type)
        expect(types.filter(type => type === 'compaction/start')).toHaveLength(1)
        expect(types.filter(type => type === 'compaction/summary')).toHaveLength(1)
        expect(types.filter(type => type === 'compaction/end')).toHaveLength(1)
        const start = types.indexOf('compaction/start')
        const summary = types.indexOf('compaction/summary')
        const replacement = records.findIndex((record) => {
          if (record.type !== 'user/message') return false
          const surfaceOp = record.surfaceOp as JsonObject | undefined
          return surfaceOp?.op === 'replace'
        })
        const end = types.indexOf('compaction/end')
        expect(start).toBeLessThan(summary)
        expect(summary).toBeLessThan(replacement)
        expect(replacement).toBeLessThan(end)
        const summaryRecord = records[summary]
        const summaryData = summaryRecord?.data as JsonObject | undefined
        expect(summaryData?.shadowedSeqs).toEqual(expect.arrayContaining([expect.any(Number)]))
        const final = [...records].reverse().find(record => record.type === 'assistant/message')
        expect(JSON.stringify(final)).toContain('COMPACTION RECOVERED')

        const actualContext = contextFromLogs([actual.content])
        if (refreshing) {
          const harvested: HarvestedLog = {
            id: String(actual.header.id),
            createdAt: Number(actual.header.createdAt),
            content: actual.content,
          }
          const replacements = refreshFixtureReplacements([harvested], [expectedSession])
          expectedSession = tokenizeSessionFixtureCwd(
            stabilizeRefreshLog(actual.content, expectedSession, replacements, actualContext),
          )
          await writeFile(compactionSessionFixture, expectedSession)
        }
        const expectedContext = contextFromLogs([expectedSession])
        expect(normalizeSessionSnapshot(actual.content, actualContext))
          .toBe(normalizeSessionSnapshot(expectedSession, expectedContext))
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(compactionStreamExpected, normalized)
    expect(normalized).toBe(await readFile(compactionStreamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('logs actionable missing-credential guidance through the one-shot app', async () => {
    const streamExpected = join(credentialsScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'missing-credential headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-missing-credential-',
      binScript,
      libBinScript: binScript,
      configPath: credentialsConfigPath,
      binArgs: [credentialsConfigPath, 'say pong'],
      tsconfigPath,
      env: {
        // First-run posture: no key in the environment, none under ./.dsh.
        DEEPSEEK_API_KEY: '',
        DEEPSEEK_BASE_URL: '',
        DSH_PERMISSION_MODE: 'danger-full-access',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
    })

    // The failure reaches the caller through the stream, not stderr; the
    // recorded transcript below pins the guidance text itself, which names
    // both places a credential can come from and nothing else.
    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
    // The durable failure leads with the credential store — the path that
    // keeps the secret out of configuration files — then names the launching
    // environment, and stops there: configuration carries the reference, so
    // there is no literal-key escape hatch left to offer.
    expect(normalized).toContain(
      'store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it),',
    )
    expect(normalized).toContain('or export DEEPSEEK_API_KEY in the launching environment')
    expect(normalized).not.toContain('as a last resort')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('logs actionable invalid-credential guidance through the one-shot app', async () => {
    const streamExpected = join(invalidCredentialScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'invalid-credential headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-invalid-credential-',
      binScript,
      libBinScript: binScript,
      configPath: credentialsConfigPath,
      binArgs: [credentialsConfigPath, 'say pong'],
      tsconfigPath,
      env: {
        // A key that exists but no HTTP header can carry — the paste the
        // credential guard exists for: without it, `fetch` refuses to build
        // the header and the turn ends on a retried ByteString TypeError.
        DEEPSEEK_API_KEY: 'sk-\u{1F600}pasted-from-a-chat-window',
        DEEPSEEK_BASE_URL: '',
        DSH_PERMISSION_MODE: 'danger-full-access',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
    // The durable failure names the reference to correct and the writer that
    // usually owns it, and stays true in a composition that mounts no Models
    // page at all.
    expect(normalized).toContain('the API key resolved from DEEPSEEK_API_KEY contains characters')
    expect(normalized).toContain('the web Models page writes it')
    // Neither the key nor its transport-level symptom (the ByteString error)
    // may reach the user: the code point of one character is still the key.
    expect(normalized).not.toContain('pasted-from-a-chat-window')
    expect(normalized).not.toContain('ByteString')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('logs the model default and a dynamic next-step reasoning effort', async () => {
    const result = await runLoaderSmoke({
      label: 'reasoning effort headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-reasoning-effort-',
      binScript,
      libBinScript: binScript,
      configPath: reasoningConfigPath,
      binArgs: [reasoningConfigPath, 'prove dynamic reasoning effort'],
      tsconfigPath,
    })

    expect(result.stderr).toBe('')
    const headers = parseJsonl(result.stdout)
      .map(record => record.event)
      .filter((event): event is JsonObject => (
        event !== null
        && typeof event === 'object'
        && !Array.isArray(event)
        && 'type' in event
        && event.type === 'request/header'
      ))
      .map((event) => {
        const data = event.data as JsonObject
        return (data.header as JsonObject).config
      })
    expect(headers).toMatchInlineSnapshot(`
      [
        {
          "model": "cli-mock",
          "provider": "cli-mock",
          "reasoningEffort": "high",
        },
        {
          "model": "cli-mock",
          "provider": "cli-mock",
          "reasoningEffort": "off",
        },
      ]
    `)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('assembles tagged reasoning from ordinary OpenAI-compatible content', async () => {
    const server = await taggedThinkingServer()
    let runCwd = ''
    try {
      const result = await runLoaderSmoke({
        label: 'tagged-thinking headless stream-json snapshot',
        tempDirPrefix: 'headless-snapshot-tagged-thinking-',
        binScript,
        libBinScript: binScript,
        configPath: taggedThinkingConfigPath,
        binArgs: [taggedThinkingConfigPath, 'return the tagged answer'],
        tsconfigPath,
        env: {
          TAGGED_THINKING_KEY: 'snapshot-key',
          DSH_TAGGED_THINKING_BASE_URL: server.url,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
        },
        prepare: (cwd) => { runCwd = cwd },
        inspect: async (cwd) => {
          const logs = await persistedLogs(cwd)
          expect(logs).toHaveLength(1)
          const actual = logs[0]
          if (actual === undefined) throw new Error('tagged-thinking snapshot did not persist its session')
          const records = parseJsonl(actual.content)
          const assistants = records.filter(record => record.type === 'assistant/message')
          const final = assistants.at(-1)?.data as JsonObject | undefined
          const message = final?.message as JsonObject | undefined
          expect(message?.content).toEqual([
            { type: 'reasoning', text: 'plan' },
            { type: 'text', text: 'answer <analysis> is a literal tag.' },
          ])

          const context = contextFromLogs([actual.content])
          const session = normalizeSessionSnapshot(actual.content, context)
            .replaceAll(server.url, 'http://127.0.0.1:TAGGED_THINKING')
          if (refreshing) {
            await mkdir(taggedThinkingScenarioDir, { recursive: true })
            await writeFile(taggedThinkingSessionExpected, session)
          }
          expect(session).toBe(await readFile(taggedThinkingSessionExpected, 'utf8'))
        },
      })

      expect(result.stderr).toBe('')
      expect(server.requests).toHaveLength(1)
      expect(server.requests[0]).toMatchObject({ model: 'tagged-model', stream: true })
      const normalized = normalizeHeadlessStream(result.stdout, runCwd)
      if (refreshing) await writeFile(taggedThinkingStreamExpected, normalized)
      expect(normalized).toBe(await readFile(taggedThinkingStreamExpected, 'utf8'))
      expect(normalized).toContain('"type":"reasoning","text":"plan"')
      expect(normalized).toContain('"type":"text","text":"answer <analysis> is a literal tag."')
    } finally {
      await server.close()
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps provider comments alive and sends DeepSeek defaults through the one-shot app', async () => {
    const server = await deepseekDefaultsServer({ protocol: 'messages' })
    try {
      const result = await runLoaderSmoke({
        label: 'DeepSeek adapter defaults headless stream-json snapshot',
        tempDirPrefix: 'headless-snapshot-deepseek-defaults-',
        binScript,
        libBinScript: binScript,
        configPath: deepseekDefaultsConfigPath,
        binArgs: [
          deepseekDefaultsConfigPath,
          'return the deterministic response',
        ],
        tsconfigPath,
        env: {
          // Configuration carries only the reference; the key rides the
          // launching environment, which is the whole credential plane here.
          DEEPSEEK_API_KEY: 'snapshot-key',
          DSH_SNAPSHOT_BASE_URL: server.url,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
        },
      })

      expect(result.stderr).toBe('')
      expect(server.requests).toHaveLength(1)
      expect(server.paths).toEqual(['/v1/messages'])
      expect(server.requests[0]?.max_tokens).toBe(256_000)
      expect(server.requests[0]?.output_config).toEqual({ effort: 'low' })
      const header = (parseJsonl(result.stdout)
        .map(record => record.event)
        .find((event): event is JsonObject => (
          event !== null
          && typeof event === 'object'
          && !Array.isArray(event)
          && 'type' in event
          && event.type === 'request/header'
        ))?.data as JsonObject | undefined)?.header as JsonObject | undefined
      expect(header?.config).toMatchInlineSnapshot(`
        {
          "maxTokens": 256000,
          "model": "deepseek-v4-flash",
          "provider": "deepseek-official",
          "reasoningEffort": "low",
        }
      `)
      expect(header?.adapterDefaults).toEqual({
        maxTokens: true,
        reasoningEffort: true,
      })
    } finally {
      await server.close()
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays the advanced toolchain through the one-shot app', async () => {
    const fixtureNames = sessionFixtureNames(await readdir(advancedCorpusDir))
    expect(fixtureNames.length).toBe(3)
    const fixtureFiles = fixtureNames.map(name => join(advancedCorpusDir, name))
    const primaryFixture = await readFile(fixtureFiles[0] as string, 'utf8')
    const prompt = await corpusPrompt(fixtureFiles[0] as string, 'advanced-toolchain')
    const route = corpusRoute(primaryFixture)
    const expectedSessions = await Promise.all(fixtureFiles.map(file => readFile(file, 'utf8')))
    const patchRoot = '.snapshot-patches'
    const baseCompositionDir = join(advancedCorpusDir, '../text-turn')
    const compositionDir = advancedCorpusDir
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'advanced headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-advanced-',
      binScript: dshBinScript,
      sourceImport: 'tsx/esm',
      extendEnv: false,
      configPath: join(baseCompositionDir, 'cordis.yml'),
      binArgs: [
        '--profile', 'headless',
        '--patch', join(baseCompositionDir, 'cordis.yml'),
        '--patch', join(patchRoot, '1-cordis.snapshot.yml'),
        '--patch', join(advancedCorpusDir, '../text-turn/model.cordis.yml'),
        '--json', prompt,
      ],
      tsconfigPath,
      env: snapshotChildEnvironment('replay', {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_PROVIDER: route.provider,
        DSH_SNAPSHOT_MODEL: route.model,
        DSH_SNAPSHOT_FILE: fixtureFiles[0],
        DSH_SNAPSHOT_CHILD_FILES: fixtureFiles.slice(1).join(delimiter),
        DSH_TELEMETRY_DISABLED: '1',
        COHARNESS_HEADLESS_PROGRESS: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      }),
      prepare: async (cwd) => {
        runCwd = cwd
        await mkdir(join(cwd, patchRoot), { recursive: true })
        materializeProfilePatch(
          join(compositionDir, 'cordis.snapshot.yml'), cwd, 'headless', join(cwd, patchRoot), 1,
        )
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd, join(cwd, '.dsh', 'sessions'))
        expect(logs).toHaveLength(3)
        const parents = logs.filter(log => typeof log.header.parentSession !== 'string')
        expect(parents).toHaveLength(1)
        const parent = parents[0]
        if (parent === undefined) throw new Error('headless snapshot did not persist its main session')
        const children = logs.filter(log => typeof log.header.parentSession === 'string')
          .sort((left, right) => Number(left.header.createdAt) - Number(right.header.createdAt))
        const actualSessions = [parent, ...children]
        const actualContext = contextFromLogs(actualSessions.map(log => log.content))
        const expectedContext = contextFromLogs(expectedSessions)
        const actualNormalized = normalizeSessionSnapshots(
          actualSessions.map(log => log.content), actualContext)
        const expectedNormalized = normalizeSessionSnapshots(expectedSessions, expectedContext)
        for (const [index, actual] of actualNormalized.entries()) {
          const expected = expectedNormalized[index]
          if (expected === undefined) throw new Error(`headless snapshot has no fixture for persisted log ${index}`)
          expect(actual).toBe(expected)
        }
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeProjectedJsonStream(result.stdout, runCwd)
    if (refreshing) await writeFile(advancedStreamExpected, normalized)
    expect(normalized).toBe(await readFile(advancedStreamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it.each(['complete', 'commentary'])('renders %s external recovery through the headless app', async (scenario) => {
    const configPath = fileURLToPath(new URL('../external-recovery.cordis.snapshot.yml', import.meta.url))
    const result = await runLoaderSmoke({
      label: 'external recovery headless snapshot', tempDirPrefix: 'headless-external-recovery-',
      binScript, libBinScript: binScript, configPath, binArgs: [configPath, 'Recover the existing external request.'],
      tsconfigPath,
      env: { DSH_SNAPSHOT: 'external-recovery', EXTERNAL_RECOVERY_CASE: scenario },
    })
    const records = parseJsonl(result.stdout)
    const turnEnd = records.filter(row => row.type === 'session_event')
      .map(row => row.event as JsonObject).find(event => event.type === 'turn/end')
    const output = records.findLast(row => row.type === 'result')?.output
    const reason = (turnEnd?.data as JsonObject | undefined)?.reason
    expect({ output, reason, stderr: result.stderr }).toMatchSnapshot()
    expect(output).toBe(scenario === 'complete' ? 'EXTERNAL_TURN_RECOVERED' : '')
    if (scenario !== 'complete') expect(reason).toMatchObject({ kind: 'error' })
    expect(result.stdout).not.toContain('I have only started the operation.')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it.each(['selected', 'target-moved'])('renders %s external workspace execution through the headless app', async (scenario) => {
    let runCwd = ''
    const configPath = fileURLToPath(new URL('../external-workspace.cordis.snapshot.yml', import.meta.url))
    const result = await runLoaderSmoke({
      label: 'external workspace headless snapshot', tempDirPrefix: 'headless-external-workspace-',
      binScript, libBinScript: binScript, configPath, binArgs: [configPath, 'Report your execution workspace.'], tsconfigPath,
      prepare: async (cwd) => { runCwd = await realpath(cwd) },
      env: { DSH_SNAPSHOT: 'external-workspace', EXTERNAL_WORKSPACE_CASE: scenario },
    })
    const records = parseJsonl(result.stdout)
    const output = records.findLast(row => row.type === 'result')?.output
    const turnEnd = records.filter(row => row.type === 'session_event')
      .map(row => row.event as JsonObject).find(event => event.type === 'turn/end')
    const reason = (turnEnd?.data as JsonObject | undefined)?.reason
    if (scenario === 'selected') {
      const expectedCwd = join(runCwd, 'requested-member-workspace')
      expect(output).toBe(`${expectedCwd}\n${expectedCwd}`)
    } else {
      expect(output).toBe('')
      expect(reason).toMatchObject({ kind: 'error' })
    }
    const normalized = typeof output === 'string'
      ? output.replaceAll(join(runCwd, 'requested-member-workspace'), '<member-workspace>') : output
    expect({ output: normalized, reason, stderr: result.stderr }).toMatchSnapshot()
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('runs a keyless Agent Team with peer mail, dependent tasks, waiting, and Lead aggregation', async () => {
    let projection: unknown
    const result = await runLoaderSmoke({
      label: 'Agent Teams headless snapshot',
      tempDirPrefix: 'headless-snapshot-agent-team-',
      binScript,
      libBinScript: binScript,
      configPath: teamConfigPath,
      binArgs: [
        teamConfigPath,
        '请明确使用 Agent Teams，把调研和实现拆给两个 teammate，等待完成后汇总。',
      ],
      tsconfigPath,
      processTimeoutMs: 60_000,
      env: {
        DSH_SNAPSHOT: 'team',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        const parent = logs.find(log => typeof log.header.parentSession !== 'string')
        if (parent === undefined) throw new Error('Agent Teams snapshot did not persist its Lead')
        const rows = parseJsonl(parent.content)
        const catalogText = rows.filter(row => row.type === 'subagent/catalog')
          .map(row => JSON.stringify(row.data)).join('\n')
        const catalogNames = ['implementer', 'researcher'].filter(name => catalogText.includes(`"${name}"`))
        const tasks = rows.filter(row => row.type === 'team/task')
          .map(row => ((row.data as JsonObject).task as JsonObject))
        const latestTasks = Object.values(Object.fromEntries(tasks.map(task => [String(task.subject), task])))
        projection = {
          sessions: logs.length,
          modeEnabled: rows.some(row => row.type === 'team/mode' && (row.data as JsonObject).enabled === true),
          catalogNames: [...catalogNames].sort(),
          tasks: latestTasks.map(task => ({
            subject: task.subject,
            revision: task.revision,
            status: task.status,
          })).sort((left, right) => String(left.subject).localeCompare(String(right.subject))),
          peerMessages: logs.flatMap(log => parseJsonl(log.content))
            .filter(row => row.type === 'tool/call' && (row.data as JsonObject).name === 'send_message').length,
          checkedRoster: rows.some(row => row.type === 'tool/call'
            && (row.data as JsonObject).name === 'list_agents'),
        }
      },
    })
    expect(result.stderr).toBe('')
    expect(parseJsonl(result.stdout).at(-1)).toMatchObject({
      type: 'result',
      output: 'TEAM_WORKFLOW_OK: both teammates and dependent tasks completed.',
    })
    expect(projection).toMatchInlineSnapshot(`
      {
        "catalogNames": [
          "implementer",
          "researcher",
        ],
        "checkedRoster": true,
        "modeEnabled": true,
        "peerMessages": 2,
        "sessions": 3,
        "tasks": [
          {
            "revision": 3,
            "status": "completed",
            "subject": "Implementation",
          },
          {
            "revision": 3,
            "status": "completed",
            "subject": "Research",
          },
        ],
      }
    `)
  }, 75_000)

  it('replays persisted goal tools through the one-shot app', async () => {
    const prompt = await scenarioPrompt(goalScenarioDir, 'goal-tools')
    const streamExpected = join(goalScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'goal tools headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-goal-tools-',
      binScript,
      libBinScript: binScript,
      configPath: goalConfigPath,
      binArgs: [goalConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(goalScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(goalScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        const calls = records.filter(record => record.type === 'tool/call')
          .map(record => (record.data as JsonObject | undefined)?.name)
        expect(calls).toEqual(['update_goal', 'create_goal', 'get_goal'])
        const probeResult = records.find((record) => {
          if (record.type !== 'tool/result') return false
          const data = record.data as JsonObject | undefined
          const message = data?.message as JsonObject | undefined
          const source = message?.source as JsonObject | undefined
          return source?.callId === 'call_goal_probe'
        })
        const probeData = probeResult?.data as JsonObject | undefined
        const probeMessage = probeData?.message as JsonObject | undefined
        expect(probeMessage?.isError).toBe(true)
        expect((probeData?.error as JsonObject | undefined)?.code).toBe('GOAL_NOT_FOUND')
        const goalChanges = records.filter(record => record.type === 'goal/change')
        expect(goalChanges).toHaveLength(1)
        const data = goalChanges[0]?.data as JsonObject | undefined
        const goal = data?.goal as JsonObject | undefined
        expect(data?.operation).toBe('create')
        expect(goal).toMatchObject({
          objective: 'Finish the headless goal-tool snapshot proof',
          phase: 'active',
          maxGoalRounds: 7,
        })
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeGoalStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays two fresh Ralph rounds through the one-shot app', async () => {
    const prompt = await scenarioPrompt(ralphScenarioDir, 'ralph-loop')
    const streamExpected = join(ralphScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'Ralph loop headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-ralph-loop-',
      binScript,
      libBinScript: binScript,
      configPath: ralphConfigPath,
      binArgs: [ralphConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(ralphScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(ralphScenarioDir, 'replay.override.json'),
        DSH_SNAPSHOT_CHILD_FILES: [
          join(ralphScenarioDir, 'session.1.jsonl'),
          join(ralphScenarioDir, 'session.2.jsonl'),
        ].join(delimiter),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(3)
        const parent = logs.find(log => typeof log.header.parentSession !== 'string')
        if (parent === undefined) throw new Error('Ralph snapshot did not persist its parent session')
        const parentId = parent.header.id
        expect(typeof parentId).toBe('string')
        const children = logs.filter(log => typeof log.header.parentSession === 'string')
          .sort((left, right) => Number(left.header.createdAt) - Number(right.header.createdAt))
        expect(children).toHaveLength(2)
        expect(children.map(child => child.header.parentSession)).toEqual([parentId, parentId])
        expect(children.map(child => child.header.cwd)).toEqual([parent.header.cwd, parent.header.cwd])
        expect(parent.header.delegationDepth).toBe(0)
        expect(children.map(child => child.header.delegationDepth)).toEqual([1, 1])
        expect(children.map(child => child.header.seedLength)).toEqual([undefined, undefined])
        expect(new Set(children.map(child => child.header.id)).size).toBe(2)

        const parentRecords = parseJsonl(parent.content)
        const parentCalls = parentRecords.filter(record => record.type === 'tool/call')
        expect(parentCalls.map(record => (record.data as JsonObject | undefined)?.name)).toEqual(['ralph'])
        const parentResult = parentRecords.find(record => record.type === 'tool/result')
        const parentResultData = parentResult?.data as JsonObject | undefined
        const parentMessage = parentResultData?.message as JsonObject | undefined
        const parentContent = parentMessage?.content as JsonObject[] | undefined
        expect(parentMessage?.isError).toBe(false)
        expect(JSON.stringify(parentContent)).toContain('reported completion after 2 rounds')

        const childRecords = children.map(child => parseJsonl(child.content))
        const childPrompts = childRecords.map((records) => {
          const message = records.find(record => record.type === 'user/message')
          return JSON.stringify((message?.data as JsonObject | undefined)?.content)
        })
        expect(childPrompts[0]).toContain('Ralph round: 1 of 2.')
        expect(childPrompts[0]).toContain('(none — this is the first round)')
        expect(childPrompts[0]).not.toContain('ROUND_ONE_HANDOFF')
        expect(childPrompts[1]).toContain('Ralph round: 2 of 2.')
        expect(childPrompts[1]).toContain('ROUND_ONE_HANDOFF')
        for (const childPrompt of childPrompts) {
          expect(childPrompt).toContain('Prove two fresh Ralph rounds through the shipped headless app.')
          expect(childPrompt).not.toContain('Run a two-round fresh-agent Ralph loop')
        }
        for (const records of childRecords) {
          const calls = records.filter(record => record.type === 'tool/call')
          expect(calls.map(record => (record.data as JsonObject | undefined)?.name))
            .toEqual(['structured_output'])
        }
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('delivers a continuable child result without parent polling', async () => {
    const parentReplay = join(settlementScenarioDir, 'parent.replay.jsonl')
    const parentOverride = join(settlementScenarioDir, 'parent.override.json')
    const childReplay = join(settlementScenarioDir, 'child.replay.jsonl')
    const childExpected = join(settlementScenarioDir, 'child.expected.jsonl')
    const streamExpected = join(settlementScenarioDir, 'stream-json.expected.jsonl')
    const task = 'Start one continuable background subagent and answer from its completion notice. Do not call list_agents, send_message, job_output, or job_list.'
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'continuable settlement headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-subagent-settlement-',
      binScript,
      libBinScript: binScript,
      configPath: settlementConfigPath,
      binArgs: [settlementConfigPath, task],
      tsconfigPath,
      env: {
        // The override fully supplies the parent script; the child fixture
        // remains separate so replay binds it to the fresh child Session.
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: parentReplay,
        DSH_SNAPSHOT_OVERRIDE: parentOverride,
        DSH_SNAPSHOT_CHILD_FILES: childReplay,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(2)
        const parent = logs.find(log => typeof log.header.parentSession !== 'string')
        const child = logs.find(log => typeof log.header.parentSession === 'string')
        if (parent === undefined || child === undefined) throw new Error('missing persisted parent or child log')

        const parentRecords = parseJsonl(parent.content)
        const calls = parentRecords.filter(record => record.type === 'tool/call')
        expect(calls.map(record => (record.data as JsonObject | undefined)?.name)).toEqual(['subagent'])
        const callArguments = (calls[0]?.data as JsonObject | undefined)?.arguments
        if (typeof callArguments !== 'string') throw new Error('subagent call did not persist its arguments')
        expect(JSON.parse(callArguments)).not.toHaveProperty('run_in_background')

        const notices = parentRecords.flatMap((record) => {
          if (record.type !== 'agent/inbox/spliced') return []
          const inserted = (record.data as JsonObject | undefined)?.inserted
          if (!Array.isArray(inserted)) return []
          return (inserted as JsonObject[]).filter((message) => {
            const source = message.source as JsonObject | undefined
            return source?.kind === 'subagent-settled'
          })
        })
        expect(notices).toHaveLength(1)
        expect(JSON.stringify(notices[0])).toContain('CHILD_RESULT')

        const context = contextFromLogs([parent.content, child.content])
        const normalizedChild = normalizeSessionSnapshot(child.content, context)
        if (refreshing) await writeFile(childExpected, normalizedChild)
        expect(normalizedChild).toBe(await readFile(childExpected, 'utf8'))
        expect(normalizedChild).toContain('CHILD_RESULT')
        expect(normalizedChild).not.toContain('"name":"report"')
      },
    })

    expect(result.stderr).toBe('')
    const records = parseJsonl(result.stdout)
    expect(records.at(-1)).toMatchObject({
      type: 'result',
      output: 'PARENT_RECEIVED_CHILD_RESULT',
    })
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays persistent PTY tools through the one-shot app', async () => {
    const input = JSON.parse(await readFile(join(ptyScenarioDir, 'input.json'), 'utf8')) as {
      steps?: { op?: unknown; text?: unknown }[]
    }
    const prompt = input.steps?.find(step => step.op === 'prompt')?.text
    if (typeof prompt !== 'string') throw new Error('pty-tools input has no prompt step')
    let expectedSession = await readFile(ptySessionFixture, 'utf8')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'headless persistent PTY snapshot',
      tempDirPrefix: 'headless-snapshot-pty-',
      binScript,
      libBinScript: binScript,
      configPath: ptyConfigPath,
      binArgs: [ptyConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: ptySessionFixture,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const actual = logs[0]
        if (actual === undefined) throw new Error('headless PTY snapshot did not persist its session')
        const actualContext = contextFromLogs([actual.content])
        if (refreshing) {
          const harvested: HarvestedLog = {
            id: String(actual.header.id),
            createdAt: Number(actual.header.createdAt),
            content: actual.content,
          }
          const replacements = refreshFixtureReplacements([harvested], [expectedSession])
          expectedSession = tokenizeSessionFixtureCwd(
            stabilizeRefreshLog(actual.content, expectedSession, replacements, actualContext),
          )
          await writeFile(ptySessionFixture, expectedSession)
        }
        const expectedContext = contextFromLogs([expectedSession])
        expect(normalizeSessionSnapshot(actual.content, actualContext))
          .toBe(normalizeSessionSnapshot(expectedSession, expectedContext))
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(ptyStreamExpected, normalized)
    expect(normalized).toBe(await readFile(ptyStreamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
