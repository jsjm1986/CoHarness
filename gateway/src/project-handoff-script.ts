/** Standalone project decisions and links from the original chat. */
export const projectHandoffScript = String.raw`
const root = document.querySelector('.handoff')
const refreshButton = document.querySelector('#refresh')
const notice = document.querySelector('#notice')
const decisions = document.querySelector('#decisions')
const progress = document.querySelector('#progress')
const selectors = new URLSearchParams()
const source = new URL(location.href)
for (const key of ['dshRuntime', 'dshTarget', 'dshNode']) {
  const value = source.searchParams.get(key)
  if (value !== null) selectors.set(key, value)
}
const focus = new URLSearchParams(location.hash.slice(1))
const decisionId = source.searchParams.get('decisionId') ?? focus.get('decision')
const sessionId = source.searchParams.get('sessionId') ?? focus.get('session')
const callId = source.searchParams.get('callId') ?? focus.get('call')
const single = decisionId !== null && sessionId !== null
if (single) {
  root.classList.add('compact')
  document.querySelector('#journal').hidden = true
  document.querySelector('#decisions-heading').hidden = true
  const all = document.createElement('a')
  const link = new URLSearchParams(selectors)
  link.set('dshPrincipal', root.dataset.principal)
  if (source.searchParams.has('dshLang')) link.set('dshLang', document.documentElement.lang === 'en' ? 'en' : 'zh')
  all.href = source.pathname + '?' + link
  all.target = '_blank'
  all.rel = 'noopener'
  all.className = 'navigation-action'
  all.textContent = t.all
  root.querySelector('header').append(all)
}
const headers = { 'x-dsh-expected-principal-id': root.dataset.principal, accept: 'application/json' }
let refreshing = false
let writing = false
let denied = false
let rows = []
const receipts = new Map()
const uncertain = new Map()

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}
function button(label, action, secondary = false) {
  const element = node('button', label, secondary ? 'secondary' : undefined)
  element.type = 'button'
  element.addEventListener('click', action)
  return element
}
function api(path, filter) {
  const query = new URLSearchParams(selectors)
  if (filter) query.set('sessionId', filter)
  return path + '?' + query
}
async function readResponse(response) {
  if (response.ok) return response.json()
  const error = await response.json().catch(() => ({}))
  throw Object.assign(new Error('HTTP ' + response.status), { status: response.status, code: error.error })
}
function accessChanged(error) {
  return error.status === 401 || error.status === 403 || error.code === 'account-changed'
}
function clearAuthority() {
  denied = true
  rows = []
  receipts.clear()
  uncertain.clear()
  progress.replaceChildren()
  decisions.replaceChildren()
  notice.textContent = t.denied
  refreshButton.disabled = true
}
function progressEntry(entry) {
  const article = node('article')
  if (entry.content.summary) article.append(node('p', entry.content.summary))
  for (const key of ['decided', 'done', 'doing', 'blocked']) {
    const items = entry.content.sections[key]
    if (!items.length) continue
    const list = node('ul')
    for (const item of items) list.append(node('li', item.text))
    article.append(node('h3', t[key]), list)
  }
  return article
}
function showProgress(page) {
  progress.replaceChildren()
  if (page.current) progress.append(progressEntry(page.current))
  for (const entry of page.periods) {
    const details = node('details')
    details.append(node('summary', entry.periodKey || entry.generatedAt), progressEntry(entry))
    progress.append(details)
  }
  if (!progress.hasChildNodes()) progress.textContent = t.noProgress
}
function questionField(form, q, ordinal) {
  const group = node('fieldset')
  group.append(node('legend', q.question))
  if (q.detail) group.append(node('p', q.detail))
  const options = []
  function choice(label, description) {
    const item = node('label', undefined, 'choice')
    const control = node('input')
    control.type = q.multiSelect ? 'checkbox' : 'radio'
    control.name = 'choice-' + ordinal
    const words = node('span', label)
    if (description) words.append(node('small', ' — ' + description))
    item.append(control, words)
    group.append(item)
    return control
  }
  for (const option of q.options || []) options.push([choice(option.label, option.description), option.label])
  const customLabel = node('label', t.other, 'custom')
  const custom = node('input')
  custom.type = 'text'
  const customChoice = options.length ? choice(t.other) : null
  if (customChoice) {
    custom.setAttribute('aria-label', t.other)
    group.append(custom)
    custom.addEventListener('input', () => { if (custom.value.trim()) customChoice.checked = true })
  } else {
    customLabel.append(custom)
    group.append(customLabel)
  }
  const issue = node('p', undefined, 'errors')
  issue.setAttribute('role', 'alert')
  group.append(issue)
  group.addEventListener('input', () => { issue.textContent = ''; group.removeAttribute('aria-invalid') })
  form.append(group)
  return () => {
    const selected = options.filter(([input]) => input.checked).map(([, label]) => label)
    const text = (!customChoice || customChoice.checked) ? custom.value.trim() : ''
    if ((!selected.length && !text) || (customChoice?.checked && !text)) {
      issue.textContent = t.answerRequired
      group.setAttribute('aria-invalid', 'true')
      const invalidInput = customChoice?.checked ? custom : options[0]?.[0] || custom
      invalidInput.focus()
      return null
    }
    return { id: q.id, selected, ...(text ? { custom: text } : {}) }
  }
}
function operationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
function command(row, name, payload) {
  return { name, body: { sessionId: row.sessionId, expectedVersion: row.version, operationId: operationId(), ...payload } }
}
function decisionCard(row) {
  const article = node('article')
  article.dataset.decision = row.decisionId
  const headline = node('h3', row.historical ? t.history : t[row.state])
  article.append(headline, node('p', t.session + ' · ' + row.sessionId, 'source muted'))
  if (!row.historical && row.state !== 'adopted') {
    if (row.continuation === 'needs-review') article.append(node('p', t['needs-review'], 'status'))
    else if (row.state === 'received') article.append(node('p', t.awaitingUse, 'status'))
  }
  if (!row.historical && row.state === 'adopted') {
    article.append(node('p', t[row.continuation], 'status'))
    if (!single && selectors.has('dshNode')) {
      const origin = new URL('/', source)
      origin.search = selectors.toString()
      origin.searchParams.set('dshPrincipal', root.dataset.principal)
      const hint = new URLSearchParams({ projectDecisionRoot: row.rootSessionId })
      for (const [key, value] of origin.searchParams) hint.set(key, value)
      origin.hash = hint.toString()
      const link = node('a', t.openSource, 'navigation-action')
      link.href = origin.href
      article.append(link)
    }
  }
  if (row.answer) {
    const author = row.answer.actorDisplayName || t.member + ' ' + row.answer.actorUserId
    article.append(node('p', t.receipt + ' · ' + t.version + ' ' + row.answer.version + ' · ' + author, 'receipt'))
  }
  else article.append(node('p', t.version + ' ' + row.version, 'meta'))
  const confirmed = receipts.get(row.decisionId)
  if (confirmed) {
    const version = confirmed.version === row.version ? '' : ' · ' + t.version + ' ' + confirmed.version
    article.append(node('p', t.submission + ' · ' + confirmed.submissionId + version, 'receipt'))
  }
  const pending = uncertain.get(row.decisionId)
  if (pending) {
    article.append(node('p', t.uncertain), button(t.check, () => submit(row, pending)))
    return article
  }
  const form = node('form')
  if (row.canAnswer) {
    const readers = row.questions.map((q, index) => questionField(form, q, index))
    const send = node('button', t.answer)
    send.type = 'submit'
    form.append(send)
    form.addEventListener('submit', event => {
      event.preventDefault()
      const answers = []
      for (const read of readers) {
        const answer = read()
        if (!answer) return
        answers.push(answer)
      }
      void submit(row, command(row, 'answer', { answers }))
    })
    article.append(form)
  } else {
    for (const question of row.questions) {
      article.append(node('h3', question.question))
      if (question.detail) article.append(node('p', question.detail))
      const answer = row.answer?.answers.find(item => item.id === question.id)
      if (answer) article.append(node('p', [...answer.selected, ...(answer.custom ? [answer.custom] : [])].join(' · ')))
      else if (question.options?.length) {
        const list = node('ul')
        for (const option of question.options) list.append(node('li', option.label))
        article.append(list)
      }
    }
    if (!row.canWrite) article.append(node('p', t.readOnly, 'muted'))
  }
  if (row.canWithdraw) article.append(button(t.withdraw, () => submit(row, command(row, 'withdraw', {})), true))
  if (row.canVoid) {
    const admin = node('details'), panel = node('form'), label = node('label', t.reason), reason = node('input')
    reason.type = 'text'
    reason.required = true
    label.append(reason)
    const send = node('button', t.void, 'secondary')
    send.type = 'submit'
    panel.append(label, send)
    panel.addEventListener('submit', event => {
      event.preventDefault()
      if (!reason.value.trim()) { reason.setCustomValidity(t.reasonRequired); reason.reportValidity(); return }
      void submit(row, command(row, 'void', { reason: reason.value.trim() }))
    })
    reason.addEventListener('input', () => reason.setCustomValidity(''))
    admin.append(node('summary', t.void), panel)
    article.append(admin)
  }
  return article
}
function render() {
  decisions.replaceChildren()
  const adopted = document.createDocumentFragment()
  for (const row of rows) {
    if ((row.historical || row.state === 'adopted') && !single) adopted.append(decisionCard(row))
    else decisions.append(decisionCard(row))
  }
  if (!decisions.hasChildNodes()) decisions.textContent = single ? t.noDecision : t.empty
  if (adopted.childElementCount) {
    const earlier = node('details')
    earlier.append(node('summary', t.earlier + ' (' + adopted.childElementCount + ')'), adopted)
    decisions.append(earlier)
  }
}
function controls(disabled) {
  refreshButton.disabled = disabled
  decisions.querySelectorAll('input, button').forEach(control => { control.disabled = disabled })
}
async function refresh(message = '') {
  if (refreshing || writing || denied) return
  refreshing = true
  notice.classList.remove('announced')
  controls(true)
  try {
    const tasks = [fetch(api('/account/api/project-decisions', single ? sessionId : null), { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) }).then(readResponse)]
    if (!single) tasks.push(fetch(api('/account/api/progress'), { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) }).then(readResponse))
    const [list, journal] = await Promise.allSettled(tasks)
    if ([list, journal].some(item => item?.status === 'rejected' && accessChanged(item.reason))) { clearAuthority(); return }
    if (journal?.status === 'fulfilled') showProgress(journal.value)
    else if (journal) progress.textContent = t.failed
    if (list.status === 'rejected') {
      rows = []
      decisions.textContent = t.failed
    } else {
      rows = list.value.decisions.filter(row => !single || matchesSource(row))
      render()
    }
    notice.textContent = message
  } finally { refreshing = false; if (!denied) controls(false) }
}
async function submit(row, operation) {
  if (writing || refreshing || denied) return
  writing = true
  controls(true)
  notice.classList.remove('announced')
  notice.textContent = t.saving
  let stale = false
  try {
    const path = '/account/api/project-decisions/' + encodeURIComponent(row.decisionId) + '/' + operation.name
    const result = await fetch(api(path), { method: 'POST', signal: AbortSignal.timeout(20000), headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(operation.body) }).then(readResponse)
    uncertain.delete(row.decisionId)
    receipts.set(row.decisionId, result.receipt)
    rows = rows.map(item => item.decisionId === row.decisionId ? result.decision : item)
    render()
    notice.classList.add('announced')
    notice.textContent = t.receipt + ' · ' + t.version + ' ' + result.receipt.version
  } catch (error) {
    if (accessChanged(error)) clearAuthority()
    else if (error.status === 404 || error.status === 409) {
      uncertain.delete(row.decisionId)
      stale = true
    } else if (error.status === 400) {
      if (uncertain.delete(row.decisionId)) render()
      notice.textContent = t.invalid
    }
    else {
      uncertain.set(row.decisionId, operation)
      render()
      notice.textContent = t.uncertain
    }
  } finally {
    writing = false
    if (stale) await refresh(t.conflict)
    else if (!denied) controls(false)
  }
}
refreshButton.addEventListener('click', () => void refresh())
window.addEventListener('pagehide', event => {
  if (event.persisted) {
    progress.textContent = decisions.textContent = t.loading
    notice.textContent = ''
  }
})
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
function matchesSource(row) {
  return row.decisionId === decisionId && row.sessionId === sessionId && row.callId === callId
}
const initial = document.querySelector('#original-decision')
if (single && initial) {
  const authorized = JSON.parse(initial.content.textContent)
  initial.remove()
  rows = authorized && matchesSource(authorized) ? [authorized] : []
  render()
} else void refresh()
`
