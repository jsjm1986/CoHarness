import { describe, expect, it } from 'vitest'
import { changedGoldenPaths } from './summarize-expected-changes.ts'
import { assertRequiredCiVerdict } from './verify-github-protection.ts'

describe('gate review signals', () => {
  it('includes JSONL expectations outside directories named snapshots', () => {
    const path = 'examples/headless-agent/tests/semantic-checkpoint-snapshots/fork/parent.expected.jsonl'
    expect(changedGoldenPaths([path, 'docs/replay.jsonl'])).toEqual([path])
  })
  it('includes Web accessibility goldens and replay overrides in the review summary', () => {
    const files = ['apps/web/tests/expected/plugin-market/approved-source.aria.md',
      'apps/web/tests/expected/submission-history-receipt/replay.override.json']
    expect(changedGoldenPaths([...files, 'apps/web/tests/README.md', 'docs/expected/example.aria.md'])).toEqual(files)
  })
  it('keeps Markdown goldens visible without flagging ordinary docs', () => {
    expect(changedGoldenPaths(['docs/testing.md', 'apps/web/tests/snapshots/chat/ui.expected.md', 'snapshots/acp/session.jsonl']))
      .toEqual(['apps/web/tests/snapshots/chat/ui.expected.md', 'snapshots/acp/session.jsonl'])
  })
  it('rejects absent, unbound or differently named required checks', () => {
    expect(() =>{  assertRequiredCiVerdict({ checks: [{ context: 'all checks passed', app_id: 15368 }] }) }).not.toThrow()
    for (const raw of [{ checks: [] }, { contexts: ['all checks passed'] }, { checks: [{ context: 'all checks passed', app_id: null }] }]) {
      expect(() =>{  assertRequiredCiVerdict(raw) }).toThrow('must be required')
    }
  })
})
