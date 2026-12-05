import { Script } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { createHookGroupSelector, HookMatcherTimeoutError, matcherDiagnostic, matchesMatcher, selectHookGroups, type MatcherGroup } from '@deepseek-ai/dsh-hook-protocol'

describe('matchesMatcher — match-all sentinels (both dialects)', () => {
  for (const mode of ['claude-code', 'codex'] as const) {
    it(`${mode}: absent / empty / '*' match everything`, () => {
      expect(matchesMatcher(undefined, 'Bash', mode)).toBe(true)
      expect(matchesMatcher('', 'anything', mode)).toBe(true)
      expect(matchesMatcher('*', 'whatever', mode)).toBe(true)
    })
  }
})

describe('matchesMatcher — claude dialect (literal-or-regex)', () => {
  it('a pure word-char pattern is a LITERAL exact match (not substring)', () => {
    expect(matchesMatcher('Bash', 'Bash', 'claude-code')).toBe(true)
    // literal exact: "Bash" must NOT match "BashOutput" (a regex would, substring)
    expect(matchesMatcher('Bash', 'BashOutput', 'claude-code')).toBe(false)
  })

  it('a pipe pattern is literal ALTERNATION (exact match any alternative)', () => {
    expect(matchesMatcher('Edit|Write', 'Edit', 'claude-code')).toBe(true)
    expect(matchesMatcher('Edit|Write', 'Write', 'claude-code')).toBe(true)
    expect(matchesMatcher('Edit|Write', 'Read', 'claude-code')).toBe(false)
    // still exact per-alternative, not substring
    expect(matchesMatcher('Edit|Write', 'EditFile', 'claude-code')).toBe(false)
  })

  it('a non-word pattern falls through to regex (unanchored)', () => {
    expect(matchesMatcher('^Bash$', 'Bash', 'claude-code')).toBe(true)
    expect(matchesMatcher('Bash.*', 'BashOutput', 'claude-code')).toBe(true)
    expect(matchesMatcher('.*\\.ts$', 'foo.ts', 'claude-code')).toBe(true)
    expect(matchesMatcher('.*\\.ts$', 'foo.js', 'claude-code')).toBe(false)
  })
})

describe('matchesMatcher — codex dialect (always regex)', () => {
  it('a word pattern is an unanchored regex (substring matches, unlike claude literal)', () => {
    expect(matchesMatcher('Bash', 'Bash', 'codex')).toBe(true)
    // codex has NO literal fast path: "Bash" is /Bash/, so it DOES match a substring
    expect(matchesMatcher('Bash', 'BashOutput', 'codex')).toBe(true)
  })

  it('regex alternation and anchors work', () => {
    expect(matchesMatcher('Edit|Write', 'Edit', 'codex')).toBe(true)
    expect(matchesMatcher('^Bash$', 'Bash', 'codex')).toBe(true)
    expect(matchesMatcher('^Bash$', 'BashOutput', 'codex')).toBe(false)
  })
})

describe('matchesMatcher — invalid regex is a non-match (never throws)', () => {
  it('an unbalanced pattern matches nothing rather than throwing', () => {
    // '(' is not the claude-literal charset, so it goes to the regex path and is invalid.
    expect(() => matchesMatcher('(', 'x', 'claude-code')).not.toThrow()
    expect(matchesMatcher('(', 'x', 'claude-code')).toBe(false)
    expect(matchesMatcher('[', 'x', 'codex')).toBe(false)
  })
})

describe('matcherDiagnostic — parse-time diagnostics', () => {
  it('accepts match-all sentinels, Claude literals, and valid regexes', () => {
    expect(matcherDiagnostic(undefined, 'claude-code')).toBeUndefined()
    expect(matcherDiagnostic('', 'codex')).toBeUndefined()
    expect(matcherDiagnostic('*', 'codex')).toBeUndefined()
    expect(matcherDiagnostic('Edit|Write', 'claude-code')).toBeUndefined()
    expect(matcherDiagnostic('^Bash$', 'claude-code')).toBeUndefined()
    expect(matcherDiagnostic('Edit|Write', 'codex')).toBeUndefined()
  })

  it('returns a stable diagnostic for invalid regexes in either dialect', () => {
    expect(matcherDiagnostic('(', 'claude-code')).toBe('invalid claude-code regex matcher "("')
    expect(matcherDiagnostic('[', 'codex')).toBe('invalid codex regex matcher "["')
  })
})

describe('selectHookGroups', () => {
  it.each(['claude-code', 'codex'] as const)('%s: absent and empty hook points select no commands', (mode) => {
    expect(selectHookGroups(undefined, 'Bash', mode)).toEqual([])
    expect(selectHookGroups([], 'Bash', mode)).toEqual([])
  })

  it.each(['claude-code', 'codex'] as const)('%s: selects nonempty matching groups in config order', (mode) => {
    const first: MatcherGroup = { matcher: '*', hooks: [{ command: 'first' }] }
    const second: MatcherGroup = { matcher: '^Bash$', hooks: [{ command: 'second' }, { command: 'third' }] }
    const groups: MatcherGroup[] = [
      { matcher: '*', hooks: [] },
      first,
      { matcher: 'Read', hooks: [{ command: 'unmatched' }] },
      second,
    ]
    const selected = selectHookGroups(groups, 'Bash', mode)
    expect(selected).toEqual([first, second])
    expect(selected[0]).toBe(first)
    expect(selected[1]).toBe(second)
    expect(groups).toHaveLength(4)
  })

  it('keeps Claude literal matching distinct from Codex regex matching', () => {
    const group: MatcherGroup = { matcher: 'Bash', hooks: [{ command: 'matched' }] }
    expect(selectHookGroups([group], 'BashOutput', 'claude-code')).toEqual([])
    expect(selectHookGroups([group], 'BashOutput', 'codex')).toEqual([group])
  })
})

describe('permission-aware bounded matching', () => {
  it('classifies a VM deadline and preserves an unrelated VM failure', () => {
    const select = createHookGroupSelector('codex', 50)
    const hook = { matcher: '^read$', hooks: [{ command: 'read' }] }
    const unrelated = new Error('fixture VM failure')
    const evaluate = vi.spyOn(Script.prototype, 'runInContext')
      .mockImplementationOnce(() => { throw Object.assign(new Error('fixture VM deadline'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' }) })
      .mockImplementationOnce(() => { throw unrelated })
    try {
      expect(() => select([hook], 'read', () => true)).toThrow(HookMatcherTimeoutError)
      expect(() => select([hook], 'read', () => true)).toThrow(unrelated)
      expect(select([hook], 'read', () => true)).toEqual([hook])
    } finally { evaluate.mockRestore() }
  })

  it('skips a malformed matcher and still selects permitted later groups', () => {
    const select = createHookGroupSelector('codex', 50)
    const invalid = { matcher: '[', hooks: [{ command: 'invalid' }] }
    const later = { matcher: '*', hooks: [{ command: 'later' }] }
    expect(select([invalid, later], 'read', () => true)).toEqual([later])
  })

  it('selects permitted commands in order while keeping regular expression semantics', () => {
    const select = createHookGroupSelector('codex', 50)
    const source = [
      { matcher: '^Edit(?!Read)', hooks: [{ command: 'omitted' }, { command: 'retained' }] },
      { matcher: '*', hooks: [{ command: 'last' }] },
    ]
    const permits = (hook: { command: string }): boolean => hook.command !== 'omitted'
    expect(select(source, 'EditFile', permits)).toEqual([
      { matcher: '^Edit(?!Read)', hooks: [{ command: 'retained' }] },
      source[1],
    ])
    expect(select(source, 'EditRead', permits)).toEqual([source[1]])
  })

  it('skips unauthorized groups and shares the regex budget across the remaining groups', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(51)
    const select = createHookGroupSelector('codex', 50)
    const groups = [
      { matcher: '^read', hooks: [{ command: 'unapproved' }] },
      { matcher: '^read', hooks: [{ command: 'first' }] },
      { matcher: '^read', hooks: [{ command: 'second' }] },
    ]
    try {
      expect(() => select(groups, 'read', () => false)).not.toThrow()
      expect(clock).not.toHaveBeenCalled()
      expect(() => select(groups, 'read', hook => hook.command !== 'unapproved')).toThrow('hook matching exceeded 50 ms')
    } finally { clock.mockRestore() }
  })
})
