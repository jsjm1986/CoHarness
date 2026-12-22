import { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } from './password.ts'
import type { SessionSharePublicInfo } from './session-shares.ts'
import type { StewardRescueEntry } from './steward-rescue-url.ts'

/** Enforced on executable application pages that only open as top-level documents. */
export const TOP_LEVEL_FRAME_POLICY = "frame-ancestors 'none'"

/** Escape one value before inserting it into Gateway-owned HTML. */
export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/** The two languages the gateway-owned gate pages can render. */
export type GatePageLanguage = 'zh' | 'en'

/** Cookie the admin language selector writes so pre-auth pages can follow the same choice. */
export const GATE_LANG_COOKIE = 'hgw_lang'

/**
 * Read the admin display language off a request's Cookie header.
 * @param cookieHeader - the raw Cookie header value.
 * @returns `'en'` when the cookie selects English, else the default `'zh'`.
 */
export function gateLanguage(cookieHeader: string | undefined): GatePageLanguage {
  return (cookieHeader ?? '').split(';').some(part => part.trim() === `${GATE_LANG_COOKIE}=en`) ? 'en' : 'zh'
}

const GATE_COPY = {
  zh: {
    loginTitle: '登录 - COHARNESS', username: '用户名', password: '密码', signIn: '登录',
    passwordTitle: '修改密码 - COHARNESS', passwordHeading: '请设置新密码',
    newPassword: '新密码（至少 8 位）', saveContinue: '保存并继续',
    currentPassword: '当前密码', passwordIncorrect: '当前密码错误',
    passwordStateChanged: '暂时无法确认当前登录状态，请重试',
    loginLocked: '尝试过于频繁，请 10 分钟后再试', loginInvalid: '用户名或密码错误',
    loginBusy: '登录服务繁忙，请稍后重试',
    passwordTooShort: '密码至少 {min} 位',
    passwordTooLong: '密码最多 {max} 位',
    waitingTitle: '正在启动 - COHARNESS', waitingHeading: '正在启动您的工作台…',
    waitingBody: '正在准备工作台服务，页面会自动连接。', waitingProgress: '工作台启动进度',
    waitingHint: '通常需要几秒钟，页面会自动刷新。',
    observingHeading: '正在确认工作台状态…', observingBody: '启动请求已发出，正在确认原工作环境是否就绪。',
    observingHint: '无需重复启动；就绪后会自动打开。',
    stoppedTitle: '工作台已停止 - COHARNESS', stoppedHeading: '工作台已手动停止',
    stoppedBody: '后台请求不会自动启动。您可以主动启动并打开工作台。', stoppedStart: '启动并打开', stoppedHandoff: '查看项目进展与待决事项',
    startFailureTitle: '无法打开工作台 - COHARNESS', startFailureHeading: '工作台未能打开',
    startFailureBusy: '电脑暂时繁忙，启动尚未完成。请稍后重试',
    startFailureAccount: '此电脑的运行账号尚未就绪，请联系管理员检查配置',
    startFailureDenied: '您当前没有此工作环境的使用权限，请联系管理员',
    startFailureUnavailable: '当前电脑或工作环境暂时不可用，请稍后重试或联系管理员',
    startFailureChanged: '此工作环境的状态已变化，请返回空间列表检查后再试',
    startFailureInvalid: '启动信息无效，请返回空间列表重新选择工作环境',
    startFailureUnknown: '启动未能完成，请返回空间列表检查状态或联系管理员',
    startFailurePending: '暂时无法确认启动结果。后台启动可能仍在继续，请在空间列表查看原工作环境的状态。',
    startFailureRetry: '重试启动', startFailureChoose: '返回空间列表',
    handoffAccountChanged: '登录账号已更换', handoffAccountHelp: '请从当前账号的空间列表重新打开项目。',
    environmentsTitle: '选择工作环境 - COHARNESS', environmentsHeading: '选择工作环境',
    environmentsBody: '每个标签页保留自己的工作环境，可在新标签页中并行打开其他环境',
    environmentsPersonal: '个人空间', environmentsOpen: '打开工作台', environmentsMore: '更多环境',
    environmentsEmpty: '尚未分配可用环境，请联系管理员',
    environmentsRescue: '独立维护入口', environmentsRescueOpen: '进入维护（新标签页）', environmentsRescueFallback: '隧道备用（新标签页）',
    environmentsRescueConsole: '打开独立救援台（新标签页）',
    environmentsRescueBody: '使用独立认证，不启动或切换受管工作台。请收藏节点地址，主系统故障时直接访问。',
  },
  en: {
    loginTitle: 'Sign in - COHARNESS', username: 'Username', password: 'Password', signIn: 'Sign in',
    passwordTitle: 'Change password - COHARNESS', passwordHeading: 'Set a new password',
    newPassword: 'New password (at least 8 characters)', saveContinue: 'Save and continue',
    currentPassword: 'Current password', passwordIncorrect: 'The current password is incorrect.',
    passwordStateChanged: 'Your current sign-in could not be confirmed. Try again.',
    loginLocked: 'Too many attempts; try again in 10 minutes.', loginInvalid: 'Incorrect username or password.',
    loginBusy: 'Sign-in is busy. Try again shortly.',
    passwordTooShort: 'Password must be at least {min} characters.',
    passwordTooLong: 'Password must be at most {max} characters.',
    waitingTitle: 'Starting - COHARNESS', waitingHeading: 'Starting your workbench…',
    waitingBody: 'Preparing the workbench service; this page connects automatically.', waitingProgress: 'Workbench startup progress',
    waitingHint: 'This usually takes a few seconds; the page refreshes itself.',
    observingHeading: 'Checking your workbench…', observingBody: 'The start request was sent. Checking whether the selected environment is ready.',
    observingHint: 'No need to start again; this page opens the workbench when it is ready.',
    stoppedTitle: 'Workbench stopped - COHARNESS', stoppedHeading: 'The workbench was stopped manually',
    stoppedBody: 'Background requests will not start it. Start it yourself to open the workbench.', stoppedStart: 'Start and open', stoppedHandoff: 'View project progress and decisions',
    startFailureTitle: 'Unable to open the workbench - COHARNESS', startFailureHeading: 'The workbench could not open',
    startFailureBusy: 'This computer is busy and startup has not completed. Try again later.',
    startFailureAccount: 'The runtime account on this computer is not ready. Ask an administrator to check its configuration.',
    startFailureDenied: 'You do not currently have access to this environment. Contact an administrator.',
    startFailureUnavailable: 'This computer or environment is temporarily unavailable. Try later or contact an administrator.',
    startFailureChanged: 'The environment state has changed. Check it in the space list before trying again.',
    startFailureInvalid: 'The startup information is invalid. Choose the environment again from the space list.',
    startFailureUnknown: 'Startup did not complete. Check its state in the space list or contact an administrator.',
    startFailurePending: 'The startup result is still unknown. Startup may continue in the background. Check the original environment in the space list.',
    startFailureRetry: 'Retry startup', startFailureChoose: 'Back to spaces',
    handoffAccountChanged: 'The signed-in account has changed', handoffAccountHelp: 'Reopen the project from your current account’s space list.',
    environmentsTitle: 'Choose an environment - COHARNESS', environmentsHeading: 'Choose an environment',
    environmentsBody: 'Each tab keeps its own environment. Open another environment in a new tab to work in parallel.',
    environmentsPersonal: 'Personal space', environmentsOpen: 'Open workbench', environmentsMore: 'More environments',
    environmentsEmpty: 'No environment is assigned. Contact your administrator.',
    environmentsRescue: 'Independent maintenance', environmentsRescueOpen: 'Enter maintenance (new tab)', environmentsRescueFallback: 'Backup tunnel (new tab)',
    environmentsRescueConsole: 'Open rescue console (new tab)',
    environmentsRescueBody: 'Sign in independently, without starting or switching a managed workbench. Bookmark node addresses for main-system outages.',
  },
} as const

/**
 * The CoHarness firefly mark inlined for gate pages. Ink rides `currentColor`;
 * wing and face cutouts use the card white; the lamp, halo, and ember dots use
 * the brand accent.
 */
const BRAND_MARK = '<svg viewBox="0 0 64 64" fill="none" aria-hidden="true" width="28" height="28">'
  + '<ellipse cx="20" cy="26" rx="10.5" ry="5.5" fill="#fff" stroke="currentColor" stroke-width="2.6" transform="rotate(-28 20 26)"/>'
  + '<ellipse cx="44" cy="20" rx="10.5" ry="5.5" fill="#fff" stroke="currentColor" stroke-width="2.6" transform="rotate(-36 44 20)"/>'
  + '<path d="M26 14 q-3.5-6-9.5-7.5 M30.5 12.5 q-.5-7-4.5-11" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>'
  + '<circle cx="41" cy="44.5" r="13" fill="#2563eb" opacity=".14"/>'
  + '<circle cx="29" cy="19" r="6.8" fill="currentColor"/>'
  + '<ellipse cx="33.5" cy="30.5" rx="7" ry="10" fill="currentColor" transform="rotate(16 33.5 30.5)"/>'
  + '<ellipse cx="40" cy="44" rx="6.4" ry="7.2" fill="#2563eb" transform="rotate(16 40 44)"/>'
  + '<circle cx="38.5" cy="42.5" r="1.8" fill="#fff" opacity=".8"/>'
  + '<circle cx="52" cy="38.5" r="1.7" fill="#2563eb"/><circle cx="53.5" cy="47" r="1.3" fill="#2563eb"/><circle cx="47" cy="53.5" r="1.5" fill="#2563eb"/>'
  + '<circle cx="26.6" cy="18.5" r="1.5" fill="#fff"/></svg>'

/** The gate-page brand lockup: firefly mark plus the COHARNESS wordmark. */
const BRAND_LOCK = `${BRAND_MARK}<span class="brand-word">COHARNESS</span>`

/** The gate-page dictionary keys; `zh` is the source of truth. */
export type GateCopyKey = keyof (typeof GATE_COPY)['zh']

/**
 * Bind the gate-page dictionary to one language.
 * @param language - the display language to read.
 * @returns a translate seat; `{name}` placeholders interpolate from the parameters.
 */
export function gateCopy(language: GatePageLanguage): (key: GateCopyKey, parameters?: Record<string, string>) => string {
  const dictionary: Record<GateCopyKey, string> = GATE_COPY[language]
  return (key, parameters) => Object.entries(parameters ?? {}).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), dictionary[key])
}

/**
 * Render the small Gateway-owned document shell.
 * @param title - document title, escaped before insertion
 * @param body - trusted Gateway-owned body markup
 * @param head - trusted Gateway-owned metadata placed inside `head`
 * @param language - the gate-page display language.
 * @returns complete HTML document
 */
export function layout(title: string, body: string, head = '', language: GatePageLanguage = 'zh'): string {
  return `<!doctype html><html lang="${language === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="text-scale" content="scale">
<title>${escapeHtml(title)}</title>
${head}
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#f5f5f7;color:#1d1d1f;line-height:1.5;overflow-wrap:anywhere}
main{max-width:960px;margin:48px auto;padding:0 24px}
.card{background:#fff;border-radius:12px;padding:32px;box-shadow:0 1px 4px rgba(0,0,0,.08);margin-bottom:24px}
h1{font-size:1.375rem;margin:0 0 16px}h2{font-size:1.0625rem;margin:0 0 12px}
input,select{font:inherit;padding:8px 10px;border:1px solid #d2d2d7;border-radius:8px;margin:4px 8px 4px 0}
button{font:inherit;min-height:44px;padding:8px 16px;border:0;border-radius:8px;background:#0071e3;color:#fff;cursor:pointer;max-width:100%;overflow-wrap:anywhere}
:focus-visible{outline:3px solid #0071e3;outline-offset:3px}
button.danger{background:#d70015}
table{width:100%;border-collapse:collapse;font-size:0.875rem}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #e5e5ea}
.error{color:#d70015;margin:8px 0}.muted{color:#63636a;font-size:0.8125rem}
nav a{margin-right:16px;color:#0071e3;text-decoration:none}
.navigation-action{display:inline-flex;align-items:center;min-width:44px;min-height:44px}
.brand{display:flex;align-items:center;gap:10px;margin:0 0 18px;font-size:0.9375rem}
.brand svg{display:block;flex-shrink:0}
.brand .brand-word{font-weight:600;letter-spacing:.05em}
.brand.center{justify-content:center}
.card.auth-card{margin:80px auto}
@media(max-width:480px){main{margin:24px auto;padding:0 12px}.card{padding:20px}.card.auth-card{margin:24px auto}}
</style></head><body><main>${body}</main></body></html>`
}

const AUTH_STYLES = `<style>
.auth-field{display:block;margin:16px 0}.auth-field span{display:block;margin-bottom:6px;font-size:0.875rem}
.auth-field input{box-sizing:border-box;width:100%;min-height:44px;margin:0}
.auth-submit{box-sizing:border-box;width:100%;min-height:44px}
</style>`

/**
 * Render the refusal for a project link belonging to a different signed-in member.
 * @param language - current account page language.
 * @returns a local environment-directory link without any previous project data.
 */
export function handoffAccountChangedPage(language: GatePageLanguage): string {
  const t = gateCopy(language)
  return layout(t('handoffAccountChanged'), `<section class="card"><h1>${t('handoffAccountChanged')}</h1><p>${t('handoffAccountHelp')}</p>
<a class="navigation-action" href="/?environments=1">${t('startFailureChoose')}</a></section>`, '', language)
}

/**
 * Render the existing sign-in form with its browser destination.
 * @param error - localized authentication failure, if any.
 * @param language - gate-page language.
 * @param returnTo - local UI address retained by the form; the HTTP handler validates it.
 * @returns the escaped sign-in document.
 */
export function loginPage(error = '', language: GatePageLanguage = 'zh', returnTo = '/'): string {
  const t = gateCopy(language)
  return layout(t('loginTitle'), `<div class="card auth-card" style="max-width:380px">
<h1 class="brand">${BRAND_LOCK}</h1>
${error === '' ? '' : `<p class="error" id="auth-error" role="alert">${escapeHtml(error)}</p>`}
<form method="post" action="/login">
<input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">
<label class="auth-field"><span>${t('username')}</span><input name="username" autocomplete="username" autocapitalize="none" spellcheck="false"${error === '' ? '' : ' aria-describedby="auth-error"'} required></label>
<label class="auth-field"><span>${t('password')}</span><input name="password" type="password" autocomplete="current-password"${error === '' ? '' : ' aria-describedby="auth-error"'} required></label>
<p><button class="auth-submit">${t('signIn')}</button></p>
</form></div>`, AUTH_STYLES, language)
}

/**
 * Render password setup or an ordinary password change with the selected work environment retained.
 * @param error - localized password validation failure, if any.
 * @param language - gate-page language.
 * @param returnTo - local UI address retained by the form; the HTTP handler validates it.
 * @param form - whether current password confirmation is required and which input was rejected.
 * @returns the escaped password-setup document.
 */
export function passwordPage(error = '', language: GatePageLanguage = 'zh', returnTo = '/',
  form: { requireCurrent?: boolean; invalid?: 'currentPassword' | 'password' } = {},
): string {
  const t = gateCopy(language)
  const invalid = ' aria-invalid="true" aria-describedby="auth-error"'
  return layout(t('passwordTitle'), `<div class="card auth-card" style="max-width:380px">
<div class="brand">${BRAND_LOCK}</div>
<h1>${t('passwordHeading')}</h1>
${error === '' ? '' : `<p class="error" id="auth-error" role="alert">${escapeHtml(error)}</p>`}
<form method="post" action="/account/password">
<input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">
${form.requireCurrent ? `<label class="auth-field" for="current-password"><span>${t('currentPassword')}</span><input id="current-password" name="currentPassword" type="password" autocomplete="current-password" maxlength="${MAX_PASSWORD_LENGTH}"${form.invalid === 'currentPassword' ? invalid : ''} required></label>` : ''}
<label class="auth-field" for="new-password"><span>${t('newPassword')}</span><input id="new-password" name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}"${form.invalid === 'password' ? invalid : ''} required></label>
<p><button class="auth-submit" type="submit">${t('saveContinue')}</button></p>
</form></div>`, AUTH_STYLES, language)
}

/**
 * Render the existing gate page; refresh only GET routes that cannot replay a start.
 * @param language - browser gate language.
 * @param mode - local startup or bounded read-only observation of an unknown remote result.
 * @returns a self-refreshing document retaining its current request URL.
 */
export function waitingPage(language: GatePageLanguage = 'zh', mode: 'start' | 'observe' = 'start'): string {
  const t = gateCopy(language)
  return layout(t('waitingTitle'), `<div class="card" style="max-width:380px;margin:80px auto;text-align:center">
<div role="status" aria-live="polite" aria-busy="true">
<div class="brand center">${BRAND_LOCK}</div>
<div class="startup-spinner" aria-hidden="true"></div>
<h1>${t(mode === 'observe' ? 'observingHeading' : 'waitingHeading')}</h1>
<p class="muted">${t(mode === 'observe' ? 'observingBody' : 'waitingBody')}</p>
<div class="startup-progress" role="progressbar" aria-label="${t('waitingProgress')}"><span></span></div>
<p class="muted startup-wait">${t(mode === 'observe' ? 'observingHint' : 'waitingHint')}</p>
</div></div>`,
  `<meta http-equiv="refresh" content="2"><style>
.startup-spinner{width:28px;height:28px;margin:0 auto 18px;border:3px solid #d2d2d7;border-top-color:#0071e3;border-radius:50%}
.startup-progress{height:6px;margin:18px 0 10px;overflow:hidden;border-radius:3px;background:#e5e5ea}
.startup-progress span{display:block;width:38%;height:100%;border-radius:inherit;background:#0071e3}
.startup-wait{margin-bottom:0}
@keyframes startup-spin{to{transform:rotate(360deg)}}
@keyframes startup-progress{0%{transform:translateX(-110%)}60%,100%{transform:translateX(290%)}}
@media (prefers-reduced-motion:no-preference){.startup-spinner{animation:startup-spin .8s linear infinite}.startup-progress span{animation:startup-progress 1.4s ease-in-out infinite}}
</style>`, language)
}

/**
 * Render an explicit, same-origin restart action without a polling refresh.
 * @param target - authenticated runtime selected by the Gateway request context.
 * @param language - account display language.
 * @param handoff - exact assignment of a standard shared project with account-owned handoff content.
 * @returns a page whose form is reauthorized when the user submits it.
 */
export function stoppedPage(target: import('./instances.ts').RuntimeTarget, language: GatePageLanguage = 'zh',
  handoff?: { runtimeId: string; nodeId: string; projectId: number; principalId: number }): string {
  const t = gateCopy(language)
  const action = target.runtimeId === undefined ? '/account/runtime/start'
    : `/account/runtime/start?dshRuntime=${encodeURIComponent(target.runtimeId)}`
  const handoffLink = handoff === undefined ? '' : '/account/project-handoff?' + new URLSearchParams({
    dshRuntime: handoff.runtimeId, dshTarget: `project:${String(handoff.projectId)}`, dshNode: handoff.nodeId, dshPrincipal: String(handoff.principalId),
  })
  const sourceReturn = !handoffLink ? '' : `<script type="module">
const hint = new URLSearchParams(location.hash.slice(1))
const verified = new URL(document.querySelector('[data-project-handoff]').href).searchParams
if (hint.has('projectDecisionRoot') && [...verified].every(([key,value]) => hint.get(key) === value)) {
  const form = document.querySelector('form'), action = new URL(form.action)
  action.hash = hint.toString()
  form.action = action.href
}
</script>`
  return layout(t('stoppedTitle'), `<div class="card">
<div class="brand">${BRAND_LOCK}</div>
<h1>${t('stoppedHeading')}</h1><p>${t('stoppedBody')}</p>
${handoffLink === '' ? '' : `<p><a class="navigation-action" data-project-handoff href="${escapeHtml(handoffLink)}">${t('stoppedHandoff')}</a></p>
`}<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="kind" value="${target.kind === 'user' ? 'personal' : 'project'}">
${target.kind === 'project' ? `<input type="hidden" name="projectId" value="${escapeHtml(String(target.id))}">` : ''}
<button type="submit">${t('stoppedStart')}</button></form></div>${sourceReturn}`, '', language)
}

/** Safe browser copy for a failed or incomplete workbench start. */
export type RuntimeStartFailureReason = 'busy' | 'account' | 'denied' | 'unavailable' | 'changed' | 'invalid' | 'unknown' | 'pending'

/** Original validated form selection; its action retains the tab's explicit Runtime query. */
export type RuntimeStartRetry = { action: string } & ({ kind: 'personal' } | { kind: 'project'; projectId: number })

/**
 * Render a startup failure without changing account scope or automatically retrying.
 * @param reason - safe localized explanation; internal exception details are never rendered.
 * @param retry - validated original form for a retryable failure, or null when the user must choose again.
 * @param language - browser gate language; defaults to Chinese.
 * @returns an HTML document retaining the original target in its optional POST form.
 */
export function runtimeStartFailurePage(reason: RuntimeStartFailureReason, retry: RuntimeStartRetry | null, language: GatePageLanguage = 'zh'): string {
  const t = gateCopy(language)
  const messages: Record<RuntimeStartFailureReason, GateCopyKey> = {
    busy: 'startFailureBusy', account: 'startFailureAccount', denied: 'startFailureDenied',
    unavailable: 'startFailureUnavailable', changed: 'startFailureChanged', invalid: 'startFailureInvalid', unknown: 'startFailureUnknown', pending: 'startFailurePending',
  }
  const form = retry === null ? '' : `<form method="post" action="${escapeHtml(retry.action)}">
<input type="hidden" name="kind" value="${retry.kind}">
${retry.kind === 'project' ? `<input type="hidden" name="projectId" value="${escapeHtml(String(retry.projectId))}">` : ''}
<button type="submit">${t('startFailureRetry')}</button></form>`
  return layout(t('startFailureTitle'), `<div class="card">
<div class="brand">${BRAND_LOCK}</div>
<h1>${t('startFailureHeading')}</h1><p role="alert">${t(messages[reason])}</p>
${form}<p><a class="navigation-action" href="/?environments=1">${t('startFailureChoose')}</a></p></div>`, '', language)
}

/**
 * Offer authorized assignments when an owner does not identify one Runtime.
 * @param page - one bounded metadata page; rendering starts no processes.
 * @param language - authenticated browser's gate-page language.
 * @param showComputer - include each managed Runtime's computer name.
 * @param rescueEntries - authorized independent destinations, including any console available on those nodes.
 * @returns escaped selection forms and independent links; neither rendering path starts processes.
 */
export function environmentsPage(page: import('./runtime-catalog.ts').RuntimeCatalogPage, language: GatePageLanguage = 'zh', showComputer = false,
  rescueEntries: readonly (StewardRescueEntry & { name: string })[] = []): string {
  const t = gateCopy(language)
  const rescueLink = (url: string, label: string) => `<a class="navigation-action" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
  const consoleUrl = rescueEntries.find(entry => entry.consoleUrl !== undefined)?.consoleUrl
  const consoleLink = consoleUrl === undefined ? '' : `<p>${rescueLink(consoleUrl, t('environmentsRescueConsole'))}</p>`
  const rescue = rescueEntries.length === 0 ? '' : `<section aria-labelledby="rescue-heading"><h2 id="rescue-heading">${t('environmentsRescue')}</h2>${consoleLink}<p>${t('environmentsRescueBody')}</p>${rescueEntries.map(entry => `<div class="card"><h3>${escapeHtml(entry.name)}</h3><p>${rescueLink(entry.publicUrl, t('environmentsRescueOpen'))}${entry.fallbackUrl === undefined ? '' : ` ${rescueLink(entry.fallbackUrl, t('environmentsRescueFallback'))}`}</p></div>`).join('')}</section>`
  const rows = page.items.map(item => `<div class="card"><h2>${escapeHtml(item.owner.kind === 'personal' ? t('environmentsPersonal') : item.owner.name)}</h2>
<p>${showComputer ? `${escapeHtml(item.node.name)} · ` : ''}Runtime ${escapeHtml(item.id.slice(0, 8))}</p>
<form method="post" action="/account/runtime/start?dshRuntime=${encodeURIComponent(item.id)}">
<input type="hidden" name="kind" value="${item.owner.kind}">
${item.owner.kind === 'project' ? `<input type="hidden" name="projectId" value="${item.owner.id}">` : ''}
<button type="submit">${t('environmentsOpen')}</button></form></div>`).join('')
  return layout(t('environmentsTitle'), `<h1>${t('environmentsHeading')}</h1><p>${t('environmentsBody')}</p>
${rescue}${rows || `<p>${t('environmentsEmpty')}</p>`}${page.nextCursor === null ? '' : `<a class="navigation-action" href="/?environments=1&amp;cursor=${encodeURIComponent(page.nextCursor)}">${t('environmentsMore')}</a>`}`, '', language)
}

function formatShareRemaining(expiresAtIso: string | undefined, language: GatePageLanguage): string {
  if (expiresAtIso === undefined) return ''
  const ms = Math.max(0, new Date(expiresAtIso).getTime() - Date.now())
  const mins = Math.max(1, Math.ceil(ms / 60_000))
  if (mins < 60) return language === 'en' ? `${String(mins)} min remaining` : `剩余约 ${String(mins)} 分钟`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) {
    return language === 'en'
      ? `${String(hours)}h ${remMins === 0 ? '' : `${String(remMins)}m `}remaining`
      : `剩余约 ${String(hours)} 小时${remMins === 0 ? '' : ` ${String(remMins)} 分钟`}`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return language === 'en'
    ? `${String(days)}d ${remHours === 0 ? '' : `${String(remHours)}h `}remaining`
    : `剩余约 ${String(days)} 天${remHours === 0 ? '' : ` ${String(remHours)} 小时`}`
}

/**
 * Render the landing and redemption gate for a time-bounded external session share link.
 * @param info - public share metadata resolved from the token.
 * @param options - redemption target, optional validation error, display language, and current login username.
 * @returns escaped HTML gate document with no-store safety.
 */
export function shareLandingPage(
  info: SessionSharePublicInfo,
  options: {
    readonly token?: string
    readonly error?: string
    readonly language: GatePageLanguage
    readonly loggedInUsername?: string
  },
): string {
  const { language, error, token, loggedInUsername } = options
  const en = language === 'en'
  const title = en ? 'Shared Session - COHARNESS' : '限时会话分享 - COHARNESS'
  const styles = `${AUTH_STYLES}<style>
.share-badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:0.8125rem;font-weight:500;margin-bottom:14px}
.share-badge.ro{background:#eef2ff;color:#3730a3}
.share-badge.rw{background:#fef3c7;color:#92400e}
.share-meta{background:#f5f5f7;border-radius:8px;padding:12px 14px;margin:14px 0;font-size:0.875rem}
.share-meta div{margin:4px 0}
.share-risk{background:#fffbeb;border:1px solid #fcd34d;color:#92400e;border-radius:8px;padding:10px 12px;margin:14px 0;font-size:0.8125rem}
</style>`

  if (info.status !== 'active') {
    const heading = info.status === 'revoked'
      ? (en ? 'Share Revoked' : '该会话分享已被撤销')
      : info.status === 'expired'
        ? (en ? 'Share Expired' : '该会话分享已过期')
        : info.status === 'disabled'
          ? (en ? 'Session Sharing Disabled' : '外部会话分享已停用')
          : (en ? 'Share Link Unavailable' : '分享链接无效或已失效')
    const detail = en
      ? 'This time-bounded session link can no longer be opened. Ask the sharer to create a new link if needed.'
      : '此限时会话授权已结束或无效。如需继续访问，请联系分享人重新发起限时分享。'
    return layout(title, `<div class="card auth-card" style="max-width:420px">
<div class="brand">${BRAND_LOCK}</div>
<h1>${escapeHtml(heading)}</h1>
<p class="muted">${escapeHtml(detail)}</p>
<p><a class="navigation-action" href="/">${en ? 'Return to COHARNESS' : '返回首页'}</a></p>
</div>`, styles, language)
  }

  const isRw = info.mode === 'rw'
  const modeLabel = isRw
    ? (en ? 'Interactive Collaboration (Read & Write)' : '对话协作（可发送消息与审批工具）')
    : (en ? 'Read-Only View' : '只读查看（仅查看与下载产物）')
  const scopeLabel = info.runtimeKind === 'project'
    ? (en ? `Project Space · ${info.projectName ?? 'Project'}` : `项目协作空间 · ${info.projectName ?? '项目'}`)
    : (en ? 'Personal Space' : '个人会话空间')
  const remaining = formatShareRemaining(info.expiresAt, language)
  const riskBox = isRw
    ? `<div class="share-risk">${escapeHtml(en
      ? 'This link delegates the sharer’s Runtime execution permission strictly within this single conversation until the timer expires or the share is revoked.'
      : '该链接在有效期内借用分享人的 Runtime 权限，仅限操作当前单一会话；无法访问其他会话、设置或终端，到期或被撤销后将立即断开。')}</div>`
    : `<div class="share-meta">${escapeHtml(en
      ? 'Read-only access to this single conversation and its produced artifacts.'
      : '只读模式：仅可查看当前单一会话记录、实时进展与下载产物，无法发送消息或修改状态。')}</div>`

  const meta = `<div class="share-meta">
<div><strong>${en ? 'Shared by:' : '分享人：'}</strong> ${escapeHtml(info.sharerDisplayName ?? '')}</div>
<div><strong>${en ? 'Space:' : '所属空间：'}</strong> ${escapeHtml(scopeLabel)}</div>
${info.sessionTitle ? `<div><strong>${en ? 'Conversation:' : '会话标题：'}</strong> ${escapeHtml(info.sessionTitle)}</div>` : ''}
${info.label ? `<div><strong>${en ? 'Note:' : '备注：'}</strong> ${escapeHtml(info.label)}</div>` : ''}
<div><strong>${en ? 'Authorization window:' : '授权时效：'}</strong> ${escapeHtml(remaining)}</div>
</div>`

  const actionUrl = token ? `/s/${encodeURIComponent(token)}/redeem` : '#'
  let actionHtml = ''
  if (info.audience === 'guest') {
    actionHtml = `<form method="post" action="${escapeHtml(actionUrl)}">
<label class="auth-field"><span>${en ? 'Display name (optional)' : '访客昵称（可选）'}</span><input name="guestName" maxlength="64" placeholder="${en ? 'External Guest' : '例如：外部协作者'}"></label>
${info.hasPasscode ? `<label class="auth-field"><span>${en ? 'Access passcode' : '访问口令'}</span><input name="passcode" type="password" maxlength="128" required></label>` : ''}
<p><button class="auth-submit" type="submit">${en ? 'Enter Shared Session' : '进入限时共享会话'}</button></p>
</form>`
  } else if (loggedInUsername === undefined) {
    const returnTo = token ? `/s/${encodeURIComponent(token)}` : '/'
    actionHtml = `<p class="muted">${escapeHtml(en
      ? `This share is restricted to CoHarness account @${info.targetUsername ?? ''}. Sign in first to continue.`
      : `此分享仅限指定系统账号 @${info.targetUsername ?? ''} 访问，请先登录后进入。`)}</p>
<p><a class="navigation-action" href="/login?returnTo=${encodeURIComponent(returnTo)}"><button type="button" class="auth-submit">${en ? 'Sign In to Continue' : '前往登录并进入'}</button></a></p>`
  } else if (info.targetUsername !== undefined && loggedInUsername !== info.targetUsername) {
    actionHtml = `<p class="error" role="alert">${escapeHtml(en
      ? `This share is restricted to @${info.targetUsername}, but you are signed in as @${loggedInUsername}.`
      : `此分享仅限账号 @${info.targetUsername} 访问，当前已登录账号为 @${loggedInUsername}。`)}</p>
<p><a class="navigation-action" href="/login?returnTo=${encodeURIComponent(token ? `/s/${encodeURIComponent(token)}` : '/')}">${en ? 'Switch account' : '切换账号登录'}</a></p>`
  } else {
    actionHtml = `<form method="post" action="${escapeHtml(actionUrl)}">
<p class="muted">${escapeHtml(en ? `Signed in as @${loggedInUsername}.` : `当前已登录账号：@${loggedInUsername}`)}</p>
<p><button class="auth-submit" type="submit">${en ? 'Open Shared Session' : '打开限时共享会话'}</button></p>
</form>`
  }

  return layout(title, `<div class="card auth-card" style="max-width:440px">
<div class="brand">${BRAND_LOCK}</div>
<span class="share-badge ${isRw ? 'rw' : 'ro'}">${escapeHtml(modeLabel)}</span>
<h1>${en ? 'Time-Bounded Session Share' : '限时会话分享邀请'}</h1>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
${meta}
${riskBox}
${actionHtml}
</div>`, styles, language)
}
