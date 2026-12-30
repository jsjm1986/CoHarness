/** Gateway document for reading project progress and recording a decision while its workbench is stopped. */
import { escapeHtml, gateLanguage, layout, type GatePageLanguage } from './html.ts'
import { projectHandoffScript } from './project-handoff-script.ts'
import type { ProjectDecisionView } from './project-decisions.ts'

const copy = {
  en: {
    title: 'Project handoff', progress: 'Project progress', questions: 'Decisions', refresh: 'Refresh',
    loading: 'Loading…', empty: 'There are no decisions you can view.', noProgress: 'No progress journal yet.', history: 'Historical record', earlier: 'Earlier decisions',
    noDecision: 'This decision is unavailable. Refresh to check again.', decided: 'Decided', done: 'Done',
    doing: 'In progress', blocked: 'Blocked', open: 'Awaiting an answer', received: 'Answer received', adopted: 'Used in the original conversation',
    awaitingUse: 'Waiting for the original conversation to use this answer.', pending: 'Continuation pending', completed: 'Continuation completed', 'needs-review': 'Continuation needs review',
    session: 'Original conversation', openSource: 'Open original conversation', version: 'Version', member: 'Member', other: 'Your own answer', answer: 'Submit answer',
    withdraw: 'Withdraw answer', void: 'Invalidate answer', reason: 'Reason for invalidation', answerRequired: 'Choose an option or write an answer.',
    reasonRequired: 'Enter a reason.', conflict: 'This decision has changed. Review its current state before submitting again.',
    denied: 'Access has changed. Open the project handoff again.', failed: 'Could not load this information. Refresh to retry.',
    invalid: 'The answer was not accepted. Check your entries.', uncertain: 'The result is unknown. Check the original submission.',
    check: 'Check submission', saving: 'Submitting…', receipt: 'Receipt', submission: 'Submission ID', readOnly: 'Read only', all: 'All project decisions',
  },
  zh: {
    title: '项目交接', progress: '项目进展', questions: '待决事项', refresh: '刷新',
    loading: '加载中…', empty: '暂无你可以查看的待决事项。', noProgress: '还没有项目进展纪要。', history: '历史记录', earlier: '过往事项',
    noDecision: '当前无法查看这条事项，可刷新重试。', decided: '已决定', done: '已完成', doing: '进行中', blocked: '卡点',
    open: '等待答复', received: '已收到答复', adopted: '原会话已采纳', awaitingUse: '等待原会话采纳此答复。', pending: '等待原会话继续', completed: '原会话已继续并完成', 'needs-review': '后续执行需要复核', session: '原会话', version: '版本', member: '成员',
    openSource: '打开原会话', other: '自行填写', answer: '提交答复', withdraw: '撤回答复', void: '作废答复', reason: '作废原因',
    answerRequired: '请选择选项或填写答复。', reasonRequired: '请填写原因。', conflict: '事项已变化，请查看当前状态后再提交。',
    denied: '访问权限已变化，请重新打开项目交接页。', failed: '无法加载，点击刷新重试。',
    invalid: '答复未被接受，请检查填写内容。', uncertain: '暂时无法确认结果，请核对原提交。',
    check: '核对提交', saving: '正在提交…', receipt: '回执', submission: '提交编号', readOnly: '只读', all: '全部项目事项',
  },
} satisfies Record<GatePageLanguage, Record<string, string>>

const style = `<style>
.handoff header,.handoff .actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px}
.handoff header h1{flex:1;margin:0}.handoff header{margin-bottom:24px}.handoff .card{min-inline-size:0}
.handoff article+article,.handoff details{border-block-start:1px solid #d2d2d7;margin-block-start:16px;padding-block-start:16px}
.handoff fieldset{border:0;margin:12px 0 16px;padding:0;min-inline-size:0}.handoff legend,.handoff h3{font-size:1rem;font-weight:600;padding:0}
.handoff .choice{display:flex;gap:8px;align-items:center;min-block-size:44px}.handoff .choice input{flex:none;margin:0}
.handoff .custom{display:block;margin-block:8px}.handoff input[type=text]{display:block;min-height:44px;max-width:100%;width:30rem}
.handoff .secondary{color:inherit;background:transparent;border:1px solid #a9a9af}
.handoff button:disabled{opacity:.6;cursor:wait}.handoff .meta,.handoff .status{font-size:.875rem}
.handoff .status:empty{margin:0}.handoff .errors{color:#a60c19}.handoff .errors:empty{display:none}
.handoff .source,.handoff .receipt{overflow-wrap:anywhere}.handoff summary{cursor:pointer;min-height:44px}
.handoff .announced{position:absolute;clip-path:inset(50%);inline-size:1px;block-size:1px;overflow:hidden;white-space:nowrap}
.handoff.compact header,.handoff.compact .card{margin-bottom:8px}.handoff.compact .card{padding:12px;box-shadow:none}
html:has(.handoff.compact) main{margin:0;padding:4px}.handoff.compact h1{font-size:1rem}
@media(prefers-color-scheme:dark){body:has(.handoff){background:#1c1c1e;color:#f5f5f7}.handoff .card{background:#2c2c2e}.handoff .muted{color:#bdbdc3}.handoff .errors{color:#ff9ca4}.handoff input{color-scheme:dark}.handoff a{color:#90c5ff}}
</style>`

/**
 * Use a single supported workbench language for this view without changing account preferences.
 * @param query - project handoff page selectors.
 * @param cookie - account language fallback for standalone links.
 * @returns the page language for the form and any account change notice.
 */
export function projectHandoffLanguage(query: URLSearchParams, cookie: string | undefined): GatePageLanguage {
  const languages = query.getAll('dshLang')
  const [language] = languages
  return languages.length === 1 && (language === 'en' || language === 'zh') ? language : gateLanguage(cookie)
}

/**
 * Render the account-owned handoff document. Reads and writes stay pinned to the signed-in principal and exact Runtime.
 * @param language - resolved workbench or account language for labels and receipts.
 * @param principalId - authenticated account id rechecked on each browser request.
 * @param original - authorized matching question, null when unavailable, or undefined for the independent list view.
 * @returns the document, with no workbench assets or startup requests.
 */
export function projectHandoffPage(language: GatePageLanguage, principalId: number, original?: ProjectDecisionView | null): string {
  const t = copy[language]
  const initial = original === undefined ? '' : `<template id="original-decision">${escapeHtml(JSON.stringify(original))}</template>`
  return layout(t.title, `<div class="handoff" data-principal="${escapeHtml(String(principalId))}">
<header><h1>${t.title}</h1><button class="secondary" type="button" id="refresh">${t.refresh}</button></header>
<section class="card" id="journal"><h2>${t.progress}</h2><div id="progress">${t.loading}</div></section>
<section class="card"><h2 id="decisions-heading">${t.questions}</h2><p id="notice" class="status" role="status"></p><div id="decisions">${t.loading}</div></section>
</div>${initial}<script type="module">const t=${JSON.stringify(t)};\n${projectHandoffScript}</script>`, style, language)
}
