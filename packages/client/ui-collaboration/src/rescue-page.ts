/** Self-contained pre-authentication page. The Web application loads only after sign-in. */
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { copy } from './locales.ts'

const css = `:root{color-scheme:light dark;--bg:#f6f7f9;--surface:#fff;--ink:#192231;--muted:#546176;--line:#dce2eb;--accent:#164d9e;--error:#ad261e}
@media(prefers-color-scheme:dark){:root{--bg:#141922;--surface:#1b2230;--ink:#edf2fb;--muted:#b8c4d9;--line:#344153;--accent:#bdd8ff;--error:#ffa59a}}
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:20px;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{width:min(100%,410px);min-width:0;background:var(--surface);padding:clamp(22px,6vw,32px);border:1px solid var(--line);border-radius:16px}
header{display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:500;letter-spacing:.08em}
a{display:grid;align-items:center;min-height:44px;color:var(--accent);letter-spacing:normal;text-underline-offset:3px}
h1{font-size:24px;line-height:1.3;font-weight:500;margin:16px 0 6px}p{color:var(--muted);font-size:14px;margin:12px 0 24px}
address{font-style:normal;color:var(--accent);overflow-wrap:anywhere;font-size:14px}label{font-size:14px;font-weight:500}
input,button{display:block;color:inherit;width:100%;min-height:46px;font:inherit;border:1px solid var(--line);border-radius:9px;padding:8px 12px}
input{margin-top:7px;background:var(--bg)}button{margin-top:18px;border:0;background:var(--ink);color:var(--surface);font-weight:500;cursor:pointer}
[role=alert]{color:var(--error);margin:8px 0 0}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}`
const hash = createHash('sha256').update(css).digest('base64')

/**
 * Respond only on a trusted rescue authority. No input or launch credential is echoed.
 * @param req - browser navigation or failed same-origin form submission.
 * @param res - response for the unsigned browser.
 * @param failed - whether a submitted key was refused.
 */
export function signInPage(req: IncomingMessage, res: ServerResponse, failed = false): void {
  const preference = new URL(req.url ?? '/', 'https://localhost').searchParams.get('lang')
  const lang = preference === 'zh' || preference === 'en' ? preference
    : /^zh\b/iu.test(req.headers['accept-language'] ?? '') ? 'zh' : 'en'
  const t = copy[lang]
  if (req.headers.host === undefined) throw new Error('Missing rescue host')
  const host = new URL('https://' + req.headers.host).host
  res.writeHead(failed ? 401 : 200, {
    'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'content-language': lang,
    'referrer-policy': 'same-origin', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  })
  res.end(`<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="same-origin"><meta name="robots" content="noindex,nofollow"><title>${t.title} · CoHarness</title><style>${css}</style></head>
<body><main><header>COHARNESS <a href="/?lang=${t.other}" lang="${t.other}">${t.language}</a></header>
<h1>${t.title}</h1><address>${host}</address><p>${t.hint}</p>
<form method="post" action="/login?lang=${lang}"><label for="key">${t.label}</label>
<input id="key" name="key" type="password" autocomplete="current-password" required maxlength="128"${failed ? ' aria-invalid="true" aria-describedby="error"' : ''}>
${failed ? `<p id="error" role="alert">${t.error}</p>` : ''}
<button type="submit">${t.submit}</button></form></main></body></html>`)
}
