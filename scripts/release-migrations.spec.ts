import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { affectsReleaseMigrations, pushedCommits, readMigrationSources, verifyMigrationSources } from './verify-release-migrations.ts'

const root = resolve(import.meta.dirname, '..')
const required = 'gateway/deploy/required-release-files.txt'
const history = 'gateway/deploy/migration-history.json'
const rebuild = 'gateway/src/peer-governance-rebuild-manifest.ts'
const pg = 'gateway/deploy/postgres/migrations/'
const content = 'gateway/deploy/node-content/migrations/'
const browser = '171_browser_queue_control.sql'
const follow = '176_follow_artifacts.sql'
const last = '177_plugin_start_guard.sql'

function replace(files: Map<string, Buffer>, path: string, from: string, to: string) {
  const text = files.get(path)!.toString()
  expect(text).toContain(from)
  files.set(path, Buffer.from(text.replace(from, to)))
}

it('preserves both streams of the PR base even when the candidate agrees with its own checkpoints', () => {
  const files = readMigrationSources(root)
  const base = new Map(files)
  base.delete(history)
  base.delete(pg + last)
  expect(verifyMigrationSources(files, base)).toEqual({ 'node-content': 20, postgres: 177 })
  for (const path of [pg + browser, pg + follow, content + '001_content.sql']) {
    const changed = new Map(base).set(path, Buffer.from('SELECT 2;'))
    expect(() => verifyMigrationSources(files, changed)).toThrow(path)
  }
  expect(() => verifyMigrationSources(files, new Map())).toThrow(/base/u)
})

it.each([browser, follow, last])('accepts CRLF declarations but rejects changed %s bytes even with matching history', (name) => {
  const files = readMigrationSources(root)
  for (const path of [history, required]) files.set(path, Buffer.from(files.get(path)!.toString().replace(/\r?\n/gu, '\r\n')))
  expect(verifyMigrationSources(files)).toEqual({ 'node-content': 20, postgres: 177 })
  const sql = files.get(pg + name)!
  const changed = Buffer.from(sql.toString().replaceAll('\n', '\r\n'))
  files.set(pg + name, changed)
  expect(() => verifyMigrationSources(files)).toThrow(name)
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  replace(files, history, sha(sql), sha(changed))
  expect(() => verifyMigrationSources(files)).toThrow(`approved postgres history through ${name === last ? 177 : 176}`)
})

it('rejects a self-consistent replacement at the occupied 171 and a shortened history', () => {
  const files = readMigrationSources(root)
  const alias = '171_plugin_start_guard.sql'
  files.set(pg + alias, files.get(pg + browser)!)
  expect(() => verifyMigrationSources(files)).toThrow(/sequence/u)
  files.delete(pg + browser)
  for (const path of [history, required]) replace(files, path, browser, alias)
  expect(() => verifyMigrationSources(files)).toThrow(/approved postgres/u)
  const short = readMigrationSources(root)
  short.delete(pg + last)
  replace(short, required, pg + last + '\n', '')
  const rows: unknown = JSON.parse(short.get(history)!.toString())
  if (!Array.isArray(rows)) throw new TypeError('Expected migration history rows')
  short.set(history, Buffer.from(JSON.stringify(rows.slice(0, -1))))
  expect(() => verifyMigrationSources(short)).toThrow(/approved postgres/u)
})

it.each([browser, '173_artifact_shares.sql', '174_external_users.sql', '175_download_controls.sql', follow, last, '001_content.sql'])(
  'rejects the single missing release entry %s', (name) => {
    const files = readMigrationSources(root)
    const path = (name.startsWith('001') ? content : pg) + name
    replace(files, required, path + '\n', '')
    expect(() => verifyMigrationSources(files)).toThrow(path)
  },
)

it.each(['', '../escape', 'C:/outside', 'gateway\\lib\\x', '/absolute', 'other.sql', 'apps/cli/lib/bin.js',
  pg + '001_initial.sql', pg + 'file.SQL', pg + 'nested/file.sql', pg + 'x.txt', 'x/../y', 'x//y'])(
  'rejects unsafe, duplicate or unowned release entry %j', (path) => {
    const files = readMigrationSources(root)
    files.set(required, Buffer.concat([files.get(required)!, Buffer.from(path + '\n')]))
    expect(() => verifyMigrationSources(files)).toThrow(/release/u)
  },
)

it('rejects reordered or split migration blocks and a stale or commented-out rebuild declaration', () => {
  const files = readMigrationSources(root)
  const first = files.get(required)!.toString().split('\n').filter(line => line.startsWith(pg)).slice(0, 2)
  expect(first).toHaveLength(2)
  for (const block of [[first[1], first[0]], [first[0], 'another.js', first[1]]]) {
    const broken = new Map(files)
    replace(broken, required, first.join('\n'), block.join('\n'))
    expect(() => verifyMigrationSources(broken)).toThrow(/release/u)
  }
  for (const value of ['175', '176', '176 + 1', '0 /* export const GOVERNANCE_REBUILD_SCHEMA_VERSION = 177 */']) {
    const broken = new Map(files)
    replace(broken, rebuild, 'GOVERNANCE_REBUILD_SCHEMA_VERSION = 177', `GOVERNANCE_REBUILD_SCHEMA_VERSION = ${value}`)
    expect(() => verifyMigrationSources(broken)).toThrow(/GOVERNANCE_REBUILD_SCHEMA_VERSION/u)
  }
})

it('fails on an empty domain, a gap, invalid SQL, invalid history and unreviewed content additions', () => {
  const files = readMigrationSources(root)
  for (const path of [content, pg]) {
    const empty = new Map([...files].filter(([name]) => !name.startsWith(path)))
    expect(() => verifyMigrationSources(empty)).toThrow(/empty/u)
  }
  const gap = new Map(files)
  gap.delete(pg + browser)
  expect(() => verifyMigrationSources(gap)).toThrow(/sequence/u)
  for (const data of [Buffer.alloc(0), Buffer.from(' \t\n'), Buffer.from([255]), Buffer.from([0])]) {
    expect(() => verifyMigrationSources(new Map(files).set(pg + browser, data))).toThrow(browser)
  }
  for (const name of ['bad.sql', '021_UPPER.sql', '021_foo-bar.sql', '021_new.sql.bak', 'nested/021_new.sql', '021_new.sql']) {
    const broken = new Map(files).set(content + name, Buffer.from('SELECT 1;'))
    expect(() => verifyMigrationSources(broken)).toThrow(/node-content/u)
  }
  for (const data of ['null', '{}', '[]', 'not JSON']) {
    expect(() => verifyMigrationSources(new Map(files).set(history, Buffer.from(data)))).toThrow(/migration-history/u)
  }
})

it('checks additions, edits and deletions by path, including the gate itself', () => {
  for (const path of [required, history, rebuild, pg + browser, pg + last, content + '001_content.sql', 'scripts/run-gates.ts',
    'package.json', 'lefthook.yml', '.gitattributes', '.github/workflows/ci.yml', 'scripts/pr-preflight.ts', 'scripts/verify-release-migrations.ts',
    'gateway/src/release-admission.ts', 'gateway/deploy/verify-installed.sh', 'scripts/coharness-release.ts',
    'scripts/release-compiler.ts', 'scripts/build-production.ts', '.github/workflows/coharness-release.yml',
    'gateway/src/release-migrations.ts', 'scripts/release-migrations.spec.ts', 'tsconfig.host.json']) {
    expect(affectsReleaseMigrations(path), path).toBe(true)
  }
  expect(affectsReleaseMigrations('gateway/deploy/postgres/README.md')).toBe(false)
})

it('handles multiple refs, duplicate targets, tags, deletion, CRLF and incomplete push input', () => {
  const a = '1'.repeat(40)
  const b = '2'.repeat(40)
  const zero = '0'.repeat(40)
  const lines = [`refs/heads/main ${a} refs/heads/main ${zero}`, `refs/tags/v1 ${b} refs/tags/v1 ${zero}`,
    `(delete) ${zero} refs/heads/old ${a}`, `HEAD ${a} refs/heads/other ${b}`]
  expect(pushedCommits(lines.join('\r\n') + '\r\n')).toEqual([a, b])
  expect(pushedCommits(lines[2]!)).toEqual([])
  for (const input of ['', 'bad', `HEAD ${a} refs/heads/main`, `HEAD --help name ${zero}`]) {
    expect(() => pushedCommits(input)).toThrow(/pre-push/u)
  }
})

function initRepository(repo: string) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'core.whitespace=blank-at-eol,blank-at-eof,space-before-tab',
    '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.git/disabled', ...args],
  { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  return git
}

it('preserves the released final blank line in 175 while checking other whitespace and every byte', ({ onTestFinished }) => {
  const repo = mkdtempSync(join(tmpdir(), 'migration whitespace-'))
  onTestFinished(() => { rmSync(repo, { recursive: true, force: true }) })
  const git = initRepository(repo)
  copyFileSync(join(root, '.gitattributes'), join(repo, '.gitattributes'))
  const path = pg + '175_download_controls.sql'
  const files = readMigrationSources(root)
  const bytes = files.get(path)!
  expect(bytes.subarray(-3).toString()).toBe(';\n\n')
  expect(() => verifyMigrationSources(files.set(path, bytes.subarray(0, -1)))).toThrow(path)
  mkdirSync(join(repo, pg), { recursive: true })
  writeFileSync(join(repo, path), bytes)
  git('add', '--', '.gitattributes', path)
  expect(git('diff', '--cached', '--check')).toBe('')
  writeFileSync(join(repo, path), 'SELECT 1; \n\n')
  writeFileSync(join(repo, pg + last), 'SELECT 2;\n\n')
  git('add', '--', path, pg + last)
  for (const changed of [path, pg + last]) expect(() => git('diff', '--cached', '--check', '--', changed)).toThrow()
})

it('inspects the selected Git objects even when a clean worktree hides omissions in an older tag', ({ onTestFinished }) => {
  const repo = mkdtempSync(join(tmpdir(), 'release objects-'))
  onTestFinished(() => { rmSync(repo, { recursive: true, force: true }) })
  const git = initRepository(repo)
  const files = readMigrationSources(root)
  for (const [path, data] of files) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), data)
  }
  git('add', '--', 'gateway')
  git('rm', '--cached', '--', pg + last)
  git('commit', '-qm', 'missing tracked SQL')
  git('tag', '-a', 'incomplete', '-m', 'old')
  const tag = git('rev-parse', 'incomplete')
  git('add', '--', pg + last)
  git('commit', '-qm', 'complete')
  expect(verifyMigrationSources(readMigrationSources(repo, 'HEAD'))).toEqual(verifyMigrationSources(files))
  expect(() => verifyMigrationSources(readMigrationSources(repo, tag))).toThrow(/approved postgres/u)
  git('update-index', '--chmod=+x', pg + last)
  git('commit', '-qm', 'unexpected file mode')
  expect(() => readMigrationSources(repo, 'HEAD')).toThrow(/regular/u)
  const link = join(repo, content, 'nested')
  symlinkSync(join(repo, pg), link, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => readMigrationSources(repo)).toThrow(/regular/u)
})
