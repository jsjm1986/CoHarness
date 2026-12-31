import { BrowserProfileError, type AuthorizedBrowserProfile, BrowserProfileId } from '@deepseek-ai/dsh-browser-profile'
import type { ProjectQuestionWork } from '@deepseek-ai/dsh-user-questions'
import type { ProjectQuestionChoices } from '@deepseek-ai/dsh-user-questions/types'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'

/** A name supplied by the user. Only a Runtime-authorized ID can select a browser. */
export interface ProfileName {
  readonly requestedName: string
  readonly scope?: 'system' | 'user'
  readonly confirmedId?: BrowserProfileId
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/gu, ' ').toLowerCase()
}

/**
 * Read an explicit profile instruction, never a site tag, page title or incidental name.
 * @param text - ordinary user or scheduled instruction, without browser results.
 * @returns the requested full name, an empty name for conflicting selections, or no selection.
 */
export function requestedProfile(text: string): ProfileName | undefined {
  if (!/身份|浏览器|\b(?:profile|identity)\b/iu.test(text)) return
  let choice: ProfileName | undefined
  const verbs = /使用|用|选择|切换到|\b(?:use|using|with|select|switch to)\b|^(?=(?:浏览器身份|browser profile)\s*[:：])/gimu
  for (const match of text.matchAll(verbs)) {
    const start = match.index
    if (/(?:不|别|禁止|不要|无需|勿|not|never|don't|don’t|avoid)\s*$/iu.test(text.slice(Math.max(0, start - 12), start))) continue
    // The Gateway limits a display name to 80 characters. Only parse the adjacent phrase.
    const end = start + match[0].length
    const tail = text.slice(end, end + 180).trimStart()
      .replace(/^(?:the |my |指定的?|名为|内置\s*)/iu, '')
      .replace(/^(?:saved |已保存的)/iu, '')
      .replace(/^(?:browser use(?:\s*插件)?|浏览器)的\s*/iu, '')
    const prefix = /^(公共|共享|个人|shared |public |personal )?(?:浏览器身份|身份|(?:browser )?(?:profile|identity)\b|浏览器(?=[「“"'‘]))/iu.exec(tail)
    const value = prefix ? tail.slice(prefix[0].length).replace(/^\s*(?:名为|named |called |[:：])?\s*/iu, '') : tail
    const quoted = /^(?:「[^」\n]+」|“[^”\n]+”|‘[^’\n]+’|"[^"\n]+"|'[^'\n]+')/u.exec(value)
    let raw: string
    if (quoted) {
      const after = value.slice(quoted[0].length)
      if (!prefix && !/^(?:这个|的)?\s*(?:浏览器身份|身份|浏览器|(?:browser )?(?:profile|identity)\b)/iu.test(after)) continue
      if (/^\s*(?:或|和|or\b|and\b)\s*[「“"'‘]/iu.test(after)) return { requestedName: '' }
      raw = quoted[0].slice(1, -1)
    } else if (prefix) {
      // A general reference to selecting an identity is not a second name.
      if (/^(?:身份|identity)$/iu.test(prefix[0])) continue
      const endOfName = /[,，。;；\n]|\.(?=\s|$)|打开|访问|查看|进入|登录|操作|\s+(?:to\b|(?:and )?(?:open|visit)\b|for\b|https?:)/iu.exec(value)
      raw = value.slice(0, endOfName?.index)
    } else {
      const bare = /^[^,，。;；\n]+?(?=这个浏览器身份|浏览器身份| browser profile\b)/iu.exec(value)
      if (!bare) continue
      raw = bare[0]
    }
    const name = normalize(raw)
    if (!name) continue
    const qualifier = prefix?.[1]
    const scope = qualifier ? /个人|personal/iu.test(qualifier) ? 'user' : 'system' : undefined
    if (choice && (name !== choice.requestedName || scope !== choice.scope)) return { requestedName: '' }
    choice = { requestedName: name, ...(scope ? { scope } : {}) }
  }
  return choice
}

/**
 * Resolve only an unambiguous full name within the caller's authorized profiles.
 * @param choice - user selection for this instruction.
 * @param profiles - current Runtime list, including any human-only identities.
 * @returns the unique saved profile, or a reason to block all operations for this instruction.
 */
export function resolveProfile(
  choice: ProfileName, profiles: readonly AuthorizedBrowserProfile[],
): AuthorizedBrowserProfile | BrowserProfileError {
  const matches = profiles.filter(p => p.scope !== 'temporary' && (!choice.scope || p.scope === choice.scope)
    && normalize(p.displayName) === choice.requestedName)
  if (!choice.requestedName || matches.length > 1) {
    return new BrowserProfileError(
      '无法确定唯一身份，请在浏览器侧栏选择后重试。 Ambiguous profile. Select one in the browser sidebar and try again.', 'BROWSER_PROFILE_CONFLICT',
    )
  }
  const profile = matches[0]
  if (!profile || (choice.confirmedId && choice.confirmedId !== profile.id)) {
    return new BrowserProfileError(
      '当前空间找不到指定的浏览器身份，请核对全名和授权。 Profile unavailable in this space. Check the full name and access.', 'BROWSER_PROFILE_NOT_FOUND',
    )
  }
  if (!profile.allowAgentUse || (profile.engineKind && profile.engineKind !== 'chromium_lite')) {
    return new BrowserProfileError('指定的浏览器身份仅限人工操作。 This browser profile only allows manual control.', 'BROWSER_PROFILE_FORBIDDEN')
  }
  return profile
}

// Only a standalone availability annotation can be omitted from a proposed label.
const availability = /空闲(?:可用|[，,]\s*未被占用)?|未被占用|已占用|占用中|使用中|idle|available|occupied|in use|busy/u.source
const statusSuffix = new RegExp(
  String.raw`\s*(?:[（(](?:${availability})[)）]|[—–-]\s*(?:${availability})(?:\s*[(（](?:${availability})[)）])?)$`, 'u',
)

/**
 * Bind one selection to the catalog already listed in this instruction.
 * @param missing - unmatched prefix and any requested scope, if explicitly named.
 * @param profiles - identities authorized for the current instruction.
 * @param questions - original batch, including any explicit cancel action.
 * @returns The displayed question and a lookup restricted to its exact, confirmed names.
 */
export function profilePicker(
  missing: ProfileName | undefined, profiles: readonly AuthorizedBrowserProfile[], questions: readonly AskUserQuestionItem[],
): {
  question: AskUserQuestionItem & { options: NonNullable<AskUserQuestionItem['options']> }
  catalog: ProjectQuestionChoices
  confirm(answer: AskUserQuestionAnswer): ProfileName | undefined
} | undefined {
  const [question] = questions
  if (questions.length !== 1 || !question?.options || question.intent || question.multiSelect || missing?.requestedName === '') return
  const choices = new Map<string, ProfileName>()
  const bindings: ProjectQuestionChoices['options'][number][] = []
  const options: NonNullable<AskUserQuestionItem['options']> = []
  for (const option of question.options) {
    const label = normalize(option.label)
    if (missing && !label.startsWith(missing.requestedName)) {
      options.push(option)
      continue
    }
    // A status in model text can prompt a fresh choice, never establish the user's answer.
    // Always try the literal name first, including any parentheses it actually contains.
    let name = label
    let profile = resolveProfile({ ...missing, requestedName: name }, profiles)
    if (profile instanceof BrowserProfileError && profile.code === 'BROWSER_PROFILE_NOT_FOUND') {
      name = label.replace(statusSuffix, '')
      if (name === label) return
      profile = resolveProfile({ ...missing, requestedName: name }, profiles)
    }
    if (profile instanceof BrowserProfileError || choices.has(profile.displayName)) return
    if (missing && !name.startsWith(missing.requestedName)) return
    const status = profile.occupied ? { en: 'In use', zh: '使用中' } : { en: 'Available', zh: '空闲' }
    options.push({ label: profile.displayName, description: status.en, displayDescription: status })
    bindings.push({ label: option.label, name: profile.displayName, id: profile.id, scope: profile.scope, description: status })
    choices.set(profile.displayName, { ...missing, requestedName: name, confirmedId: profile.id })
  }
  if (choices.size < 2) return
  return {
    question: { ...question, options },
    catalog: { kind: 'browser-profile', questionId: question.id, options: bindings },
    confirm(answer: AskUserQuestionAnswer): ProfileName | undefined {
      const [reply] = answer.answers
      if (answer.answers.length !== 1 || reply?.id !== question.id || reply.custom !== undefined || reply.selected.length !== 1) return
      const [label] = reply.selected
      return label === undefined ? undefined : choices.get(label)
    },
  }
}

/**
 * Recover just the choice linked to this active continuation, including after a Host restart.
 * @param work - decisions in the current root conversation.
 * @param turn - admitted turn for the adopted reply.
 * @returns The pinned name and ID, a blocked selection, or no profile question in this turn.
 */
export function continuedProfile(work: Iterable<ProjectQuestionWork>, turn: number): ProfileName | undefined {
  let selected: ProfileName | undefined
  for (const item of work) {
    if (item.continuedTurn !== turn || item.choices?.kind !== 'browser-profile') continue
    const [option] = item.choices.options
    if (selected || !option || item.choices.options.length !== 1 || (option.scope !== 'system' && option.scope !== 'user')) {
      return { requestedName: '' }
    }
    selected = { requestedName: normalize(option.name), scope: option.scope, confirmedId: BrowserProfileId(option.id) }
  }
  return selected
}
