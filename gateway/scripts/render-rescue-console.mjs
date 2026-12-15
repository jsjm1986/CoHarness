/** Write a static rescue directory from an operator-controlled inventory. Never execute the SSH arguments. */
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

const [inventory, destination] = process.argv.slice(2)
if (!inventory || !destination) throw new Error('Usage: node render-rescue-console.mjs INVENTORY.json NEW_DIRECTORY')
const line = z.string().min(1).regex(/^[^\x00-\x1f\x7f]+$/u)
const args = z.array(line).nonempty()
const route = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/u), title: line, address: line, hint: line.optional(),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u).optional(),
  macKnownHosts: z.string().regex(/^~\/\.ssh\/[A-Za-z0-9._-]+$/u).optional(),
  standard: args, mac: args,
}).strict()
const machine = z.object({
  name: line, directory: line, routes: z.array(route).nonempty(),
  url: line.refine(value => {
    const url = URL.parse(value)
    return url?.protocol === 'https:' && url.href === url.origin + '/'
  }, 'Rescue links require a credential-free HTTPS root'),
}).strict()
const input = await readFile(inventory, 'utf8')
const { machines } = z.object({ machines: z.array(machine).nonempty() }).strict().parse(JSON.parse(input))
const ids = machines.flatMap(item => item.routes.map(entry => entry.id))
if (new Set(ids).size !== ids.length) throw new Error('Duplicate SSH route ID')

const shellArgument = argument => /^[A-Za-z0-9._~@:%/+=-]+$/u.test(argument) ? argument : '"' + argument.replace(/["\\$`]/gu, '\\$&') + '"'
const command = args => ['ssh', ...args].map(shellArgument).join(' ')
const escape = value => value.replace(/[&<>"']/gu, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]))
const script = `const profile = document.getElementById('ssh-client');
const commands = document.querySelectorAll('[data-standard-command]');
const status = document.getElementById('copy-status');
let revision = 0;
let clearFeedback;

function resetCopyFeedback() {
  revision += 1;
  status.textContent = '';
  clearFeedback?.();
  clearFeedback = undefined;
}

function applyProfile() {
  resetCopyFeedback();
  for (const code of commands) {
    code.textContent = profile.value === 'mac' ? code.dataset.macCommand : code.dataset.standardCommand;
  }
}

const platform = navigator.userAgentData?.platform || navigator.platform;
if (/Mac/i.test(platform) && navigator.maxTouchPoints < 2) profile.value = 'mac';
profile.addEventListener('change', applyProfile);
applyProfile();

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const code = document.getElementById(button.dataset.copy);
    const command = code.textContent;
    resetCopyFeedback();
    const current = revision;
    try {
      await navigator.clipboard.writeText(command);
      if (current !== revision) return;
      status.textContent = '已复制 SSH 命令';
      button.textContent = '已复制';
    } catch {
      if (current !== revision) return;
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = '已选中 SSH 命令，请用系统复制快捷键';
      button.textContent = '已选中';
    }
    const reset = () => { button.textContent = '复制命令'; };
    const timer = setTimeout(reset, 1800);
    clearFeedback = () => { clearTimeout(timer); reset(); };
  });
}
`
const hash = 'sha256-' + createHash('sha256').update(script).digest('base64')
const priorPolicy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
const policy = priorPolicy + "; script-src '" + hash + "'"
const rows = machines.map(machine => {
  const routes = machine.routes.map(route => {
    const standard = command(route.standard)
    const mac = command(route.macKnownHosts === undefined ? route.mac :
      ['-o', 'UserKnownHostsFile=' + route.macKnownHosts + ' ~/.ssh/known_hosts', ...route.mac])
    return `      <section class="route" aria-labelledby="title-${route.id}">
        <div class="route-heading"><h3 id="title-${route.id}">${escape(route.title)}</h3><code class="address">${escape(route.address)}</code></div>
        ${route.hint ? '<p class="hint">' + escape(route.hint) + '</p>' : ''}
        ${route.fingerprint ? '<p class="hint">首次连接请独立核对主机指纹 <code>' + escape(route.fingerprint) + '</code>，不匹配时请停止连接。</p>' : ''}
        <div class="command"><code id="cmd-${route.id}" data-standard-command="${escape(standard)}" data-mac-command="${escape(mac)}">${escape(standard)}</code>
          <button type="button" data-copy="cmd-${route.id}" aria-label="复制 ${escape(machine.name)} ${escape(route.title)}命令">复制命令</button>
        </div>
      </section>`
  }).join('\n')
  return `    <li class="machine">
      <header><h2>${escape(machine.name)}</h2>
        <a href="${escape(machine.url)}" target="_blank" rel="noopener noreferrer" aria-label="打开 ${escape(machine.name)} 的独立救援">打开救援</a>
      </header>
      <div class="directory"><span>项目部署目录</span><code>${escape(machine.directory)}</code></div>
${routes}
    </li>`
}).join('\n')

const html = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${escape(policy)}">
<title>独立救援台</title>
<style>
  :root { color-scheme:light dark; --bg:#f6f7f9; --surface:#fff; --ink:#192231; --muted:#546176; --line:#dce2eb; --accent:#164d9e; --accent-bg:#edf4ff; --field:#f6f8fb }
  @media (prefers-color-scheme:dark) { :root { --bg:#141922; --surface:#1b2230; --ink:#edf2fb; --muted:#b8c4d9; --line:#344153; --accent:#bdd8ff; --accent-bg:#243752; --field:#161d29 } }
  * { box-sizing:border-box }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif }
  main { max-width:930px; margin:0 auto; padding:clamp(26px,6vw,64px) clamp(16px,5vw,48px) }
  h1 { margin:0; font-size:clamp(27px,5vw,38px); letter-spacing:-.04em }
  .top { display:flex; align-items:end; justify-content:space-between; flex-wrap:wrap; gap:12px; margin-bottom:18px }
  .profile { display:flex; align-items:center; gap:8px; color:var(--muted); font-size:13px }
  select { min-height:34px; font:inherit; color:var(--ink); border:1px solid var(--line); border-radius:7px; padding:4px 8px; background:var(--surface) }
  ul { display:grid; gap:13px; list-style:none; padding:0; margin:0 }
  .machine { min-width:0; padding:16px 20px; border:1px solid var(--line); border-radius:12px; background:var(--surface) }
  .machine header { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px 14px; margin-bottom:8px }
  h2 { margin:0; font-size:16px; font-weight:680 }
  h3 { margin:0; font-size:13px; font-weight:650 }
  .directory,.hint { overflow-wrap:anywhere; color:var(--muted); font-size:12px }
  .directory span { margin-right:8px }
  .directory code { font-size:12px }
  .route { margin-top:12px }
  .route-heading { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 12px }
  code { font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace; overflow-wrap:anywhere; user-select:all }
  .address { color:var(--muted) }
  .hint { margin:4px 0 0 }
  .command { display:flex; align-items:center; gap:8px; margin-top:5px }
  .command code { min-width:0; flex:1; padding:6px 8px; border:1px solid var(--line); border-radius:7px; background:var(--field) }
  a,button { display:inline-flex; align-items:center; justify-content:center; font-family:inherit; font-size:13px; line-height:1.25; font-weight:600; min-height:34px; padding:7px 10px; border-radius:7px; color:var(--accent); background:var(--accent-bg); text-decoration:none; white-space:nowrap; border:0; cursor:pointer }
  button { min-width:78px }
  a:hover,button:hover { text-decoration:underline }
  a:focus-visible,button:focus-visible,select:focus-visible { outline:2px solid var(--accent); outline-offset:3px }
  .sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap }
  @media (max-width:540px) { .machine { padding:13px 12px } .command { align-items:flex-start; flex-direction:column } .command code { width:100% } .command button { align-self:flex-end } }
</style>
<body><main>
<div class="top"><h1>独立救援台</h1>
  <label class="profile" for="ssh-client">SSH 命令
    <select id="ssh-client">
      <option value="standard">通用客户端</option>
      <option value="mac">Mac</option>
    </select>
  </label>
</div>
<ul aria-label="电脑救援入口">
${rows}
</ul>
<span class="sr-only" id="copy-status" role="status"></span>
</main><script>${script}</script></body></html>
`
const digest = value => createHash('sha256').update(value).digest('hex')
const manifest = {
  htmlSha256: digest(html), inventorySha256: digest(input),
  rendererSha256: digest(await readFile(new URL(import.meta.url))), policy,
}
await mkdir(destination, { mode: 0o700 })
await writeFile(join(destination, 'index.html'), html, { mode: 0o600, flag: 'wx' })
await writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
