/**
 * Enforce human-only commit and pull-request attribution without maintaining an AI vendor list.
 *
 * Uses four structural rules:
 * 1. GitHub account `type` must be `"User"` (explicit single bot allowlist: `dependabot[bot]`).
 * 2. Author, committer, and co-author emails must not be `[bot]`, automated `noreply@` outside
 *    GitHub personal privacy addresses (`@users.noreply.github.com`), or bot/agent service addresses.
 * 3. `Co-authored-by:` trailers are disallowed by default in commits and PR bodies; maintainers may
 *    opt a human pair-programming PR in with the `allow-coauthor` label (non-human emails still fail).
 * 4. Generic automated attribution footers (robot-emoji credits, linked `Generated with [...](url)`
 *    footers, Title-Case tool credits, Chinese auto-generation footers, and promotion badges) are
 *    rejected in commits, PR titles, and PR bodies.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Pull-request label that permits verified human `Co-authored-by:` trailers. */
export const ALLOW_COAUTHOR_LABEL = 'allow-coauthor'

/** Explicit allowlist of non-human GitHub accounts permitted to author commits and PRs. */
export const ALLOWED_BOT_LOGINS: ReadonlySet<string> = new Set(['dependabot[bot]'])

/** GitHub account metadata returned by the REST API or webhook event payload. */
export interface GitHubAccount {
  readonly login?: string | null
  readonly type?: string | null
}

/** Git commit person metadata (author or committer). */
export interface GitPerson {
  readonly name: string
  readonly email: string
}

/** Single commit record inspected in pull-request mode. */
export interface PullRequestCommitRecord {
  readonly sha: string
  readonly message: string
  readonly gitAuthor: GitPerson
  readonly gitCommitter: GitPerson
  readonly githubAuthor?: GitHubAccount | null
  readonly githubCommitter?: GitHubAccount | null
}

/** Pull-request metadata inspected alongside its commit list. */
export interface PullRequestCheckInput {
  readonly number?: number
  readonly title: string
  readonly body: string
  readonly labels: readonly string[]
  readonly user?: GitHubAccount | null
  readonly commits: readonly PullRequestCommitRecord[]
}

/** Single rule failure reported by the attribution verifier. */
export interface AttributionViolation {
  readonly location: string
  readonly rule: 'account-type' | 'identity-email' | 'coauthor-trailer' | 'promotion-footer'
  readonly detail: string
}

/** Options controlling message validation. */
export interface MessageCheckOptions {
  /** Whether human `Co-authored-by:` trailers are permitted after passing identity checks. */
  readonly allowCoauthor?: boolean
  /** Whether the commit belongs to an explicitly allowed bot such as `dependabot[bot]`. */
  readonly allowedBot?: boolean
  /** Strip Git `#` comments and scissors lines (enabled for `--commit-msg` files). */
  readonly stripGitComments?: boolean
  /** Strip fenced code blocks and HTML comments (enabled for PR descriptions). */
  readonly stripMarkdownCode?: boolean
}

const GITHUB_PERSONAL_NOREPLY_RE = /^(?:\d+\+)?[^@\s]+@users\.noreply\.github\.com$/i
const AUTOMATED_LOCAL_PART_RE = /^(?:(?:[^@\s]*[._+-])?(?:bot|agent|ai-agent|coding-agent)(?:[._+-][^@\s]*)?|ai)@/i
const NOREPLY_LOCAL_PART_RE = /(?:^|[._+-])no-?reply(?:[._+-][^@\s]*)?@/i
const COAUTHOR_LINE_RE = /^[ \t]*co-authored-by[ \t]*:(.*)$/i
const SIGNED_OFF_LINE_RE = /^[ \t]*signed-off-by[ \t]*:(.*)$/i
const PERSON_TRAILER_RE = /^[ \t]*(.+?)[ \t]*<([^<>\s]+@[^<>\s]+)>[ \t]*$/
const GIT_SCISSORS_RE = /^# -+ >8 -+$/

const ROBOT_FOOTER_RE = new RegExp(
  '^(?:🤖|:robot:)\\s*(?:generated|created|authored|written|built|powered|drafted|made|co-authored|assisted)\\b',
  'i',
)
const LINKED_FOOTER_RE = new RegExp(
  '^(?:(?:🤖|:robot:)\\s*)?'
  + '(?:generated|created|authored|written|built|powered|drafted|made|assisted)'
  + '\\s+(?:with|by|using)\\s+(?:\\[[^\\]]+\\]\\(https?:\\/\\/|https?:\\/\\/)',
  'i',
)
const BADGE_FOOTER_RE = new RegExp(
  '\\[!\\[[^\\]]*(?:generated|created|authored|written|built|powered|drafted|made)'
  + '\\s+(?:with|by)\\b[^\\]]*\\]\\([^)]+\\)\\]\\(https?:\\/\\/',
  'i',
)
const TITLE_CASE_TOOL_FOOTER_RE = new RegExp(
  '^(?:[Gg]enerated|[Cc]reated|[Aa]uthored|[Ww]ritten|[Bb]uilt|[Pp]owered|[Dd]rafted)\\s+(?:with|by)\\s+'
  + '(?:(?:an?\\s+)?(?:AI|ai|LLM|llm)(?:\\s+(?:agent|assistant|coding\\s+agent|model|tool))?'
  + '|[A-Z][A-Za-z0-9-]*(?:\\s+[A-Z0-9][A-Za-z0-9.-]*){0,3})[.!]?$',
)
const CHINESE_FOOTER_RE = new RegExp(
  '^由\\s*(?!.*\\b(?:scripts\\/|[a-z0-9_-]+\\.(?:ts|tsx|js|mjs|cjs|json|yml|yaml|py|sh)\\b))'
  + '(.{1,60}?)\\s*(?:自动生成|协作生成|生成)[。!！]?$',
  'u',
)

function isAllowedBotLogin(login: string | null | undefined): boolean {
  return typeof login === 'string' && ALLOWED_BOT_LOGINS.has(login.trim().toLowerCase())
}

function isAllowedBotGitPerson(person: GitPerson): boolean {
  const name = person.name.trim().toLowerCase()
  const email = person.email.trim().toLowerCase()
  if (!ALLOWED_BOT_LOGINS.has(name)) return false
  return email === '49699333+dependabot[bot]@users.noreply.github.com'
    || email === 'support@github.com'
    || /^\d+\+dependabot\[bot\]@users\.noreply\.github\.com$/i.test(email)
}

function isGitHubWebFlowCommitter(person: GitPerson, account?: GitHubAccount | null): boolean {
  const email = person.email.trim().toLowerCase()
  const name = person.name.trim()
  if (email !== 'noreply@github.com' || name !== 'GitHub') return false
  if (account?.login !== undefined && account.login !== null) {
    return account.login.toLowerCase() === 'web-flow'
  }
  return true
}

/**
 * Validate a GitHub account object against the human-only policy and bot allowlist.
 * @param account - Account record from GitHub REST API or webhook event.
 * @param location - Diagnostic label identifying the commit or PR field.
 * @returns List of violations (empty when allowed).
 */
export function validateGitHubAccount(
  account: GitHubAccount | null | undefined,
  location: string,
): AttributionViolation[] {
  if (account === undefined || account === null) return []
  const login = (account.login ?? '').trim()
  const type = (account.type ?? '').trim()
  if (isAllowedBotLogin(login)) return []
  if (type !== '' && type !== 'User') {
    return [{
      location,
      rule: 'account-type',
      detail: `GitHub account "${login || '(unknown)'}" has type "${type}"; only human "User" accounts (and dependabot[bot]) are permitted.`,
    }]
  }
  if (/\[bot\]/i.test(login)) {
    return [{
      location,
      rule: 'account-type',
      detail: `GitHub account "${login}" is a bot login; only human accounts (and dependabot[bot]) are permitted.`,
    }]
  }
  return []
}

/**
 * Validate a Git author, committer, or co-author name and email structurally.
 * @param person - Git name and email pair.
 * @param role - Role of the identity within the commit.
 * @param location - Diagnostic label for error reporting.
 * @param account - Optional GitHub account associated with the commit role.
 * @returns List of violations (empty when allowed).
 */
export function validateGitPerson(
  person: GitPerson,
  role: 'author' | 'committer' | 'coauthor' | 'signed-off',
  location: string,
  account?: GitHubAccount | null,
): AttributionViolation[] {
  if ((role === 'author' || role === 'committer' || role === 'signed-off') && isAllowedBotGitPerson(person)) {
    return []
  }
  if (role === 'committer' && isGitHubWebFlowCommitter(person, account)) {
    return []
  }

  const violations: AttributionViolation[] = []
  const name = person.name.trim()
  const email = person.email.trim()

  if (/\[bot\]/i.test(name) || /\[bot\]/i.test(email)) {
    violations.push({
      location,
      rule: 'identity-email',
      detail: `Bot identity "${name} <${email}>" is not permitted for ${role}.`,
    })
    return violations
  }

  if (NOREPLY_LOCAL_PART_RE.test(email) && !GITHUB_PERSONAL_NOREPLY_RE.test(email)) {
    violations.push({
      location,
      rule: 'identity-email',
      detail: `Automated noreply address "${email}" is not permitted for ${role}; use a human email or GitHub personal @users.noreply.github.com address.`,
    })
  } else if (AUTOMATED_LOCAL_PART_RE.test(email)) {
    violations.push({
      location,
      rule: 'identity-email',
      detail: `Automated bot/agent address "${email}" is not permitted for ${role}.`,
    })
  }

  return violations
}

function preprocessText(raw: string, options: MessageCheckOptions): string {
  let lines = raw.replaceAll('\r\n', '\n').split('\n')

  if (options.stripGitComments === true) {
    const kept: string[] = []
    for (const line of lines) {
      if (GIT_SCISSORS_RE.test(line)) break
      if (line.startsWith('#')) continue
      kept.push(line)
    }
    lines = kept
  }

  if (options.stripMarkdownCode === true) {
    const withoutComments = lines.join('\n').replace(/<!--[\s\S]*?-->/g, '')
    const kept: string[] = []
    let activeFence: string | undefined
    for (const line of withoutComments.split('\n')) {
      const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line)
      if (fenceMatch !== null) {
        const marker = fenceMatch[1] ?? ''
        const fenceChar = marker[0]
        if (activeFence === undefined && fenceChar !== undefined) {
          activeFence = fenceChar
        } else if (fenceChar === activeFence) {
          activeFence = undefined
        }
        continue
      }
      if (activeFence === undefined) kept.push(line)
    }
    lines = kept
  }

  return lines.join('\n')
}

function normalizeFooterLine(line: string): string {
  let normalized = line.trim()
  normalized = normalized.replace(/^(?:[-*•>]+[ \t]+)+/, '').trim()
  while (
    (normalized.startsWith('**') && normalized.endsWith('**') && normalized.length > 4)
    || (normalized.startsWith('__') && normalized.endsWith('__') && normalized.length > 4)
    || (normalized.startsWith('*') && normalized.endsWith('*') && !normalized.startsWith('**') && normalized.length > 2)
    || (normalized.startsWith('_') && normalized.endsWith('_') && !normalized.startsWith('__') && normalized.length > 2)
  ) {
    if (normalized.startsWith('**') || normalized.startsWith('__')) {
      normalized = normalized.slice(2, -2).trim()
    } else {
      normalized = normalized.slice(1, -1).trim()
    }
  }
  return normalized
}

/**
 * Inspect commit message or PR text for disallowed trailers and automated attribution footers.
 * @param text - Commit message, PR title, or PR body.
 * @param location - Diagnostic label identifying the checked text.
 * @param options - Context flags for co-author allowlist, comment stripping, and code fences.
 * @returns List of violations (empty when clean).
 */
export function validateAttributionText(
  text: string,
  location: string,
  options: MessageCheckOptions = {},
): AttributionViolation[] {
  const violations: AttributionViolation[] = []
  const cleaned = preprocessText(text, options)
  const allowCoauthor = options.allowCoauthor === true
  const allowedBot = options.allowedBot === true

  for (const rawLine of cleaned.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue

    const coauthorMatch = COAUTHOR_LINE_RE.exec(rawLine)
    if (coauthorMatch !== null) {
      const rest = (coauthorMatch[1] ?? '').trim()
      if (!allowCoauthor) {
        violations.push({
          location,
          rule: 'coauthor-trailer',
          detail: `Disallowed Co-authored-by trailer ("${trimmed}"). Remove it; for verified human pair-programming, a maintainer may add the "${ALLOW_COAUTHOR_LABEL}" PR label.`,
        })
        continue
      }
      const parsed = PERSON_TRAILER_RE.exec(rest)
      const parsedName = parsed?.[1]
      const parsedEmail = parsed?.[2]
      if (parsedName === undefined || parsedEmail === undefined) {
        violations.push({
          location,
          rule: 'coauthor-trailer',
          detail: `Co-authored-by trailer "${trimmed}" must include a valid "Name <email>" human identity.`,
        })
        continue
      }
      violations.push(...validateGitPerson(
        { name: parsedName, email: parsedEmail },
        'coauthor',
        location,
      ))
      continue
    }

    const signedOffMatch = SIGNED_OFF_LINE_RE.exec(rawLine)
    if (signedOffMatch !== null && !allowedBot) {
      const parsed = PERSON_TRAILER_RE.exec((signedOffMatch[1] ?? '').trim())
      const parsedName = parsed?.[1]
      const parsedEmail = parsed?.[2]
      if (parsedName !== undefined && parsedEmail !== undefined) {
        violations.push(...validateGitPerson(
          { name: parsedName, email: parsedEmail },
          'signed-off',
          location,
        ))
      }
      continue
    }

    const normalized = normalizeFooterLine(rawLine)
    if (
      ROBOT_FOOTER_RE.test(normalized)
      || LINKED_FOOTER_RE.test(normalized)
      || BADGE_FOOTER_RE.test(normalized)
      || TITLE_CASE_TOOL_FOOTER_RE.test(normalized)
      || CHINESE_FOOTER_RE.test(normalized)
    ) {
      violations.push({
        location,
        rule: 'promotion-footer',
        detail: `Disallowed automated tool attribution line: "${trimmed}".`,
      })
    }
  }

  return violations
}

/**
 * Validate a pull request's opener, title, body, and every commit in the PR.
 * @param input - Pull request metadata and commit list.
 * @returns List of all violations found across the pull request.
 */
export function validatePullRequestAttribution(input: PullRequestCheckInput): AttributionViolation[] {
  const violations: AttributionViolation[] = []
  const prTag = input.number === undefined ? 'PR' : `PR #${String(input.number)}`
  const allowCoauthor = input.labels.some(label => label.trim().toLowerCase() === ALLOW_COAUTHOR_LABEL)
  const prIsAllowedBot = isAllowedBotLogin(input.user?.login)

  violations.push(...validateGitHubAccount(input.user, `${prTag} author`))
  violations.push(...validateAttributionText(input.title, `${prTag} title`, { allowCoauthor }))
  violations.push(...validateAttributionText(input.body, `${prTag} body`, {
    allowCoauthor,
    allowedBot: prIsAllowedBot,
    stripMarkdownCode: true,
  }))

  for (const commit of input.commits) {
    const shortSha = commit.sha.slice(0, 12)
    const commitTag = `commit ${shortSha}`
    const commitIsAllowedBot = isAllowedBotLogin(commit.githubAuthor?.login) || isAllowedBotGitPerson(commit.gitAuthor)

    violations.push(...validateGitHubAccount(commit.githubAuthor, `${commitTag} GitHub author`))
    violations.push(...validateGitHubAccount(commit.githubCommitter, `${commitTag} GitHub committer`))
    violations.push(...validateGitPerson(commit.gitAuthor, 'author', `${commitTag} author`, commit.githubAuthor))
    violations.push(...validateGitPerson(commit.gitCommitter, 'committer', `${commitTag} committer`, commit.githubCommitter))
    violations.push(...validateAttributionText(commit.message, `${commitTag} message`, {
      allowCoauthor,
      allowedBot: commitIsAllowedBot,
    }))
  }

  return violations
}

interface RawGitHubCommitItem {
  readonly sha?: unknown
  readonly commit?: {
    readonly message?: unknown
    readonly author?: { readonly name?: unknown; readonly email?: unknown } | null
    readonly committer?: { readonly name?: unknown; readonly email?: unknown } | null
  } | null
  readonly author?: { readonly login?: unknown; readonly type?: unknown } | null
  readonly committer?: { readonly login?: unknown; readonly type?: unknown } | null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asAccount(value: { readonly login?: unknown; readonly type?: unknown } | null | undefined): GitHubAccount | null {
  if (value === null || value === undefined) return null
  return {
    login: typeof value.login === 'string' ? value.login : null,
    type: typeof value.type === 'string' ? value.type : null,
  }
}

/**
 * Fetch every commit attached to a GitHub pull request using the REST API.
 * @param options - Repository, pull request number, API base URL, and optional bearer token.
 * @returns Normalized commit records for attribution verification.
 */
export async function fetchPullRequestCommits(options: {
  readonly repository: string
  readonly pullNumber: number
  readonly apiUrl?: string | undefined
  readonly token?: string | undefined
  readonly fetchImpl?: typeof fetch | undefined
}): Promise<PullRequestCommitRecord[]> {
  const apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const doFetch = options.fetchImpl ?? fetch
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'coharness-verify-human-attribution',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (options.token !== undefined && options.token.trim().length > 0) {
    headers.Authorization = `Bearer ${options.token.trim()}`
  }

  const records: PullRequestCommitRecord[] = []
  for (let page = 1; page <= 10; page += 1) {
    const url = `${apiUrl}/repos/${options.repository}/pulls/${String(options.pullNumber)}/commits?per_page=100&page=${String(page)}`
    const response = await doFetch(url, { headers })
    if (!response.ok) {
      const body = await response.text()
      throw new Error(`GitHub API ${String(response.status)} fetching ${url}: ${body.slice(0, 300)}`)
    }
    const batch = (await response.json()) as RawGitHubCommitItem[]
    if (!Array.isArray(batch)) {
      throw new Error(`GitHub API returned non-array payload for ${url}`)
    }
    for (const item of batch) {
      records.push({
        sha: asString(item.sha),
        message: asString(item.commit?.message),
        gitAuthor: {
          name: asString(item.commit?.author?.name),
          email: asString(item.commit?.author?.email),
        },
        gitCommitter: {
          name: asString(item.commit?.committer?.name),
          email: asString(item.commit?.committer?.email),
        },
        githubAuthor: asAccount(item.author),
        githubCommitter: asAccount(item.committer),
      })
    }
    if (batch.length < 100) break
  }
  return records
}

function readGitConfig(key: string): string {
  try {
    return execFileSync('git', ['config', '--get', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    // Missing git config value returns an empty string so callers can fall back to environment variables.
    return ''
  }
}

function readLocalIdentity(prefix: 'AUTHOR' | 'COMMITTER'): GitPerson {
  const name = process.env[`GIT_${prefix}_NAME`] ?? readGitConfig('user.name')
  const email = process.env[`GIT_${prefix}_EMAIL`] ?? readGitConfig('user.email')
  return { name, email }
}

interface PullRequestEventPayload {
  readonly repository?: { readonly full_name?: unknown } | null
  readonly pull_request?: {
    readonly number?: unknown
    readonly title?: unknown
    readonly body?: unknown
    readonly user?: { readonly login?: unknown; readonly type?: unknown } | null
    readonly labels?: readonly { readonly name?: unknown }[] | null
  } | null
}

function formatViolations(violations: readonly AttributionViolation[]): string {
  return violations
    .map(violation => `  - [${violation.rule}] ${violation.location}: ${violation.detail}`)
    .join('\n')
}

async function runCli(argv: readonly string[]): Promise<number> {
  const args = argv.filter(arg => arg !== '--')
  const commitMsgIndex = args.indexOf('--commit-msg')
  if (commitMsgIndex !== -1) {
    const filePath = args[commitMsgIndex + 1]
    if (filePath === undefined || filePath.length === 0) {
      console.error('verify-human-attribution: --commit-msg requires a file path')
      return 1
    }
    const message = readFileSync(filePath, 'utf8')
    const author = readLocalIdentity('AUTHOR')
    const committer = readLocalIdentity('COMMITTER')
    const allowCoauthor = process.env.DSH_ALLOW_HUMAN_COAUTHOR === '1'
    const violations = [
      ...validateGitPerson(author, 'author', 'commit author'),
      ...validateGitPerson(committer, 'committer', 'commit committer'),
      ...validateAttributionText(message, 'commit message', {
        allowCoauthor,
        stripGitComments: true,
      }),
    ]
    if (violations.length > 0) {
      console.error(`verify-human-attribution failed (${String(violations.length)} violation(s)):\n${formatViolations(violations)}`)
      return 1
    }
    return 0
  }

  if (args.includes('--pr')) {
    const eventFlagIndex = args.indexOf('--event')
    const eventPath = eventFlagIndex !== -1 ? args[eventFlagIndex + 1] : process.env.GITHUB_EVENT_PATH
    if (eventPath === undefined || eventPath.length === 0) {
      console.error('verify-human-attribution: --pr requires GITHUB_EVENT_PATH or --event <path>')
      return 1
    }
    const payload = JSON.parse(readFileSync(eventPath, 'utf8')) as PullRequestEventPayload
    const pr = payload.pull_request
    if (pr === undefined || pr === null || typeof pr.number !== 'number') {
      console.error('verify-human-attribution: event payload does not describe a pull_request')
      return 1
    }
    const repository = asString(payload.repository?.full_name) || (process.env.GITHUB_REPOSITORY ?? '')
    if (repository.length === 0) {
      console.error('verify-human-attribution: missing repository full_name in event payload or GITHUB_REPOSITORY')
      return 1
    }
    const commits = await fetchPullRequestCommits({
      repository,
      pullNumber: pr.number,
      apiUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com',
      token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
    })
    const rawLabels = pr.labels ?? []
    const labels = rawLabels
      .map(label => asString(label.name))
      .filter(name => name.length > 0)
    const violations = validatePullRequestAttribution({
      number: pr.number,
      title: asString(pr.title),
      body: asString(pr.body),
      labels,
      user: asAccount(pr.user),
      commits,
    })
    if (violations.length > 0) {
      console.error(`verify-human-attribution failed (${String(violations.length)} violation(s)):\n${formatViolations(violations)}`)
      return 1
    }
    console.log(`verify-human-attribution: PR #${String(pr.number)} (${String(commits.length)} commit(s)) verified human-only.`)
    return 0
  }

  console.error('Usage: verify-human-attribution.ts (--commit-msg <file> | --pr [--event <file>])')
  return 1
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  process.exitCode = await runCli(process.argv.slice(2))
}
