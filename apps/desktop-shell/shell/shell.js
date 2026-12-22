/* Launcher UI logic. Runs in a sandboxed renderer whose only power is the
   narrow coharnessShell bridge — no node, no remote content. */
'use strict'

const STRINGS = {
  zh: {
    subtitle: '连接到你的组织',
    servers: '服务器',
    addTitle: '添加服务器',
    placeholder: 'harness.example.com',
    add: '添加',
    open: '打开',
    remove: '移除',
    confirmRemove: label => `移除「${label}」？该服务器在本机的登录态和数据将被清除。`,
    probing: '正在验证服务器…',
    insecureHttp: '注意：该地址使用未加密的 HTTP，仅在可信内网使用。',
    added: '添加成功，正在打开…',
    duplicate: '该服务器已在列表中，正在打开…',
    downloads: '应用下载',
    insecureTag: 'HTTP',
    errors: {
      'invalid-url': '地址格式不正确，请输入域名或完整网址，例如 harness.example.com',
      'unreachable': '无法连接该服务器，请检查地址和网络。',
      'http-status': '服务器未返回有效的身份信息：它可能不是 CoHarness，或版本过旧（需要包含实例端点的版本）。',
      'not-coharness': '该地址不是 CoHarness 服务器。',
      'invalid-body': '服务器返回了无法识别的身份信息。',
    },
  },
  en: {
    subtitle: 'Connect to your organization',
    servers: 'Servers',
    addTitle: 'Add server',
    placeholder: 'harness.example.com',
    add: 'Add',
    open: 'Open',
    remove: 'Remove',
    confirmRemove: label => `Remove "${label}"? Its sign-in state and local data will be cleared.`,
    probing: 'Verifying server…',
    insecureHttp: 'Note: this address uses unencrypted HTTP. Only use it on a trusted network.',
    added: 'Added. Opening…',
    duplicate: 'Already in the list. Opening…',
    downloads: 'Downloads',
    insecureTag: 'HTTP',
    errors: {
      'invalid-url': 'Invalid address. Enter a host or URL such as harness.example.com',
      'unreachable': 'Cannot reach this server. Check the address and your network.',
      'http-status': 'The server returned no valid identity: it may not be CoHarness, or it runs an older version without the instance endpoint.',
      'not-coharness': 'This address is not a CoHarness server.',
      'invalid-body': 'The server returned an unrecognized identity response.',
    },
  },
}

const bridge = window.coharnessShell
const state = { locale: 'zh', servers: [], strings: STRINGS.zh }

function t(key) { return state.strings[key] }

function applyStaticText() {
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en'
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n')
    if (typeof state.strings[key] === 'string') node.textContent = state.strings[key]
  }
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) {
    const key = node.getAttribute('data-i18n-placeholder')
    if (typeof state.strings[key] === 'string') node.setAttribute('placeholder', state.strings[key])
  }
}

function setMessage(text, kind) {
  const node = document.getElementById('form-message')
  node.textContent = text ?? ''
  node.className = kind ? `message ${kind}` : 'message'
}

function renderServers() {
  const section = document.getElementById('server-list-section')
  const list = document.getElementById('server-list')
  list.replaceChildren()
  section.hidden = state.servers.length === 0
  for (const server of state.servers) {
    const row = document.createElement('li')
    row.className = 'server-row'

    const badge = document.createElement('div')
    badge.className = 'server-badge'
    badge.textContent = (server.label || '?').slice(0, 1).toUpperCase()

    const meta = document.createElement('div')
    meta.className = 'server-meta'
    const label = document.createElement('div')
    label.className = 'server-label'
    label.textContent = server.label
    const origin = document.createElement('div')
    origin.className = 'server-origin'
    origin.textContent = server.origin
    meta.append(label, origin)

    const actions = document.createElement('div')
    actions.className = 'server-actions'

    if (!server.secure) {
      const tag = document.createElement('span')
      tag.className = 'server-insecure'
      tag.textContent = t('insecureTag')
      row.append(tag)
    }

    const open = document.createElement('button')
    open.className = 'btn-open'
    open.type = 'button'
    open.textContent = t('open')
    open.addEventListener('click', async () => {
      open.disabled = true
      try { await bridge.openServer(server.id) } finally { open.disabled = false }
    })

    const remove = document.createElement('button')
    remove.className = 'btn-remove'
    remove.type = 'button'
    remove.textContent = t('remove')
    remove.addEventListener('click', async () => {
      if (!window.confirm(state.strings.confirmRemove(server.label))) return
      await bridge.removeServer(server.id)
      await refresh()
    })

    actions.append(open, remove)
    row.append(badge, meta, actions)
    list.append(row)
  }
}

async function refresh() {
  const snapshot = await bridge.getState()
  state.servers = snapshot.servers ?? []
  state.locale = (snapshot.locale ?? 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en'
  state.strings = STRINGS[state.locale]
  applyStaticText()
  renderServers()
  const version = document.getElementById('version-label')
  version.textContent = `v${snapshot.version ?? ''}`
}

async function onSubmit(event) {
  event.preventDefault()
  const input = document.getElementById('server-input')
  const button = document.getElementById('add-button')
  const value = input.value.trim()
  if (value === '') return
  button.disabled = true
  setMessage(t('probing'), 'progress')
  try {
    const result = await bridge.addServer(value)
    if (!result.ok) {
      const message = state.strings.errors[result.error] ?? result.error
      setMessage(message, 'error')
      return
    }
    if (!result.entry.secure) setMessage(t('insecureHttp'), 'warn')
    else setMessage(result.existing ? t('duplicate') : t('added'), 'ok')
    input.value = ''
    await refresh()
    await bridge.openServer(result.entry.id)
  } finally {
    button.disabled = false
  }
}

document.getElementById('add-form').addEventListener('submit', onSubmit)
if (typeof bridge.onFocusAddForm === 'function') {
  bridge.onFocusAddForm(() => document.getElementById('server-input').focus())
}
void refresh()
