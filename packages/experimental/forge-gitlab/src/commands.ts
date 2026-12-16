/** The GitLab CLI commands that bind merge requests to a Session through forge-session. */

import type { ForgeCommandArguments, ForgeCommandRule, ForgeCommandSelection } from '@deepseek-ai/dsh-experimental-forge'

const MERGE_REQUEST_URL = /^(https?:\/\/[^\s/]+\/(?:[^\s/]+\/)+-\/merge_requests\/[1-9]\d*)(?:[/?#].*)?$/
const PROJECT_URL = /^(https?:\/\/[a-z\d.-]+(?::\d+)?)\/((?:[\w.-]+\/)+[\w.-]+?)(?:\.git)?\/?$/i
/** A `.`, `..`, or `-` path segment, which no project path has. */
const DOT_SEGMENT = /\/(?:\.{1,2}|-)(?:\/|$)/
/** A REST path or URL below `/api/v4/` that names one merge request of a project, with the host of a full URL. */
const API_MERGE_REQUEST = new RegExp(String.raw`^(?:https?:\/\/([^/\s?#]+)\/api\/v4\/|\/?(?:api\/v4\/)?)`
  + String.raw`projects\/([^/?#\s]+)\/merge_requests\/([1-9]\d*)(?:[/?#].*)?$`)
const PROJECT_PATH = /^[\w.-]+(?:\/[\w.-]+)+$/
const HOST = /^[a-z\d.-]+(?::\d+)?$/i
/** Placeholders that `glab api` fills from the repository of the current directory. */
const CURRENT_PROJECT = new Set([':fullpath', ':id'])

/** Recognize explicit URLs and printed results without running implicit-host shell lookups. */
export const GLAB_COMMANDS: ForgeCommandRule = {
  id: 'glab',
  version: 3,
  executable: 'glab',
  creates: [['mr', 'create'], ['mr', 'new']],
  references: {
    subcommands: [['mr', 'view'], ['mr', 'update'], ['mr', 'checkout']],
    valueOptions: [
      '--repo', '-R', '--jq', '--output', '-F', '--page', '-p', '--per-page', '-P', '--assignee', '-a', '--description', '-d',
      '--label', '-l', '--milestone', '-m', '--reviewer', '--target-branch', '--title', '-t', '--unlabel', '-u', '--branch',
      '-b', '--set-upstream-to',
    ],
    flagOptions: [
      '--comments', '-c', '--resolved', '--system-logs', '-s', '--unresolved', '--web', '-w', '--draft', '--fill', '-f',
      '--fill-commit-body', '--lock-discussion', '--ready', '-r', '--remove-source-branch', '--squash-before-merge',
      '--unassign', '--unlock-discussion', '--wip', '--yes', '-y', '--force',
    ],
  },
  apiRequests: {
    subcommands: [['api']],
    valueOptions: [
      '--hostname', '--method', '-X', '--field', '-F', '--raw-field', '-f', '--form', '--header', '-H', '--input', '--output',
    ],
    flagOptions: ['--include', '-i', '--paginate', '--silent'],
  },
  changeRequestPath: String.raw`\/-\/merge_requests\/\d+`,
  urlMembers: ['web_url'],
  select: command => command.kind === 'api-request' ? selectApiMergeRequest(command) : selectMergeRequest(command),
}

function selectMergeRequest({ operands, values }: ForgeCommandArguments): ForgeCommandSelection | undefined {
  const [selector] = operands
  if (selector === undefined || operands.length !== 1) return undefined
  const url = MERGE_REQUEST_URL.exec(selector)?.[1]
  if (url !== undefined) return { url }
  const repository = values.findLast(([option]) => option === '--repo' || option === '-R')?.[1]
  if (!/^[1-9]\d*$/.test(selector) || !Number.isSafeInteger(Number(selector)) || repository === undefined) return undefined
  const project = PROJECT_URL.exec(repository)
  if (project !== null && !DOT_SEGMENT.test(repository)) return { url: `${project[1]}/${project[2]}/-/merge_requests/${selector}` }
  return undefined
}

function selectApiMergeRequest({ operands, values }: ForgeCommandArguments): ForgeCommandSelection | undefined {
  const [endpoint] = operands
  const match = endpoint === undefined || operands.length !== 1 ? null : API_MERGE_REQUEST.exec(endpoint)
  if (match === null) return undefined
  const [, urlHost, encoded, iid] = match
  if (!Number.isSafeInteger(Number(iid))) return undefined
  if (CURRENT_PROJECT.has(String(encoded))) return undefined
  const path = decoded(String(encoded))
  if (path === undefined || !PROJECT_PATH.test(path) || DOT_SEGMENT.test(`/${path}`)) return undefined
  const host = urlHost ?? values.findLast(([option]) => option === '--hostname')?.[1]
  if (host === undefined) return undefined
  return HOST.test(host) ? { url: `https://${host}/${path}/-/merge_requests/${iid}` } : undefined
}

/** A project path decoded from its URL encoding, or undefined when the encoding is malformed. */
function decoded(encoded: string): string | undefined {
  try {
    return decodeURIComponent(encoded)
  } catch (error) {
    void error // A malformed escape names no project.
    return undefined
  }
}
