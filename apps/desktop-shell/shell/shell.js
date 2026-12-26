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
    addAnyway: '仍然添加',
    unverified: {
      network: '无法连接该服务器（请检查地址和网络）。如果地址无误，你仍然可以添加后稍后使用。',
      'http-status': '服务器未返回 CoHarness 身份信息：它可能版本过旧（缺少实例端点），也可能不是 CoHarness。',
      'invalid-body': '服务器的响应无法识别：它可能版本过旧，也可能不是 CoHarness。',
      'not-coharness': '该地址看起来不是 CoHarness 服务器。',
    },
    errors: {
      'invalid-url': '地址格式不正确，请输入域名或完整网址，例如 harness.example.com',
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
    addAnyway: 'Add anyway',
    unverified: {
      network: 'Cannot reach this server (check the address and your network). If the address is correct, you can still add it and use it later.',
      'http-status': 'The server returned no CoHarness identity: it may run an older version without the instance endpoint, or it is not CoHarness.',
      'invalid-body': 'The server response was not recognizable: it may run an older version, or it is not CoHarness.',
      'not-coharness': 'This address does not look like a CoHarness server.',
    },
    errors: {
      'invalid-url': 'Invalid address. Enter a host or URL such as harness.example.com',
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

const serverInput = document.getElementById('server-input')
const addButton = document.getElementById('add-button')
const addAnywayButton = document.getElementById('add-anyway-button')
let inputRevision = 0
let unverifiedAddress = null

function setUnverifiedAddress(address) {
  unverifiedAddress = address
  document.getElementById('unverified-row').hidden = address === null
}

async function attemptAdd(allowUnverified) {
  const value = serverInput.value.trim()
  if (addButton.disabled || value === '') return
  if (allowUnverified && value !== unverifiedAddress) return
  const revision = inputRevision
  addButton.disabled = true
  addAnywayButton.disabled = true
  setUnverifiedAddress(null)
  setMessage(t('probing'), 'progress')
  try {
    const result = await bridge.addServer(value, allowUnverified)
    if (revision !== inputRevision || value !== serverInput.value.trim()) {
      // The main process saves successful additions before replying.
      if (result.ok) await refresh()
      return
    }
    if (!result.ok) {
      if (result.error === 'unverified') {
        const warning = state.strings.unverified[result.reason] ?? state.strings.unverified['not-coharness']
        setMessage(warning, 'warn')
        setUnverifiedAddress(value)
        return
      }
      setMessage(state.strings.errors[result.error] ?? result.error, 'error')
      return
    }
    if (!result.entry.secure) setMessage(t('insecureHttp'), 'warn')
    else setMessage(result.existing ? t('duplicate') : t('added'), 'ok')
    serverInput.value = ''
    await refresh()
    if (revision === inputRevision) await bridge.openServer(result.entry.id)
  } finally {
    addButton.disabled = false
    addAnywayButton.disabled = false
  }
}

serverInput.addEventListener('input', () => {
  inputRevision++
  setUnverifiedAddress(null)
  setMessage('')
})

addAnywayButton.addEventListener('click', () => attemptAdd(true))
document.getElementById('add-form').addEventListener('submit', (event) => {
  event.preventDefault()
  return attemptAdd(false)
})
if (typeof bridge.onFocusAddForm === 'function') {
  bridge.onFocusAddForm(() => serverInput.focus())
}
void refresh()
