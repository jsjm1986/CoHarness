/** A static HTTPS entry for operators. Publish only computer names and their primary rescue origins. */
import { createHash } from 'node:crypto'
import { stewardRescueUrl } from './steward-rescue-url.ts'
import { escapeHtml } from './html.ts'
import type { renderStewardRescueFleet } from './steward-rescue-fleet.ts'

const css = `:root{color-scheme:light dark;--bg:#f6f7f9;--surface:#fff;--ink:#192231;--muted:#546176;--line:#dce2eb;--accent:#164d9e;--ok:#16714b;--warn:#925514}
@media(prefers-color-scheme:dark){:root{--bg:#141922;--surface:#1b2230;--ink:#edf2fb;--muted:#b8c4d9;--line:#344153;--accent:#bdd8ff;--ok:#78d5aa;--warn:#f2c07a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{max-width:740px;padding:clamp(18px,7vw,72px) 20px;margin:auto}header,section{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{font-weight:500;letter-spacing:.08em;font-size:13px}h1{font-size:clamp(25px,4vw,32px);font-weight:500;letter-spacing:-.03em;margin:28px 0 6px}
p{margin:0;color:var(--muted);font-size:15px}section{margin:32px 0 8px}h2{font-size:15px;font-weight:500;margin:0}
button{color:var(--accent);border:0;background:none;font:inherit;font-size:14px;cursor:pointer;min-height:44px;padding:0 4px}button:disabled{color:var(--muted)}
ul{list-style:none;padding:0;margin:0;border:1px solid var(--line);border-radius:14px;background:var(--surface)}
li+li{border-top:1px solid var(--line)}a{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 16px;align-items:center;padding:20px;text-decoration:none;color:inherit;overflow-wrap:anywhere}
strong{font-size:17px;font-weight:500}small,output,footer{font-size:13px;color:var(--muted)}output{display:flex;align-items:center;gap:7px;justify-self:end}
output:before{content:'';border-radius:50%;width:7px;height:7px;background:currentColor}output[data-state=up]{color:var(--ok)}output[data-state=down]{color:var(--warn)}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin:28px 0}.actions a{display:flex;min-height:44px;border-radius:9px;padding:10px 18px;font-size:15px;background:var(--ink);color:var(--surface)}.actions a+a{background:var(--surface);color:var(--accent);border:1px solid var(--line)}
span{font-size:14px;color:var(--accent);justify-self:end}footer{margin-top:20px}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}@media(hover:hover){a:hover strong,.actions a:hover,button:hover{text-decoration:underline;text-underline-offset:4px}}
@media(max-width:520px){a{gap:6px 10px;padding:16px}small{grid-row:2;grid-column:1/-1}output{grid-row:3;justify-self:start;margin-top:6px}span{grid-row:3;margin-top:6px}}`

const languageScript = `const language = document.getElementById('language');
let english = !navigator.language.toLowerCase().startsWith('zh');
function translate() {
  const lang = english ? 'en' : 'zh';
  document.documentElement.lang = lang;
  for (const element of document.querySelectorAll('[data-en]')) {
    element.textContent = element.dataset[lang];
  }
  language.textContent = english ? '中文' : 'English';
  document.title = document.querySelector('h1').textContent + ' · CoHarness';
}
language.onclick = () => { english = !english; translate(); };
translate();`

const script = `${languageScript}
const refresh = document.getElementById('refresh');
const links = [...document.querySelectorAll('li a')];
const states = {checking:['正在检查','Checking'], up:['可连接','Reachable'], down:['暂时无法连接','Unreachable']};
function status(link, state) {
  const output = link.querySelector('output');
  output.dataset.state = state;
  output.textContent = states[state][Number(english)];
}
function updateLabels() {
  for (const link of links) {
    link.search = english ? '?lang=en' : '?lang=zh';
    status(link, link.querySelector('output').dataset.state || 'checking');
  }
}
async function check(link) {
  status(link, 'checking');
  try {
    const response = await fetch(new URL('/rescue/status', link.href), {
      cache:'no-store', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(4000)
    });
    status(link, response.ok && await response.text() === 'coharness-rescue' ? 'up' : 'down');
  } catch {
    status(link, 'down');
  }
}
async function update() {
  refresh.disabled = true;
  await Promise.all(links.map(check));
  refresh.disabled = false;
}
language.addEventListener('click', updateLabels);
refresh.onclick = update;
updateLabels();
update();`

const hash = (text: string) => createHash('sha256').update(text).digest('base64')
const label = (zh: string, en: string) => `data-zh="${escapeHtml(zh)}" data-en="${escapeHtml(en)}">${escapeHtml(zh)}`

/**
 * Generate an independently hostable directory with credential-free, on-demand checks.
 * @param fleet - validated node plans from the offline fleet renderer.
 * @returns one self-contained page without private deployment details or fallback addresses.
 */
export function renderStewardRescuePortal(fleet: ReturnType<typeof renderStewardRescueFleet>): string {
  const origins = fleet.nodes.map(({ config }) => new URL(config.publicUrl).origin).join(' ')
  const rows = fleet.nodes.map(({ name, config }) => `<li><a href="${escapeHtml(config.publicUrl)}" rel="noreferrer">
<strong>${escapeHtml(name)}</strong><output></output><small>${escapeHtml(new URL(config.publicUrl).host)}</small>
<span ${label('进入运维 →', 'Open →')}</span></a></li>`).join('\n')
  return page('救援中心', script, origins, `<h1 ${label('救援中心', 'Recovery center')}</h1>
<p ${label('用所选电脑的救援密钥登录，继续原来的运维对话。', 'Choose a computer and sign in with its rescue key to resume your maintenance conversation.')}</p>
<section><h2 ${label('选择电脑', 'Computers')}</h2><button id="refresh" ${label('重新检查', 'Check again')}</button></section>
<ul>${rows}</ul>
<footer ${label('连接状态只反映当前浏览器能否访问独立入口。主站或数据库离线时仍可使用。', 'Status shows whether this browser can reach each independent entry. Access still works when the main site or database is offline.')}</footer>`)
}

/**
 * Render the main-site outage page. Its only external link is a clean operator-selected HTTPS root.
 * @param address - public address serving the independent directory.
 * @param fleet - node and management origins that must remain separate from the directory.
 * @returns a bilingual page without computer details, probes, redirects or user input.
 */
export function renderStewardOutage(address: string, fleet: ReturnType<typeof renderStewardRescueFleet>): string {
  const url = stewardRescueUrl(address)
  if (fleet.nodes.some(({ config }) => [config.publicUrl, config.fallbackUrl, config.managementUrl].includes(url))) {
    throw new Error('The recovery directory needs its own HTTPS origin, separate from the main site and node entries')
  }
  return page('主站暂时无法访问', languageScript, "'none'", `<h1 ${label('主站暂时无法访问', 'Main site unavailable')}</h1>
<p ${label('请稍后重试。其他标签页中如有未发送的内容，请保留原页，等待重新连接。', 'Try again later. If you have unsent messages in other tabs, keep those tabs open while they reconnect.')}</p>
<nav class="actions"><a href="/" ${label('重新连接', 'Try again')}</a>
<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" ${label('打开救援中心', 'Open recovery center')}</a></nav>
<footer ${label('救援中心仅供运维人员使用，登录需要对应电脑的救援密钥。', 'The recovery center is for operators with the rescue key for the affected computer.')}</footer>`)
}

function page(title: string, code: string, origins: string, body: string): string {
  const policy = `default-src 'none'; script-src 'sha256-${hash(code)}'; style-src 'sha256-${hash(css)}'; connect-src ${origins}; base-uri 'none'; form-action 'none'`
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}">
<title>${title} · CoHarness</title><style>${css}</style></head>
<body><main><header>COHARNESS <button id="language">English</button></header>
${body}
</main><script>${code}</script></body></html>\n`
}
