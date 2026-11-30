/** ARIA comparison preserves prose and only redacts measurements in named UI statistics. */
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'

type RuntimeScope = 'timing' | 'clock' | 'ago' | 'elapsed' | 'minute' | undefined

function runtimeScope(key: string): RuntimeScope {
  // A wake's <time> prints a bare HH:MM for same-day triggers — live wall
  // clock — while dated stamps ("9/1 13:31") are fixture-pinned and literal.
  if (key === 'time') return 'minute'
  if (/^group "(?:Message time and speed|消息时间与速度)"$/.test(key)) return 'clock'
  // The reply row's trailing label prints the late answer's wall-clock time.
  if (/^group "(?:Reply to earlier pending questions|Dismissed earlier pending questions|回答先前等待中的问题|放弃回答先前等待中的问题)"$/.test(key)) return 'clock'
  if (/^(?:group|dialog) "(?:Session statistics|会话统计|Turn time and speed|本轮用时和速度)"$/.test(key)) return 'timing'
  if (/^tree "(?:Sessions|会话|Subagent sessions|子代理会话|Search results|搜索结果)"$/.test(key)) return 'ago'
  if (/^list "(?:Background jobs|后台任务)"$/.test(key)) return 'elapsed'
  // Reminder rows print each next run in the reader's zone; the frozen page
  // clock keeps the offset stable, but the zone identifier itself varies with
  // the host tz database, so the stamp is volatile across platforms.
  if (/^list "(?:Active reminders|活动提醒)"$/.test(key)) return 'clock'
  return undefined
}

function normalizeMeasurement(value: string, scope: RuntimeScope): string {
  if (scope === undefined) return value
  if (scope === 'minute') {
    return value.replace(/^\d{1,2}:\d{2}$/, '{{clock}}')
  }
  if (scope === 'ago') {
    // Session rows date their trailing label against the live clock; a seeded
    // row's "now" drifts to "1min" and beyond as the suite runs.
    return value.replace(/(^|\s)(?:now|刚刚|\d+(?:min|h|d|mo|y)|\d+(?:个月|分钟|小时|天|年)|\d+(?:\.\d+)?s|\d+秒)(?: ago|前)?(?=["']?\s*(?:\[[^\]]*\]\s*)*$)/g, '$1{{ago}}')
  }
  if (scope === 'elapsed') {
    // Background-job rows print the live elapsed duration; the seeded command
    // text stays literal around it.
    return value.replace(/\d+h \d+m|\d+m \d+s|\d+(?:\.\d+)?s|\d+小时\d+分|\d+分\d+秒|\d+秒/g, '{{duration}}')
  }
  let result = value
    .replace(/\b(?:\d+d(?: \d+h(?: \d+m \d+s)?)?|\d+h \d+m \d+s|\d+m ?\d+s|\d+(?:\.\d+)?s|\d+(?:\.\d+)?ms)\b/g, '{{duration}}')
    .replace(/\b\d[\d,]*(?:\.\d+)? ms\b/g, '{{duration}}')
    .replace(/\d+(?:天(?:\d+小时(?:\d+分\d+秒)?)?|小时\d+分\d+秒|分\d+秒|(?:\.\d+)?秒)/g, '{{duration}}')
    .replace(/\d+(?:\.\d+)?(?= tok\/s(?!\w))/g, '{{throughput}}')
  if (scope === 'clock') {
    result = result
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '{{timestamp}}')
      .replace(/(?:\d{4}年)?\d{1,2}月\d{1,2}日 \d{2}:\d{2}/g, '{{clock}}')
      .replace(/(?:\d{4}-\d{1,2}-\d{1,2} |\d{1,2}\/\d{1,2}(?:\/\d{2,4})? )?\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AP]M)?/gi, '{{clock}}')
  }
  return result
}

function replacePath(value: string, path: string, token: string): string {
  if (path === '') return value
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return value.replace(new RegExp(`(?<![\\w/\\\\-])${escaped}(?![\\w.-])`, 'g'), token)
}

/** A declared temporary path (literal `path`) or its truncated form (`pattern`) to tokenize. */
export interface AriaPathDecl {
  readonly path?: string
  readonly pattern?: RegExp
  readonly token: string
}

/**
 * Normalize declared temporary paths and named timing groups without changing body text.
 * @param snapshot - Playwright's default YAML ARIA snapshot.
 * @param workspaceCwd - The scenario-owned temporary workspace.
 * @param paths - additional declared temporary paths, each replaced by its token;
 *   a `pattern` entry covers truncations that keep only the path's head.
 * @returns The same YAML, with changed scalars quoted and all other bytes retained.
 */
export function normalizeAria(
  snapshot: string,
  workspaceCwd: string,
  paths: readonly AriaPathDecl[] = [],
): string {
  const document = parseDocument(snapshot)
  if (document.errors.length > 0) throw new Error(`invalid ARIA snapshot: ${document.errors[0]!.message}`)
  const edits: { start: number; end: number; value: string }[] = []
  const base = workspaceCwd.split(/[\\/]/).pop() ?? ''
  const visit = (node: unknown, baseScope: RuntimeScope): void => {
    if (isScalar(node) && typeof node.value === 'string') {
      // A treeitem captured as the region root carries no `tree "Sessions"`
      // ancestor, so dated rows are also recognized by the role prefix alone.
      const scope = baseScope ?? (node.value.startsWith('treeitem ') ? 'ago' as const : undefined)
      let value = replacePath(node.value, workspaceCwd, '{{cwd}}')
      value = replacePath(value, base, '{{workspace}}')
      for (const { path, pattern, token } of paths) {
        value = replacePath(value, path ?? '', token)
        if (pattern !== undefined) value = value.replace(pattern, token)
      }
      // Minted session/agent ids reach prose (a child's parent-agent
      // instructions quote the parent id verbatim), so collapse them like
      // paths rather than leaving them to a scope. Bare uuids stay literal:
      // business identifiers are content, covered by seeded-history's
      // normalize-preserves-identifiers case.
      value = value.replace(/session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'session-{{uuid}}')
      // Loader entry ids for id-less rows are minted at random per boot
      // (EntryTree.ensureId); nested forms render as `<id>:<name>`.
      value = value.replace(/\b[0-9a-f]{8}:(?=\w)/g, '{{entry}}:')
      // Trajectory tooltips and similar chrome print seeded event times in
      // the runner's local zone (HH:MM:SS AM/PM); they are wall-clock output
      // even outside a timing group, while bare HH:MM deadlines in message
      // text stay literal.
      value = value.replace(/\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s*[AP]M/gi, '{{clock}}')
      // The compaction badge's ~N tokens is priced from seeded content that
      // embeds the workspace path, whose length varies by platform tmpdir.
      value = value.replace(/~\d[\d,]* tokens/g, '~{{tokens}} tokens')
      // Wake headers carry the trigger's live minute as the accessible-name
      // tail; a leading date ("9/1 13:31") pins the stamp and stays literal.
      value = value.replace(/(?<![\d/]) \d{1,2}:\d{2}(?="\s*(?:\[[^\]]*\])*\s*$)/g, ' {{clock}}')
      // The turn-process outcome label prints the turn's live wall-clock
      // duration; keep the label, redact the measurement.
      value = value.replace(/((?:Completed in|已完成，用时) )(?:\d+d(?: \d+h(?: \d+m \d+s)?)?|\d+h \d+m \d+s|\d+m ?\d+s|\d+(?:\.\d+)?s|\d+(?:\.\d+)?ms|\d+(?:天|小时|分|秒)[\d天小时分秒]*)/g, '$1{{duration}}')
      // Package-manager output inside install cards reports its own live
      // wall-clock total ("Done in 266ms"); the command text stays literal.
      value = value.replace(/Done in \d+(?:\.\d+)?m?s/g, 'Done in {{duration}}')
      // The computer section prints the last list read's live round-trip;
      // keep the label, redact the measurement.
      value = value.replace(/((?:Session list read|会话列表读取) )\d[\d,]*(?:\.\d+)? (?:ms|毫秒)/g, '$1{{duration}}')
      // The settings footer prints the build's product version; keep the
      // label, redact the value that changes with every release.
      value = value.replace(/(当前版本：|Current version: )\S+/g, '$1{{version}}')
      value = normalizeMeasurement(value, scope)
      if (value !== node.value) {
        if (node.range == null) throw new Error('ARIA scalar has no source range')
        edits.push({ start: node.range[0], end: node.range[1], value: JSON.stringify(value) })
      }
    } else if (isSeq(node)) {
      for (const item of node.items) visit(item, baseScope)
    } else if (isMap(node)) {
      for (const pair of node.items) {
        const declared = isScalar(pair.key) && typeof pair.key.value === 'string'
          ? runtimeScope(pair.key.value)
          : undefined
        // `time`'s bare-minute refinement only fills an unscoped position: an
        // inherited scope (the reminders list's volatile dated clock) keeps
        // ownership of the pair's value.
        const childScope = declared === 'minute' ? baseScope ?? 'minute' : declared ?? baseScope
        visit(pair.key, baseScope)
        visit(pair.value, childScope)
      }
    }
  }
  visit(document.contents, undefined)
  let result = snapshot
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end)
  }
  return result
}
