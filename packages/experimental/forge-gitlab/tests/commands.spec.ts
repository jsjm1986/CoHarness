import type { ForgeCommandArguments } from '@deepseek-ai/dsh-experimental-forge'
import { describe, expect, it } from 'vitest'
import { GLAB_COMMANDS } from '../src/commands.ts'
import { HOST, mrPath } from './fixtures.ts'

const project = 'group/sub/app'
const repository = 'https://' + HOST + '/' + project
const url = repository + '/-/merge_requests/12'

function select(
  kind: ForgeCommandArguments['kind'], operands: string[], values: ForgeCommandArguments['values'] = [],
) {
  const subcommand = kind === 'reference' ? ['mr', 'view'] : ['api']
  return GLAB_COMMANDS.select({ kind, subcommand, operands, values }, { GITLAB_HOST: HOST })
}

describe('glab Session references', () => {
  it('uses the literal merge-request URL or the last explicit repository URL for a numeric selector', () => {
    expect(select('reference', [url + '/diffs?view=inline#note_4'], [['-R', 'other/app']])).toEqual({ url })
    expect(select('reference', ['12'], [['--repo', 'other/app'], ['-R', repository + '.git'], ['--title', 'test']]))
      .toEqual({ url })
    expect(select('reference', ['12'], [['--repo', repository + '/']])).toEqual({ url })
  })

  it('does not infer an MR from incomplete, ambiguous or implicit-host commands', () => {
    expect(select('reference', [])).toBeUndefined()
    expect(select('reference', [url, 'another'])).toBeUndefined()
    expect(select('reference', ['12'])).toBeUndefined()
    for (const selector of ['feature', '0', '9007199254740992']) {
      expect(select('reference', [selector], [['-R', repository]])).toBeUndefined()
    }
    for (const repo of [project, repository + '/../app', repository + '/-/app']) {
      expect(select('reference', ['12'], [['--repo', repo]])).toBeUndefined()
    }
  })

  it('recognizes escaped project paths and prefers the API URL host to a hostname option', () => {
    expect(select('api-request', ['https://' + HOST + '/api/v4/' + mrPath(12) + '/notes'], [['--hostname', 'other.test']]))
      .toEqual({ url })
    expect(select('api-request', [mrPath(12) + '?render_html=true'], [['--hostname', HOST], ['-X', 'GET']]))
      .toEqual({ url })
  })

  it('does not consult the ambient GitLab host or current checkout', () => {
    expect(select('api-request', [])).toBeUndefined()
    expect(select('api-request', [mrPath(12), mrPath(13)])).toBeUndefined()
    expect(select('api-request', [mrPath(12)])).toBeUndefined()
    expect(select('api-request', [mrPath(12)], [['--hostname', 'user@host']])).toBeUndefined()
    for (const endpoint of [
      'projects', mrPath(9007199254740992), ...[':fullpath', ':id', '27', 'bad%XX', 'a%2F..%2Fb']
        .map(path => 'projects/' + path + '/merge_requests/12'),
    ]) {
      expect(select('api-request', [endpoint], [['--hostname', HOST]])).toBeUndefined()
    }
  })
})
