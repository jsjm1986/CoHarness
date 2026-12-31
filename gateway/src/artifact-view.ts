/** Standalone recipient view. Never serve user HTML as a Gateway document. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { escapeHtml, gateLanguage, visitorLogout } from './html.ts'
import type { ArtifactShares } from './artifact-shares.ts'
import type { ArtifactReceipt } from './file-downloads.ts'

const types = new Map(Object.entries({
  html: 'text/html', htm: 'text/html', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm',
}))

/** Select a renderer without trusting a file-supplied media type.
 * @param name - Original filename from the authorized download.
 * @returns A supported preview type, or undefined for download only.
 */
export function previewType(name: string): string | undefined {
  const ext = name.toLowerCase().split('.').pop()!
  return /^(txt|md|markdown|csv|tsv|json|jsonl|log|xml|yaml|yml|css|js|ts|py|sql)$/u.test(ext)
    ? 'text/plain' : types.get(ext)
}

const css = `
*{box-sizing:border-box}body{margin:0;color:#242629;background:#f5f6f7;font:15px/1.6 system-ui,sans-serif}
body,main{display:flex;flex-direction:column;min-height:100dvh}header,form{display:flex;align-items:center;gap:12px}
header{padding:12px clamp(16px,4vw,48px);background:white;border-bottom:1px solid #e1e4e6;flex-wrap:wrap}
strong,h1{font-weight:550;overflow-wrap:anywhere}strong{font-size:16px}span{font-size:13px;color:#666b73;margin-right:auto}
button,a,input{font:inherit;font-size:14px;border:0;border-radius:9px;padding:8px 15px}
button,a{color:white;background:#242629;text-decoration:none;cursor:pointer}input{min-width:0;flex:1;border:1px solid #d5d7db}
section,pre{background:white;border:1px solid #e5e6e8;border-radius:16px;box-shadow:0 6px 24px #17243608;padding:28px}
section{margin:auto;width:min(410px,92%)}h1{font-size:18px;margin:0 0 16px}p{color:#62666c}form{flex-wrap:wrap}
pre{margin:28px auto;width:min(940px,94%);white-space:pre-wrap;overflow-wrap:anywhere;font:15px/1.75 ui-monospace,monospace}
iframe,embed{border:0;width:100%;flex:1;min-height:80dvh;background:white}img,video,audio{margin:auto;max-width:100%;max-height:85dvh}
`

function preview(type: string | undefined, bytes: Buffer | null, name: string, en: boolean): string {
  if (type === undefined) return `<section>${en ? 'Preview unavailable. Download the file to open it.' : '此格式暂不支持预览，请下载后打开。'}</section>`
  if (bytes === null) throw new Error('Missing published preview bytes')
  if (type === 'text/plain') return `<pre>${escapeHtml(bytes.toString('utf8'))}</pre>`
  if (type === 'text/html') {
    const policy = `default-src 'none'; script-src 'unsafe-inline' blob: data:; style-src 'unsafe-inline' blob: data:; img-src data: blob:; media-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'`
    const prefix = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer">`
    const data = Buffer.concat([Buffer.from(prefix),bytes]).toString('base64')
    return `<iframe title="${name}" referrerpolicy="no-referrer" sandbox="allow-scripts" src="data:text/html;base64,${data}"></iframe>`
  }
  const src = `data:${type};base64,${bytes.toString('base64')}`
  if (type === 'application/pdf') return `<embed title="${name}" type="application/pdf" src="${src}">`
  if (type.startsWith('image/')) return `<img alt="${name}" src="${src}">`
  const tag = type.startsWith('audio/') ? 'audio' : 'video'
  return `<${tag} controls controlslist="nodownload" src="${src}"></${tag}>`
}

function watchPreview(stamp: string, interval: number, code: string | null): string {
  const recheck = code ? `<form hidden id="recheck" method="post"><input type="hidden" name="code" value="${escapeHtml(code)}"></form>` : ''
  return `${recheck}<script>
  (() => {
    let pending = false, timer
    async function check() {
      if (pending || document.hidden) return
      clearTimeout(timer)
      pending = true
      try {
        const response = await fetch(location.pathname, {
          method: 'POST', body: new URLSearchParams({watch:'${stamp}'}), redirect:'error',
          cache:'no-store', signal: AbortSignal.timeout(15000)
        })
        if (response.status === 409) {
          const form = document.getElementById('recheck')
          if (form) form.submit()
          else location.replace(location.pathname)
          return
        }
        if ([401,403,404,410].includes(response.status)) {
          location.replace(location.pathname)
          return
        }
      } catch {
        // Keep the last preview during a network interruption.
      }
      pending = false
      timer = setTimeout(check,${interval})
    }
    document.addEventListener('visibilitychange',check)
    window.addEventListener('pageshow', event => { if (event.persisted) check() })
    timer = setTimeout(check,${interval})
  })()
  </script>`
}

/** Render a challenge, viewer, or authenticated attachment. No share cookie is issued.
 * @param req - Incoming browser request.
 * @param res - Uncached response.
 * @param result - Result of the live link access check.
 * @param visitor - External account name for logout.
 * @param form - Same-origin submitted passcode and download intent.
 * @param interval - Delay between checks on a visible preview.
 * @param receipt - The entry Gateway's record for this response, populated only for attachment bytes.
 */
export function artifactView(req: IncomingMessage, res: ServerResponse, result: Awaited<ReturnType<ArtifactShares['open']>> | 'login', form: URLSearchParams, visitor?: string, interval?: number, receipt?: ArtifactReceipt): void {
  const en = /(?:^|;\s*)hgw_lang=/u.test(req.headers.cookie ?? '') ? gateLanguage(req.headers.cookie) === 'en'
    : /^en/iu.test(req.headers['accept-language'] ?? '')
  res.setHeader('cache-control','private, no-store')
  res.setHeader('referrer-policy','strict-origin')
  res.setHeader('x-content-type-options','nosniff')
  res.setHeader('x-robots-tag','noindex, nofollow, noarchive')
  res.setHeader('content-security-policy',`default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; connect-src 'self'; frame-src data:; object-src data:; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline' data: blob:; script-src 'unsafe-inline' blob: data:`)
  const logout = visitor ? visitorLogout((req.url ?? '/').split('?')[0]!,visitor,en) : ''
  let title = en ? 'Shared file' : '分享的成果'
  let body: string
  if (typeof result === 'string') {
    if (result === 'login') {
      res.statusCode = 401
      const next = encodeURIComponent((req.url ?? '/').split('?')[0]!)
      body = `<a href="/login?returnTo=${next}">${en ? 'Sign in to view' : '登录后查看'}</a>`
    } else if (result === 'unavailable' || result === 'locked') {
      res.statusCode = result === 'locked' ? 429 : 404
      body = result === 'locked' ? (en ? 'Too many attempts. Try again later.' : '尝试次数过多，请稍后再试。')
        : (en ? 'This link has expired, was revoked, or is unavailable to your account.' : '链接已过期、已撤销，或当前账号无权查看。')
    } else {
      if (result === 'incorrect' || form.has('download')) res.statusCode = 403
      const hint = en ? 'Access code' : '请输入访问码'
      body = `${result === 'incorrect' ? (en ? '<p>Incorrect code. Try again.</p>' : '<p>访问码不正确，请重试。</p>') : ''}
        <form method="post"><input required type="password" name="code" maxlength="128" autocomplete="off" placeholder="${hint}" aria-label="${hint}">
        <button>${en ? 'View file' : '查看成果'}</button></form>`
    }
    body = `<section><h1>${title}</h1>${body}${logout}</section>`
  } else {
    if (form.has('download') && result.downloadable) {
      if (result.content === null) throw new Error('Missing published download bytes')
      res.setHeader('content-security-policy',"sandbox; default-src 'none'")
      res.setHeader('content-disposition',`attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`)
      res.setHeader('content-type','application/octet-stream')
      if (receipt) receipt.delivered = { filename:result.filename,revision:result.revision,scope:result.scope }
      res.end(result.content)
      return
    }
    title = escapeHtml(result.filename)
    const expires = result.expires_at.toISOString().slice(0,16).replace('T',' ')
    const download = result.downloadable ? `<form method="post"><input type="hidden" name="download" value="1">
      <input type="hidden" name="code" value="${escapeHtml(form.get('code') ?? '')}"><button>${en ? 'Download original' : '下载原文件'}</button></form>` : ''
    const mode = result.issue === 'retry' ? (en ? 'Sync delayed · Last published version' : '同步延迟，显示上次发布的版本')
      : result.following ? (en ? 'Auto-refresh on' : '自动更新中') : (en ? 'Fixed version' : '固定版本')
    body = `<header><strong>${title}</strong><span>${en ? 'Version ' : '版本 '}${result.revision} · ${mode} · ${en ? 'Expires' : '到期时间'} ${expires} UTC</span>${download}${logout}</header>
      ${preview(previewType(result.filename),result.content,title,en)}
      ${interval ? watchPreview(result.watch,interval,form.get('code')) : ''}`
  }
  res.setHeader('content-type','text/html; charset=utf-8')
  res.end(`<!doctype html><html lang="${en ? 'en' : 'zh-CN'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${css}</style><main>${body}</main></html>`)
}
