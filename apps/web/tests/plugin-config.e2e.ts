// Web e2e scenario: the Plugins page's Configuration group — the cards a
// deployment's exposed host-plane namespaces produce, one field edited through the real
// wire down to `$DSH_HOME/settings.yaml`, and the override badge and reset
// that layering produces. Zero model calls: everything is client state plus
// the settings document on a blank frame, so there is no fixture and a stray
// stream would fail loud on the open llm seam.
import { responsiveBrowser } from './responsive-browser.ts'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'

import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { join } from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { ZH_BROWSER_LOCALE, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/plugin-config', import.meta.url))
const SECTION_EXPECTED = join(SNAPSHOT_DIR, 'section.expected.md')
const MODE = webSnapshotMode()
const WEB_CREDENTIAL_REF = 'DSH_PLUGIN_CONFIG_E2E_UNUSED_KEY'
const CREDENTIAL_DESCRIBE = /\/api\/credentials\.describe(?:\?.*)?$/

/** Whether a request is the web-search card's single-reference credential hint. */
function webCredentialHint(request: { url(): string; postDataJSON(): unknown }): boolean {
  if (!CREDENTIAL_DESCRIBE.test(request.url())) return false
  const envelope = request.postDataJSON() as { payload?: { refs?: string[] } }
  return envelope.payload?.refs?.length === 1 && envelope.payload.refs[0] === WEB_CREDENTIAL_REF
}

describe('web e2e: plugin configuration section', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let credentialHints = 0

  beforeAll(async () => {
    scaffold = await launchWebScaffold({
      deepSeekSearch: { apiKeyEnv: WEB_CREDENTIAL_REF },
      deepSeekWebApi: { apiKeyEnv: WEB_CREDENTIAL_REF },
    })
    browser = await responsiveBrowser.launch()
    // Chinese browser: the panel asserts the localized copy the client
    // derives from it, as the rest of the settings surface does.
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    page.on('request', (request) => { if (webCredentialHint(request)) ++credentialHints })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  /**
   * Bring the sidebar Plugins panel back to its card list. The scenarios
   * share one page so the settings document accumulates across them; a
   * previous scenario may have left an item's page open, which its crumb
   * closes first.
   */
  async function openPlugins() {
    const panel = page.locator('[data-plugin-panel]')
    if (await panel.count() === 0) {
      await page.getByRole('navigation', { name: '面板' }).getByRole('button', { name: '插件', exact: true }).click()
      await panel.waitFor({ timeout: 10_000 })
    }
    const back = panel.getByRole('button', { name: '返回插件', exact: true })
    if (await back.count() > 0) await back.click()
    // The Configuration group lists the namespaces this composition serves.
    const group = panel.locator('[data-plugin-group="basic"]')
    await group.getByRole('button', { name: '查看 终端', exact: true }).waitFor({ timeout: 10_000 })
    return panel
  }

  /** Open one configuration item's page inside the panel. */
  async function openItem(name: string) {
    const panel = await openPlugins()
    await panel.getByRole('button', { name: `查看 ${name}`, exact: true }).click()
    await panel.locator('[data-plugin-item-detail]').waitFor({ timeout: 10_000 })
    return panel
  }

  /** The settings document as the Host has written it so far. */
  async function settingsDocument(): Promise<string> {
    return readFile(join(scaffold.harnessHome, 'settings.yaml'), 'utf8').catch(() => '')
  }

  it('shows one card per exposed host-plane namespace', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-plugin-config-cards'))
    const panel = await openPlugins()

    // Each card belongs to a Host settings namespace served by this composition.
    const group = panel.locator('[data-plugin-group="basic"]')
    for (const name of ['终端', 'Agent 循环', '子智能体', '模型选择', '网页搜索', '记忆']) {
      await expect.poll(async () => group.getByRole('button', { name: `查看 ${name}`, exact: true }).count(), { timeout: 10_000 }).toBe(1)
    }
    // The form lives on the item's own page: the card shows the one-liner only.
    expect(await panel.getByLabel('命令超时（毫秒）').count()).toBe(0)
    expect(credentialHints).toBe(0)

    const snapshot = await captureStableAria(page, '[data-plugin-panel]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(SECTION_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('stages an edit and writes it only when saved', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-plugin-config-write'))
    const panel = await openItem('终端')

    const timeout = panel.getByLabel('命令超时（毫秒）')
    await timeout.waitFor({ timeout: 10_000 })
    // The composed default this deployment ships, before any user layer.
    expect(await timeout.inputValue()).toBe('60000')
    await timeout.fill('12000')
    await timeout.blur()

    // Nothing crosses the wire until the user saves: leaving the control is
    // not a decision to store the value.
    expect(await settingsDocument()).not.toContain('timeoutMs')
    const save = panel.getByRole('button', { name: '保存', exact: true })
    await expect.poll(() => save.isEnabled(), { timeout: 5_000 }).toBe(true)
    await save.click()

    await expect.poll(async () => (await settingsDocument()).includes('timeoutMs: 12000'), { timeout: 10_000 })
      .toBe(true)
    // Presence in the user layer is what the badge reports, and the reset is
    // offered only for a field that has one.
    await expect.poll(() => panel.getByText('已覆盖').count(), { timeout: 5_000 }).toBe(1)
    expect(await panel.getByRole('button', { name: '恢复默认' }).count()).toBe(1)
    // A settled form offers no save to repeat.
    await expect.poll(() => save.isDisabled(), { timeout: 5_000 }).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('drops a staged edit on discard without touching the document', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-plugin-config-discard'))
    const panel = await openItem('终端')
    const timeout = panel.getByLabel('命令超时（毫秒）')
    await timeout.waitFor({ timeout: 10_000 })

    await timeout.fill('7000')
    await panel.getByRole('button', { name: '放弃修改' }).click()

    await expect.poll(() => timeout.inputValue(), { timeout: 5_000 }).toBe('12000')
    expect(await settingsDocument()).toContain('timeoutMs: 12000')
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('refuses to save a draft that is not a number', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-plugin-config-invalid'))
    const panel = await openItem('终端')
    const timeout = panel.getByLabel('命令超时（毫秒）')
    await timeout.waitFor({ timeout: 10_000 })

    await timeout.fill('soon')

    const save = panel.getByRole('button', { name: '保存', exact: true })
    await expect.poll(() => save.isDisabled(), { timeout: 5_000 }).toBe(true)
    expect(await panel.getByText('请填数字；留空表示使用默认值。').count()).toBe(1)
    await panel.getByRole('button', { name: '放弃修改' }).click()
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('clears the field back to the composed default on reset', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-plugin-config-reset'))
    const panel = await openItem('终端')
    const timeout = panel.getByLabel('命令超时（毫秒）')
    await timeout.waitFor({ timeout: 10_000 })
    expect(await timeout.inputValue()).toBe('12000')

    // The reset stages the composed default; the document still carries the
    // override until the save lands.
    await panel.getByRole('button', { name: '恢复默认' }).click()
    await expect.poll(() => timeout.inputValue(), { timeout: 5_000 }).toBe('60000')
    expect(await settingsDocument()).toContain('timeoutMs: 12000')

    await panel.getByRole('button', { name: '保存', exact: true }).click()

    await expect.poll(async () => (await settingsDocument()).includes('timeoutMs'), { timeout: 10_000 })
      .toBe(false)
    expect(await timeout.inputValue()).toBe('60000')
    expect(await panel.getByText('已覆盖').count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('keeps edits made while a real settings save is awaiting its reply', async () => {
    const panel = await openItem('终端')
    const timeout = panel.getByLabel('命令超时（毫秒）')
    await timeout.fill('9000')
    const arrived = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const drained = Promise.withResolvers<undefined>()
    const pattern = /\/api\/settings\.mutate(?:\?.*)?$/
    await page.route(pattern, async (route) => {
      try {
        const response = await route.fetch()
        arrived.resolve(undefined)
        await release.promise
        await route.fulfill({ response })
      } finally { drained.resolve(undefined) }
    }, { times: 1 })
    try {
      await panel.getByRole('button', { name: '保存', exact: true }).click()
      await arrived.promise
      expect(await settingsDocument()).toContain('timeoutMs: 9000')
      await timeout.fill('12000')
      release.resolve(undefined)
      await drained.promise
      const save = panel.getByRole('button', { name: '保存', exact: true })
      await expect.poll(() => save.isEnabled()).toBe(true)
      expect(await timeout.inputValue()).toBe('12000')
      await save.click()
      await expect.poll(async () => (await settingsDocument()).includes('timeoutMs: 12000')).toBe(true)
    } finally {
      release.resolve(undefined)
      await page.unroute(pattern)
    }
  })

  it('reads a credential hint on detail demand and recovers from an unavailable response on reopening', async () => {
    const arrived = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const drained = Promise.withResolvers<undefined>()
    const before = credentialHints
    expect(before).toBe(0)
    let held = false
    await page.route(CREDENTIAL_DESCRIBE, async (route) => {
      if (!webCredentialHint(route.request()) || held) {
        await route.fallback()
        return
      }
      held = true
      try {
        arrived.resolve(undefined)
        const response = await route.fetch()
        const envelope = await response.json() as { type: string; rpcId: string }
        await release.promise
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ...envelope,
            result: { ok: false, error: { code: 'credentials-unavailable', message: 'Fixture credential hint unavailable', details: {} } },
          }),
        })
      } finally { drained.resolve(undefined) }
    })
    try {
      const [, panel] = await Promise.all([
        page.waitForRequest(webCredentialHint, { timeout: 10_000 }),
        openItem('网页搜索'),
      ])
      await arrived.promise
      await panel.getByText('正在查询密钥状态…', { exact: true }).waitFor()
      expect(await panel.getByText('未配置密钥；仅使用 DeepSeek 账号模型的对话可以通过默认接口地址搜索。', { exact: true }).count()).toBe(0)
      expect(credentialHints - before).toBe(1)
      const pending = await captureStableAria(page, '[data-plugin-item-detail="web-search-deepseek"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'web-search-key-pending.expected.md'), pending, MODE)
      release.resolve(undefined)
      await drained.promise
      await panel.getByText('暂时无法获取密钥状态，重新打开此页面可重试', { exact: true }).waitFor()
      expect(await panel.getByLabel('API Key', { exact: true }).isEnabled()).toBe(true)
      const unavailable = await captureStableAria(page, '[data-plugin-item-detail="web-search-deepseek"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'web-search-key-unavailable.expected.md'), unavailable, MODE)
      await page.unroute(CREDENTIAL_DESCRIBE)
      await openPlugins()
      expect(credentialHints - before).toBe(1)
      await openItem('网页搜索')
      await panel.getByText('未配置密钥；仅使用 DeepSeek 账号模型的对话可以通过默认接口地址搜索。', { exact: true }).waitFor()
      expect(credentialHints - before).toBe(2)
      const recovered = await captureStableAria(page, '[data-plugin-item-detail="web-search-deepseek"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'web-search-key-recovered.expected.md'), recovered, MODE)
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      release.resolve(undefined)
      if (held) await drained.promise
      await page.unroute(CREDENTIAL_DESCRIBE)
    }
  }, 60_000)

  it('shows a refused credential replacement without erasing the draft or the stored key', async () => {
    // The card resolves the credential reference the mounted section names:
    // the scaffold configures DSH_PLUGIN_CONFIG_E2E_UNUSED_KEY for both APIs.
    const ref = credentialRef(WEB_CREDENTIAL_REF)
    await scaffold.ctx.credentials.set(ref, 'plugin-fixture-original')
    const panel = await openItem('网页搜索')
    const key = panel.getByLabel('API Key', { exact: true })
    await key.fill('plugin-fixture-replacement')
    const removeLayer = scaffold.ctx.credentials.registerReadOnlyLayer({
      id: 'plugin-card-refusal', owns: candidate => candidate === ref,
      resolve: async () => ({ value: 'plugin-fixture-original', source: 'acceptance' }),
      describe: async () => ({ configured: true, writable: false, source: 'acceptance' }),
    })
    try {
      await panel.getByRole('button', { name: '保存', exact: true }).click()
      await panel.getByText('本部署没有接受这些值，已保留供你修改。', { exact: true }).waitFor()
      expect(await key.inputValue()).toBe('plugin-fixture-replacement')
      expect((await scaffold.ctx.credentials.resolve(ref))?.value).toBe('plugin-fixture-original')
      const snapshot = await captureStableAria(page, '[data-plugin-item-detail="web-search-deepseek"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'refused-key.expected.md'), snapshot, MODE)
    } finally { removeLayer() }
    expect(tripwire.pageErrors).toEqual([])
  })

  it('switches search and fetch to the Search and Fetch APIs together and preserves each API endpoint', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-search-api-settings'))
    const panel = await openItem('网页搜索')
    const toggle = panel.getByRole('switch', { name: '启用新版 Web 搜索 API', exact: true })
    const automatic = panel.getByRole('switch', { name: '按模型自动选择搜索方式', exact: true })
    expect(await automatic.getAttribute('aria-checked')).toBe('false')
    const endpoint = panel.locator('#plugin-config-web-search-endpoint')
    const maxUses = panel.getByLabel('单次请求最多搜索次数', { exact: true })
    const save = panel.getByRole('button', { name: '保存', exact: true })
    // The scenarios share one card instance: a previous refusal keeps its draft
    // and failed marker, which this scenario must not carry.
    const discard = panel.getByRole('button', { name: '放弃修改', exact: true })
    if (await discard.isEnabled()) await discard.click()
    // The shipped composition selects the Search API for search and keeps the
    // plain fetch provider; the switch reads its position from the search side.
    expect(await toggle.getAttribute('aria-checked')).toBe('true')
    expect(await panel.getByRole('link', { name: '网页搜索与抓取指南', exact: true }).getAttribute('href'))
      .toBe('https://api-docs.deepseek.com/zh-cn/guides/search')
    expect(await panel.getByLabel('Search / Fetch API 基础地址', { exact: true }).count()).toBe(1)
    const count = panel.getByLabel('每次搜索结果数', { exact: true })
    expect(await count.inputValue()).toBe('10')
    expect(await endpoint.inputValue()).toBe('https://api.deepseek.com/v1/tools')
    expect(await maxUses.count()).toBe(0)
    expect(await save.isDisabled()).toBe(true)
    await endpoint.fill('https://search-api.test/api/v1/tools')
    await save.click()
    await expect.poll(() => save.isDisabled()).toBe(true)
    await toggle.focus()
    await page.keyboard.press('Space')
    expect(await panel.getByLabel('Messages API 基础地址', { exact: true }).count()).toBe(1)
    expect(await endpoint.inputValue()).toBe('')
    expect(await count.count()).toBe(0)
    expect(await maxUses.inputValue()).toBe('5')
    await endpoint.fill('https://messages.test/anthropic/v1')
    await save.click()
    await expect.poll(() => save.isDisabled()).toBe(true)
    await expect.poll(settingsDocument).toContain('searchProvider: deepseek-official')
    await expect.poll(settingsDocument).not.toContain('fetchProvider: deepseek-fetch-api')
    await automatic.click()
    expect(await toggle.isDisabled()).toBe(true)
    await save.click()
    await expect.poll(settingsDocument).toContain('routeSearchByModel: true')
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openItem('网页搜索')
    expect(await automatic.getAttribute('aria-checked')).toBe('true')
    expect(await toggle.isDisabled()).toBe(true)
    const excerpt = panel.getByRole('switch', { name: '随搜索词附上用户问题片段', exact: true })
    expect(await excerpt.getAttribute('aria-checked')).toBe('true')
    await panel.getByText('已配置密钥。', { exact: true }).waitFor()
    const routed = await captureStableAria(page, '[data-plugin-item-detail="web-search-deepseek"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'web-search-automatic.expected.md'), routed, MODE)
    await excerpt.click()
    await save.click()
    await expect.poll(settingsDocument).toContain('sendOriginalQuestion: false')
    await expect.poll(() => save.isDisabled()).toBe(true)
    await automatic.click()
    await save.click()
    await expect.poll(settingsDocument).not.toContain('routeSearchByModel: true')
    await expect.poll(settingsDocument).toContain('searchProvider: deepseek-official')
    await expect.poll(settingsDocument).not.toContain('fetchProvider: deepseek-fetch-api')
    await expect.poll(() => toggle.isDisabled()).toBe(false)
    expect(await endpoint.inputValue()).toBe('https://messages.test/anthropic/v1')
    expect(await excerpt.count()).toBe(0)
    await toggle.click()
    expect(await excerpt.getAttribute('aria-checked')).toBe('false')
    await excerpt.click()
    expect(await endpoint.inputValue()).toBe('https://search-api.test/api/v1/tools')
    await count.fill('51')
    await panel.getByText('请填 1–50 的整数；留空表示使用默认值。', { exact: true }).waitFor()
    expect(await save.isDisabled()).toBe(true)
    expect(await toggle.isDisabled()).toBe(true)
    await count.fill('10')
    await save.click()
    await expect.poll(() => save.isDisabled()).toBe(true)
    // Switching back reverts searchProvider to the deployment default — the
    // override is removed rather than rewritten — while fetch lands explicitly.
    await expect.poll(settingsDocument).not.toContain('searchProvider:')
    await expect.poll(settingsDocument).toContain('fetchProvider: deepseek-fetch-api')
    await expect.poll(settingsDocument).toContain('baseURL: https://search-api.test/api/v1/tools')
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openItem('网页搜索')
    expect(await toggle.getAttribute('aria-checked')).toBe('true')
    expect(await endpoint.inputValue()).toBe('https://search-api.test/api/v1/tools')
    await panel.getByText('已配置密钥。', { exact: true }).waitFor()
    const snapshot = await captureStableAria(page, '[data-plugin-panel]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'web-search.expected.md'), snapshot, MODE)
    await panel.getByRole('button', { name: '恢复默认', exact: true }).click()
    expect(await endpoint.inputValue()).toBe('https://api.deepseek.com/v1/tools')
    await save.click()
    await expect.poll(() => save.isDisabled()).toBe(true)
    await expect.poll(settingsDocument).not.toContain('https://search-api.test/api/v1/tools')
    await toggle.click()
    expect(await endpoint.inputValue()).toBe('https://messages.test/anthropic/v1')
    await save.click()
    await expect.poll(() => save.isDisabled()).toBe(true)
    await expect.poll(settingsDocument).toContain('searchProvider: deepseek-official')
    await expect.poll(settingsDocument).not.toContain('fetchProvider: deepseek-fetch-api')
    expect(await settingsDocument()).toContain('baseURL: https://messages.test/anthropic/v1')
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('edits subagent depth and capacity through the real settings owner', async () => {
    const panel = await openItem('子智能体')
    const depth = panel.getByLabel('最大递归深度', { exact: true })
    const capacity = panel.getByLabel('子智能体并行数量上限', { exact: true })
    expect(await depth.inputValue()).toBe('1')
    expect(await capacity.inputValue()).toBe('8')
    await panel.getByRole('button', { name: '最大递归深度说明', exact: true }).click()
    await panel.getByRole('button', { name: '子智能体并行数量上限说明', exact: true }).click()
    const snapshot = await captureStableAria(page, '[data-plugin-item-detail="subagent"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'subagent-limits.expected.md'), snapshot, MODE)
    await depth.fill('-1')
    await expect.poll(() => panel.getByRole('button', { name: '保存', exact: true }).isDisabled()).toBe(true)
    await depth.fill('0')
    await capacity.fill('3')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(async () => (await settingsDocument()).includes('maxDepth: 0')).toBe(true)
    await expect.poll(async () => (await settingsDocument()).includes('maxActiveSubagents: 3')).toBe(true)
    expect(scaffold.ctx.subagents.resolveMaxDepth()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('saves model authorization atomically and retains choices when disabled', async () => {
    const panel = await openItem('模型选择')
    const card = panel.locator('[data-plugin-item-detail="subagent-model-selection-settings"]')
    const enabled = card.getByRole('switch', { name: '允许 Agent 为子智能体选择模型' })
    expect(await enabled.getAttribute('aria-checked')).toBe('false')
    await enabled.click()
    await card.getByRole('checkbox', { name: /deepseek-v4-flash$/ }).waitFor()
    expect(await card.getByRole('button', { name: '保存', exact: true }).isDisabled()).toBe(true)
    await card.getByRole('checkbox', { name: /deepseek-v4-flash$/ }).check()
    const snapshot = await captureStableAria(page, '[data-plugin-item-detail="subagent-model-selection-settings"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'subagent-models.expected.md'), snapshot, MODE)
    await card.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(() => scaffold.ctx.subagentModelSelection.current()).toEqual({
      enabled: true, allowedModels: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
    })
    await expect.poll(() => card.getByRole('button', { name: '保存', exact: true }).isDisabled()).toBe(true)
    await enabled.click()
    await card.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(() => scaffold.ctx.subagentModelSelection.current()).toEqual({
      enabled: false, allowedModels: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
    })
    expect(tripwire.pageErrors).toEqual([])
  })

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'web-search-automatic.expected.md',
      'section.expected.md', 'refused-key.expected.md', 'subagent-limits.expected.md', 'subagent-models.expected.md', 'web-search.expected.md',
      'web-search-key-pending.expected.md', 'web-search-key-unavailable.expected.md', 'web-search-key-recovered.expected.md',
    ])
  })
})
