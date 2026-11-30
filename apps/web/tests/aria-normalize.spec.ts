/** Negative controls for prose-safe browser snapshot comparison. */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { normalizeAria } from './aria-normalize.ts'

describe('ARIA runtime measurements', () => {
  const cwd = '/tmp/owned-workspace'
  it('preserves body UUIDs, quoted commands, deadlines, clocks and rates', () => {
    const snapshot = '- paragraph: \'123e4567-e89b-12d3-a456-426614174000 "echo ok" 2026-09-25T12:34:56Z 12:34 45s 20 tok/s\''
    expect(normalizeAria(snapshot, cwd)).toBe(snapshot)
    expect(normalizeAria(snapshot.replace('45s', '46s'), cwd)).not.toBe(normalizeAria(snapshot, cwd))
  })

  it('normalizes timing in its group while retaining identical prose outside it', () => {
    const snapshot = '- group "Message time and speed": 12:34 Ran for 45s\n- paragraph: 12:34 Ran for 45s\n- group "Session statistics":\n  - button "2 turns · 3 steps · 20 tok/s": 2 turns 3 steps 20 tok/s'
    const result = normalizeAria(snapshot, cwd)
    expect(result).toContain('group "Message time and speed": "{{clock}} Ran for {{duration}}"')
    expect(result).toContain('- paragraph: 12:34 Ran for 45s')
    expect(result).toContain('2 turns · 3 steps · {{throughput}} tok/s')
    expect(result).toContain('2 turns 3 steps {{throughput}} tok/s')
    expect(normalizeAria(snapshot.replaceAll('45s', '46s'), cwd)).not.toBe(result)
  })

  it('preserves counts, names, disabled state, order and business text that imitates YAML', () => {
    const snapshot = '- paragraph: |\n    - group "Message time and speed": 12:34 45s\n- group "Session statistics":\n  - button "2 turns · 3 steps · 20 tok/s" [disabled]\n  - button "Details"'
    const normalized = normalizeAria(snapshot, cwd)
    expect(normalized).toContain('- group "Message time and speed": 12:34 45s')
    expect(normalized).toContain('[disabled]')
    for (const [before, after] of [['2 turns', '3 turns'], ['[disabled]', '[pressed]'], ['Details', 'Other']]) {
      expect(normalizeAria(snapshot.replace(before!, after!), cwd)).not.toBe(normalized)
    }
  })

  it('normalizes declared paths without matching longer unrelated names', () => {
    const snapshot = '- text: /tmp/owned-workspace/file.txt\n- button "owned-workspace"\n- paragraph: /tmp/owned-workspace-backup owned-workspace-example'
    const normalized = normalizeAria(snapshot, cwd)
    expect(normalized).toContain('{{cwd}}/file.txt')
    expect(normalized).toContain('{{workspace}}')
    expect(normalized).toContain('/tmp/owned-workspace-backup owned-workspace-example')
  })

  it('redacts the computer list-read round-trip while keeping the label', () => {
    const en = normalizeAria('- paragraph: Session list read 30 ms', cwd)
    expect(en).toContain('Session list read {{duration}}')
    expect(en).toBe(normalizeAria('- paragraph: Session list read 1042 ms', cwd))
    const zh = normalizeAria('- paragraph: 会话列表读取 30 毫秒', cwd)
    expect(zh).toContain('会话列表读取 {{duration}}')
    expect(normalizeAria("- paragraph: 'Session list read aloud 30 ms'", cwd)).toContain('Session list read aloud 30 ms')
  })

  it('rejects malformed snapshots instead of partially normalizing them', () => {
    expect(() => normalizeAria('- group: [', cwd)).toThrow('invalid ARIA snapshot')
  })

  it('normalizes localized statistics without touching localized prose', () => {
    const snapshot = '- group "本轮用时和速度":\n  - button "用时 2分42秒"\n- paragraph: 用时 2分42秒\n- group "消息时间与速度": 9月25日 12:34'
    const result = normalizeAria(snapshot, cwd)
    expect(result).toContain('{{duration}}')
    expect(result).toContain('{{clock}}')
    expect(result).toContain('- paragraph: 用时 2分42秒')
  })

  it('normalizes the trailing relative-time label on dated session rows', () => {
    const snapshot = '- tree "Sessions":\n  - treeitem "Use the read tool twice now" [selected]\n  - treeitem "Plan a small change 2min"\n- treeitem "Standalone row 5min" [selected]\n- paragraph: Plan a small change 2min'
    const result = normalizeAria(snapshot, cwd)
    expect(result).toContain('Use the read tool twice {{ago}}')
    expect(result).toContain('Plan a small change {{ago}}')
    expect(result).toContain('Standalone row {{ago}}')
    expect(result).toContain('- paragraph: Plan a small change 2min')
    const drifted = snapshot.replace('twice now', 'twice 1min').replace('change 2min"', 'change 3min"').replace('row 5min', 'row 4h')
    expect(normalizeAria(drifted, cwd)).toBe(result)
    expect(normalizeAria(snapshot.replace('read', 'write'), cwd)).not.toBe(result)
  })

  it('normalizes live durations inside the background-jobs list only', () => {
    const snapshot = '- list "Background jobs":\n  - listitem: bash sleep 45 running 0s\n  - listitem: "bash sleep 45 signal: SIGTERM 0s"\n- paragraph: bash sleep 45 running 0s'
    const result = normalizeAria(snapshot, cwd)
    expect(result).toContain('bash sleep 45 running {{duration}}')
    expect(result).toContain('SIGTERM {{duration}}')
    expect(result).toContain('- paragraph: bash sleep 45 running 0s')
    expect(normalizeAria(snapshot.replace('running 0s', 'running 3s').replace('SIGTERM 0s', 'SIGTERM 3s'), cwd)).toBe(result)
  })

  it('redacts same-day wake stamps and turn durations while keeping dated prose', () => {
    const snapshot = [
      '- button "Continuing goal 18:03":',
      '  - text: Continuing goal',
      '  - time: 18:03',
      '- button "Plugin status updated 9/1 13:31":',
      '  - time: 9/1 13:31',
      '- button "Completed in 5s":',
      '  - text: Completed in 5s',
      '- button "已完成，用时 1分2秒"',
      '- paragraph: deadline 18:03',
    ].join('\n')
    const result = normalizeAria(snapshot, cwd)
    expect(result).toContain('button \\"Continuing goal {{clock}}\\"')
    expect(result).toContain('time: "{{clock}}"')
    expect(result).toContain('Plugin status updated 9/1 13:31')
    expect(result).toContain('time: 9/1 13:31')
    expect(result).toContain('Completed in {{duration}}')
    expect(result).toContain('已完成，用时 {{duration}}')
    expect(result).toContain('deadline 18:03')
    expect(normalizeAria(snapshot.replace('18:03', '19:04').replace('5s', '6s'), cwd)).toBe(result)
    expect(normalizeAria(snapshot.replace('9/1 13:31', '9/2 13:31'), cwd)).not.toBe(result)
  })

  it('keeps an inherited clock scope on dated reminder time scalars', () => {
    const snapshot = [
      '- list "Active reminders":',
      '  - listitem:',
      '    - time: Aug 25, 2099, 19:59',
      '  - listitem:',
      '    - time: 18:03',
      '- time: 9/1 13:31',
    ].join('\n')
    const result = normalizeAria(snapshot, cwd)
    expect(result).toContain('time: "Aug 25, 2099, {{clock}}"')
    expect(result).toContain('time: "{{clock}}"')
    expect(result).toContain('- time: 9/1 13:31')
  })

  const cases = JSON.parse(readFileSync(new URL('../../../packages/test-support/session-snapshot/tests/fixtures/comparison-cases.json', import.meta.url), 'utf8')) as {
    name: string
    left: unknown
    right: unknown
    equal: boolean
  }[]
  it.each(cases.filter(item => !item.equal))('preserves shared negative control: $name', ({ left, right }) => {
    const aria = (value: unknown) => `- paragraph: ${JSON.stringify(JSON.stringify(value))}`
    expect(normalizeAria(aria(left), cwd)).not.toBe(normalizeAria(aria(right), cwd))
  })
})
