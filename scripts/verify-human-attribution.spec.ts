import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOW_COAUTHOR_LABEL,
  fetchPullRequestCommits,
  validateAttributionText,
  validateGitHubAccount,
  validateGitPerson,
  validatePullRequestAttribution,
  type PullRequestCommitRecord,
} from './verify-human-attribution.ts'

const scriptPath = resolve(import.meta.dirname, 'verify-human-attribution.ts')
const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function humanCommit(overrides: Partial<PullRequestCommitRecord> = {}): PullRequestCommitRecord {
  return {
    sha: '0123456789abcdef0123456789abcdef01234567',
    message: 'feat(core): add deterministic config validation\n\nValidates fields at load time.',
    gitAuthor: { name: 'Jane Developer', email: '153530524+jane@users.noreply.github.com' },
    gitCommitter: { name: 'GitHub', email: 'noreply@github.com' },
    githubAuthor: { login: 'jane', type: 'User' },
    githubCommitter: { login: 'web-flow', type: 'User' },
    ...overrides,
  }
}

describe('verify-human-attribution rules', () => {
  it('accepts human GitHub users, personal privacy noreply addresses, and GitHub web-flow committers', () => {
    expect(validateGitHubAccount({ login: 'jsjm1986', type: 'User' }, 'PR author')).toEqual([])
    expect(validateGitPerson({ name: 'jsjm', email: '153530524+jsjm1986@users.noreply.github.com' }, 'author', 'author')).toEqual([])
    expect(validateGitPerson({ name: 'Abbot Craig', email: 'abbot.craig@example.com' }, 'author', 'author')).toEqual([])
    expect(validateGitPerson({ name: 'Kai Tai', email: 'kai@example.org' }, 'author', 'author')).toEqual([])
    expect(validateGitPerson({ name: 'GitHub', email: 'noreply@github.com' }, 'committer', 'committer', { login: 'web-flow', type: 'User' })).toEqual([])
  })

  it('allows dependabot[bot] dependency PRs and commits including Signed-off-by', () => {
    const violations = validatePullRequestAttribution({
      number: 501,
      title: 'build(deps): bump koffi from 3.1.1 to 3.3.8',
      body: 'Bumps [koffi](https://github.com/Koromix/koffi) from 3.1.1 to 3.3.8.',
      labels: ['kind/dependency'],
      user: { login: 'dependabot[bot]', type: 'Bot' },
      commits: [{
        sha: '72195a2bf87ae80616e586f7307e0eca718996ce',
        message: 'build(deps): bump koffi from 3.1.1 to 3.3.8\n\nSigned-off-by: dependabot[bot] <support@github.com>\n',
        gitAuthor: { name: 'dependabot[bot]', email: '49699333+dependabot[bot]@users.noreply.github.com' },
        gitCommitter: { name: 'GitHub', email: 'noreply@github.com' },
        githubAuthor: { login: 'dependabot[bot]', type: 'Bot' },
        githubCommitter: { login: 'web-flow', type: 'User' },
      }],
    })
    expect(violations).toEqual([])
  })

  it('rejects any non-allowlisted Bot account without a vendor blacklist', () => {
    const violations = validatePullRequestAttribution({
      number: 502,
      title: 'fix: adjust layout',
      body: 'Clean summary.',
      labels: [],
      user: { login: 'future-coding-agent[bot]', type: 'Bot' },
      commits: [humanCommit({
        githubAuthor: { login: 'devin-ai-integration[bot]', type: 'Bot' },
        gitAuthor: { name: 'devin-ai-integration[bot]', email: '158243242+devin-ai-integration[bot]@users.noreply.github.com' },
      })],
    })
    expect(violations.map(v => v.rule)).toEqual(['account-type', 'account-type', 'identity-email'])
  })

  it('rejects third-party noreply and bot/agent service emails as authors or co-authors', () => {
    for (const email of [
      'noreply@anthropic.com',
      'no-reply@future-ai-vendor.dev',
      'noreply@github.com',
      'agent@example.com',
      'ai-agent@example.com',
      'coding-bot@example.com',
      'ai@example.com',
    ]) {
      const violations = validateGitPerson({ name: 'Tool', email }, 'author', 'author')
      expect(violations, email).toHaveLength(1)
      expect(violations[0]?.rule).toBe('identity-email')
    }
  })

  it('rejects Co-authored-by trailers by default in commits and PR bodies', () => {
    const violations = validatePullRequestAttribution({
      number: 503,
      title: 'feat: add check',
      body: 'Summary.\n\nCo-authored-by: Collaborator <collab@example.com>',
      labels: [],
      user: { login: 'jane', type: 'User' },
      commits: [humanCommit({
        message: 'feat: add check\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\n',
      })],
    })
    expect(violations).toHaveLength(2)
    expect(violations.every(v => v.rule === 'coauthor-trailer')).toBe(true)
  })

  it('permits verified human Co-authored-by trailers when allow-coauthor label is set, while still rejecting bot/noreply co-authors', () => {
    const allowed = validatePullRequestAttribution({
      number: 504,
      title: 'feat: pair implementation',
      body: 'Paired session.\n\nCo-authored-by: Bob Pair <bob@example.com>',
      labels: [ALLOW_COAUTHOR_LABEL],
      user: { login: 'jane', type: 'User' },
      commits: [humanCommit({
        message: 'feat: pair implementation\n\nCo-authored-by: Bob Pair <12345+bob@users.noreply.github.com>\n',
      })],
    })
    expect(allowed).toEqual([])

    const rejected = validatePullRequestAttribution({
      number: 505,
      title: 'feat: disguised bot coauthor',
      body: 'Summary.',
      labels: [ALLOW_COAUTHOR_LABEL],
      user: { login: 'jane', type: 'User' },
      commits: [humanCommit({
        message: 'feat: disguised\n\nCo-authored-by: Future AI <noreply@future-ai.com>\nCo-authored-by: unknown-bot[bot] <1+unknown-bot[bot]@users.noreply.github.com>\n',
      })],
    })
    expect(rejected).toHaveLength(2)
    expect(rejected.every(v => v.rule === 'identity-email')).toBe(true)
  })

  it('rejects generic tool promotion footers across commit messages, PR titles, and PR bodies', () => {
    for (const line of [
      '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
      'Generated with [Devin](https://app.devin.ai/sessions/123)',
      'Powered by [BrandNewAgent](https://brandnew.ai)',
      'Built with https://example.ai/agent',
      'Generated with Cursor',
      'Created by AI',
      '- *Generated with [AnyTool](https://anytool.dev)*',
      '[![Generated with Tool](https://img.shields.io/badge/a-b)](https://tool.dev)',
      '由某智能体自动生成',
    ]) {
      const violations = validateAttributionText(line, 'test')
      expect(violations, line).toHaveLength(1)
      expect(violations[0]?.rule).toBe('promotion-footer')
    }
  })

  it('does not false-positive on technical prose, script mentions, or fenced code blocks in PR bodies', () => {
    const body = [
      '## Summary',
      '',
      'Generated by scripts/gen-config-catalog.ts after adding the new Config field.',
      'Created by the migration runner when the ledger is empty.',
      '由 scripts/gen-config-catalog.ts 自动生成。',
      '',
      '```text',
      'Co-Authored-By: Example Bot <noreply@example.ai>',
      '🤖 Generated with [ExampleTool](https://example.ai)',
      '```',
      '',
      '<!-- Generated with [TemplateHint](https://example.com) -->',
    ].join('\n')
    expect(validateAttributionText(body, 'PR body', { stripMarkdownCode: true })).toEqual([])
  })
})

describe('verify-human-attribution CLI (native Node 24 execution)', () => {
  it('validates --commit-msg files, stripping git comments and rejecting polluted messages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-human-attr-'))
    tempDirs.push(dir)

    const cleanFile = join(dir, 'COMMIT_EDITMSG_CLEAN')
    writeFileSync(cleanFile, [
      'fix(ci): enforce human attribution',
      '',
      '# Co-Authored-By: Ignored In Comment <noreply@example.ai>',
      '# ------------------------ >8 ------------------------',
      'Co-Authored-By: Ignored Below Scissors <noreply@example.ai>',
    ].join('\n'))

    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'jsjm',
      GIT_AUTHOR_EMAIL: '153530524+jsjm1986@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'jsjm',
      GIT_COMMITTER_EMAIL: '153530524+jsjm1986@users.noreply.github.com',
    }
    expect(() => execFileSync(process.execPath, [scriptPath, '--commit-msg', cleanFile], { env, encoding: 'utf8' })).not.toThrow()

    const badFile = join(dir, 'COMMIT_EDITMSG_BAD')
    writeFileSync(badFile, 'feat: test\n\nCo-Authored-By: Some Agent <noreply@agent.example>\n')
    expect(() => execFileSync(process.execPath, [scriptPath, '--commit-msg', badFile], {
      env, encoding: 'utf8', stdio: 'pipe',
    })).toThrow(/coauthor-trailer/)
  })

  it('validates --pr against a paginated GitHub REST API endpoint and rejects polluted commits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-human-attr-pr-'))
    tempDirs.push(dir)

    let commitResponse: unknown[] = [{
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      commit: {
        message: 'docs: update contributing guide',
        author: { name: 'jsjm', email: '153530524+jsjm1986@users.noreply.github.com' },
        committer: { name: 'GitHub', email: 'noreply@github.com' },
      },
      author: { login: 'jsjm1986', type: 'User' },
      committer: { login: 'web-flow', type: 'User' },
    }]

    const server = createServer((req, res) => {
      if (req.url?.startsWith('/repos/jsjm1986/CoHarness/pulls/777/commits')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(commitResponse))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const { port } = server.address() as AddressInfo
      const apiUrl = `http://127.0.0.1:${String(port)}`
      const fetched = await fetchPullRequestCommits({
        repository: 'jsjm1986/CoHarness',
        pullNumber: 777,
        apiUrl,
      })
      expect(fetched).toHaveLength(1)
      expect(fetched[0]?.githubAuthor?.type).toBe('User')

      const eventFile = join(dir, 'event.json')
      writeFileSync(eventFile, JSON.stringify({
        repository: { full_name: 'jsjm1986/CoHarness' },
        pull_request: {
          number: 777,
          title: 'docs: clarify human attribution',
          body: 'Enforces human-only commit attribution.',
          user: { login: 'jsjm1986', type: 'User' },
          labels: [],
        },
      }))

      const { stdout: output } = await execFileAsync(process.execPath, [scriptPath, '--pr', '--event', eventFile], {
        env: { ...process.env, GITHUB_API_URL: apiUrl },
        encoding: 'utf8',
      })
      expect(output).toContain('PR #777 (1 commit(s)) verified human-only')

      commitResponse = [{
        sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        commit: {
          message: 'feat: change\n\nGenerated with [SomeAgent](https://someagent.dev)',
          author: { name: 'jsjm', email: '153530524+jsjm1986@users.noreply.github.com' },
          committer: { name: 'jsjm', email: '153530524+jsjm1986@users.noreply.github.com' },
        },
        author: { login: 'jsjm1986', type: 'User' },
        committer: { login: 'jsjm1986', type: 'User' },
      }]
      await expect(execFileAsync(process.execPath, [scriptPath, '--pr', '--event', eventFile], {
        env: { ...process.env, GITHUB_API_URL: apiUrl },
        encoding: 'utf8',
      })).rejects.toThrow(/promotion-footer/)
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose() })
      })
    }
  })
})
