// Web e2e scenario: Markdown image rendering through the real composition.
// A validated session assembled through the Session API is seeded cold, a
// separate image origin proves remote loads carry no referrer, and real
// files below the scaffold workspace exercise the authenticated /api/file
// route, its byte cap, and the preview/lightbox affordances.
import { nativeTabKey, responsiveBrowser } from './responsive-browser.ts'
import type {} from '@deepseek-ai/dsh-host-apiproxy'
import { auditWorkflowState, newWorkflowPage, workflowMatrixEnabled } from './workflow-responsive-state.ts'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'

import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
import { createMessage, createSystemMessage, createUserMessage, type ImageBlock } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import { DEFAULT_MAX_IMAGE_BYTES } from '@deepseek-ai/dsh-attachment-local'
import {
  assertFixtureInventory,
  captureStableAria,
  compareOrRefreshGolden,
  launchWebScaffold,
  seedSession,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/markdown-images', import.meta.url))
const UI_EXPECTED = fileURLToPath(new URL('./snapshots/markdown-images/ui.expected.md', import.meta.url))
const MODE = webSnapshotMode()
const SEED_ID = 'markdown-images-web-e2e'
const ATTACHMENTS_EXPECTED = fileURLToPath(new URL('./snapshots/markdown-images/attachments.expected.md', import.meta.url))
const IMAGE_SEED_ID = 'trajectory-images-web-e2e'
const IMAGE_NAME = 'durable-image.png'
const REMOTE_ALT = 'Remote test image'
const LOCAL_ALT = 'Local test image'
const WORKSPACE_ALT = 'Workspace test image'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

interface ImageOrigin {
  server: Server
  url: string
  requests: Array<{ path: string | undefined; referer: string | undefined }>
}

/** Start the deterministic remote image origin used by this browser scenario. */
async function startImageOrigin(): Promise<ImageOrigin> {
  const requests: ImageOrigin['requests'] = []
  const server = createServer((request, response) => {
    requests.push({ path: request.url, referer: request.headers.referer })
    response.writeHead(200, {
      'cache-control': 'no-store',
      'content-length': PNG.length,
      'content-type': 'image/png',
    })
    response.end(PNG)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('image origin did not expose an IP socket')
  }
  return {
    server,
    url: `http://127.0.0.1:${String(address.port)}/image.png`,
    requests,
  }
}

/** Stop one image origin after the browser and host release their requests. */
async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve()
      else reject(error)
    })
  })
}

/** Build one closed, invariant-checked session fixture with remote and local image Markdown. */
function markdownImageFixture(remoteUrl: string, outsidePath: string): string {
  const session = Session.create(SessionId('markdown-image-source'))
  const eventTimeOrigin = new Date().setHours(12, 0, 0, 0)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('Fixture system prompt.'),
  }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Show the Markdown image policy.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Markdown image policy',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('assistant/message', {
    stream: [],
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{
        type: 'text',
        text: [
          '## Markdown images',
          '',
          `![${REMOTE_ALT}](${remoteUrl})`,
          '',
          `![${LOCAL_ALT}](./local-image.png)`,
          '',
          `![${WORKSPACE_ALT}]({{cwd}}/valid.png)`,
          '',
          '[View comparison](./valid.png)',
          '',
          '![Space path]({{cwd}}/test workspace/测试图.png)',
          '',
          '![Encoded path]({{cwd}}/test%20workspace/测试图.png)',
          '',
          '![Encoded filename]({{cwd}}/test%20workspace/测试%23100%25.png)',
          '',
          '![Oversized image]({{cwd}}/oversized.png)',
          '',
          `![Outside workspace image](${outsidePath})`,
          '',
          '![Missing image]({{cwd}}/missing.png)',
          '',
          '![]({{cwd}}/corrupt.png)',
          '',
          'REMOTE_IMAGE_DONE',
        ].join('\n'),
      }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const header = {
    type: 'session',
    version: SESSION_FORMAT_VERSION,
    id: '{{sessionId}}',
    createdAt: 0,
    cwd: '{{cwd}}',
    isSeeded: false,
    delegationDepth: 0,
  }
  return [
    JSON.stringify(header),
    // Spaced event times, exactly as the sibling markdown fixtures pin them:
    // the stats line renders its LLM segment only while the step's measured
    // milliseconds exceed zero, so a fixture that leaves the times unset lets
    // the replay's own speed decide whether the golden matches.
    ...session.snapshotEvents().map(event => JSON.stringify({
      ...event,
      time: eventTimeOrigin + event.seq * 1_000,
    })),
    '',
  ].join('\n')
}

/** Build durable user and assistant image content for the shared gallery readers. */
function durableImageFixture(image: ImageBlock): string {
  const session = Session.create(SessionId('durable-image-source'))
  const eventTimeOrigin = new Date().setHours(12, 0, 0, 0)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage('Fixture system prompt.'),
  }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Durable user image' }, image],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Durable image sources', messageSeqs: [user.seq], source: { kind: 'fallback' },
  })
  session.append('assistant/message', {
    stream: [], turn: 1, step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'Durable assistant image' }, image],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const header = {
    type: 'session', version: SESSION_FORMAT_VERSION, id: '{{sessionId}}',
    createdAt: 0, cwd: '{{cwd}}', isSeeded: false, delegationDepth: 0,
  }
  return [
    JSON.stringify(header),
    ...session.snapshotEvents().map(event => JSON.stringify({ ...event, time: eventTimeOrigin + event.seq * 1_000 })),
    '',
  ].join('\n')
}

describe('web e2e: Markdown image rendering', () => {
  let scaffold: WebScaffold
  let imageOrigin: ImageOrigin
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const mediaResponses = new Map<string, number>()

  beforeAll(async () => {
    imageOrigin = await startImageOrigin()
    scaffold = await launchWebScaffold({})
    await writeFile(join(scaffold.workspaceCwd, 'valid.png'), PNG)
    await writeFile(join(scaffold.workspaceCwd, 'local-image.png'), PNG)
    await mkdir(join(scaffold.workspaceCwd, 'test workspace'))
    await writeFile(join(scaffold.workspaceCwd, 'test workspace/测试图.png'), PNG)
    await writeFile(join(scaffold.workspaceCwd, 'test workspace/测试#100%.png'), PNG)
    await writeFile(join(scaffold.workspaceCwd, 'corrupt.png'), 'invalid image')
    const oversized = await open(join(scaffold.workspaceCwd, 'oversized.png'), 'w')
    try {
      await oversized.truncate(DEFAULT_MAX_IMAGE_BYTES + 1)
    } finally {
      await oversized.close()
    }
    await mkdir(scaffold.persistenceRoot, { recursive: true })
    const outsidePath = join(scaffold.persistenceRoot, 'outside.png')
    await writeFile(outsidePath, PNG)
    await writeFile(
      join(scaffold.workspaceCwd, 'active.html'),
      '<p>File preview</p><script>document.body.dataset.scriptRan = "yes"</script>',
    )
    await seedSession(scaffold, markdownImageFixture(imageOrigin.url, outsidePath), SEED_ID)
    const attachment = await scaffold.ctx.attachments.saveImage({
      data: PNG, mediaType: 'image/png', name: IMAGE_NAME,
    })
    await seedSession(scaffold, durableImageFixture({ type: 'image', attachment }), IMAGE_SEED_ID)
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    page.on('response', (response) => {
      const url = new URL(response.url())
      if (url.pathname !== '/api/file') return
      const path = url.searchParams.get('path')
      if (path !== null) mediaResponses.set(path, response.status())
    })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (imageOrigin !== undefined) await stopServer(imageOrigin.server).catch((error: unknown) => failures.push(error))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'markdown-images e2e cleanup failed')
  })

  it('authenticates file requests and isolates directly opened active content', async () => {
    const path = `/api/file?path=${encodeURIComponent(join(scaffold.workspaceCwd, 'active.html'))}`
    const unauthenticated = await fetch(new URL(path, scaffold.baseUrl))
    expect(unauthenticated.status).toBe(401)
    await unauthenticated.body?.cancel()
    const preview = await newEnglishPage(browser)
    await preview.context().addCookies(await page.context().cookies())
    try {
      const response = await preview.goto(new URL(path, scaffold.baseUrl).href)
      expect(response?.status()).toBe(200)
      await preview.getByText('File preview', { exact: true }).waitFor()
      expect(await preview.locator('body').getAttribute('data-script-ran')).toBeNull()
    } finally {
      await preview.close()
    }
  })

  it.skipIf(MODE === 'record')('loads permitted images and shows authored text for failures', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-markdown-images'))
    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator(`[data-row-key^="session:"][data-row-key*="${SEED_ID}"]`)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    await expect.poll(() => page.getByText('REMOTE_IMAGE_DONE', { exact: true }).count(), {
      timeout: 15_000,
    }).toBe(1)

    const image = page.getByRole('img', { name: REMOTE_ALT })
    await image.waitFor({ timeout: 10_000 })
    await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth), {
      timeout: 10_000,
    }).toBeGreaterThan(0)
    expect(await image.evaluate((element) => {
      const computed = getComputedStyle(element)
      return {
        borderRadius: computed.borderRadius,
        decoding: element.getAttribute('decoding'),
        loading: element.getAttribute('loading'),
        maxWidth: computed.maxWidth,
        referrerPolicy: element.getAttribute('referrerpolicy'),
      }
    })).toEqual({
      borderRadius: '8px',
      decoding: 'async',
      loading: 'lazy',
      maxWidth: 'min(100%, 640px)',
      referrerPolicy: 'no-referrer',
    })
    await expect.poll(() => page.getByRole('img', { name: LOCAL_ALT })
      .evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
    for (const name of ['Space path', 'Encoded path', 'Encoded filename']) {
      await expect.poll(() => page.getByRole('img', { name, exact: true })
        .evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
    }
    const workspaceImage = page.getByRole('img', { name: WORKSPACE_ALT })
    await expect.poll(() => mediaResponses.get(join(scaffold.workspaceCwd, 'valid.png'))).toBe(200)
    await expect.poll(() => workspaceImage.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
    const previewUrl = await workspaceImage.evaluate(element => (element as HTMLImageElement).src)
    expect(new URL(previewUrl).searchParams.get('sessionId')).toBe(SEED_ID)
    const outsideImage = page.getByRole('img', { name: 'Outside workspace image' })
    await expect.poll(() => outsideImage.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
    for (const alt of ['Oversized image', 'Missing image']) {
      await page.getByText(`Image preview unavailable · ${alt}`, { exact: true }).waitFor()
      expect(await page.getByRole('img', { name: alt }).count()).toBe(0)
    }
    await page.getByText(`Image preview unavailable · ${join(scaffold.workspaceCwd, 'corrupt.png')}`, { exact: true }).waitFor()
    expect(mediaResponses).toEqual(new Map([
      [join(scaffold.workspaceCwd, 'valid.png'), 200],
      [join(scaffold.workspaceCwd, 'local-image.png'), 200],
      [join(scaffold.workspaceCwd, 'test workspace/测试图.png'), 200],
      [join(scaffold.workspaceCwd, 'test workspace/测试#100%.png'), 200],
      [join(scaffold.workspaceCwd, 'oversized.png'), 413],
      [join(scaffold.persistenceRoot, 'outside.png'), 200],
      [join(scaffold.workspaceCwd, 'missing.png'), 404],
      [join(scaffold.workspaceCwd, 'corrupt.png'), 200],
    ]))
    expect(imageOrigin.requests).toEqual([{ path: '/image.png', referer: undefined }])

    await page.getByRole('button', { name: `View full image: ${WORKSPACE_ALT}`, exact: true }).click()
    const lightbox = page.getByRole('dialog', { name: 'Image preview', exact: true })
    await lightbox.waitFor()
    await lightbox.getByRole('button', { name: 'Close image preview' }).click()
    await lightbox.waitFor({ state: 'detached' })
    const link = page.getByRole('button', { name: 'View comparison', exact: true })
    await link.hover()
    const hoverImage = page.getByRole('img', { name: './valid.png', exact: true })
    await hoverImage.waitFor()
    await expect.poll(() => hoverImage.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
    await page.keyboard.press('Escape')
    await hoverImage.waitFor({ state: 'detached' })
    await link.press(nativeTabKey())
    await page.keyboard.press(nativeTabKey('backward'))
    await hoverImage.waitFor()
    await page.keyboard.press('Escape')
    await hoverImage.waitFor({ state: 'detached' })

    await page.locator('[data-conversation-scroll]').evaluate((host) => { host.scrollTop = host.scrollHeight })
    await expect.poll(() => page.getByRole('button', { name: 'Back to bottom', exact: true }).count()).toBe(0)
    const snapshot = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(SEED_ID).join('{{seededId}}')
      .replace(/ \d{1,2}\/\d{1,2} (?=\{\{clock\}\})/g, ' ')
    await compareOrRefreshGolden(UI_EXPECTED, snapshot, MODE)

    // The hover preview clears the link's box instead of covering it.
    await link.evaluate((element) => { element.scrollIntoView({ block: 'end' }) })
    await page.mouse.move(0, 0)
    await link.hover()
    await hoverImage.waitFor()
    const linkRect = await link.boundingBox()
    if (linkRect === null) throw new Error('image link is not visible')
    const previewRect = await hoverImage.evaluate((element) => {
      const rect = element.parentElement!.parentElement!.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom }
    })
    expect(previewRect.bottom <= linkRect.y || previewRect.top >= linkRect.y + linkRect.height).toBe(true)
    const thumbnailRect = await hoverImage.boundingBox()
    if (thumbnailRect === null) throw new Error('image preview is not visible')
    expect(thumbnailRect.y + thumbnailRect.height).toBeLessThanOrEqual(previewRect.bottom)
    // Activation keeps its ordinary file-opening target. The single-session
    // composition mounts no workspace file-preview surface, so the gesture
    // reaches the Host's `openPath` with the workspace-resolved absolute path.
    const openPath = vi.spyOn(scaffold.ctx.apiProxy.host, 'openPath')
      .mockImplementation(async (request, _signal) => ({
        rpcId: request.rpcId,
        result: { ok: true, value: { opened: true as const } },
      }))
    try {
      await page.mouse.click(linkRect.x + linkRect.width / 2, linkRect.y + linkRect.height / 2)
      // Restore only after the call lands: an unreceived click would otherwise
      // reach the real opener (a platform binary may be missing or visible).
      await expect.poll(() => openPath.mock.calls.length, { timeout: 10_000 }).toBe(1)
      const openedPath = openPath.mock.calls[0]?.[0].payload.path
      expect(typeof openedPath === 'string' ? resolve(openedPath) : openedPath)
        .toBe(join(scaffold.workspaceCwd, 'valid.png'))
    } finally {
      openPath.mockRestore()
    }
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('shares durable image URLs between Chat and Trajectory records', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-trajectory-images'))
    const group = page.locator('[role="treeitem"]').first()
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') === 'false') await group.click()
    await page.locator(`[data-row-key^="session:"][data-row-key*="${IMAGE_SEED_ID}"]`).click()
    const chatImage = page.locator('[data-align="end"]').getByRole('img', { name: IMAGE_NAME, exact: true })
    await expect.poll(() => chatImage.evaluate(element => (element as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBe(1)
    const chatSrc = await chatImage.getAttribute('src')
    expect(chatSrc).toMatch(/^blob:/)
    await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
    const search = page.getByRole('searchbox', { name: 'Search trajectory' })
    const snapshots: string[] = []
    for (const text of ['Durable user image', 'Durable assistant image']) {
      await search.fill(text)
      await page.locator('tr[data-trajectory-row-key]').filter({ hasText: text }).click()
      const panel = page.getByRole('tabpanel')
      const image = panel.getByRole('img', { name: IMAGE_NAME, exact: true })
      await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBe(1)
      expect(await image.getAttribute('src')).toBe(chatSrc)
      const imageAria = await captureStableAria(page,
        `#trajectory-detail-panel button:has(img[alt="${IMAGE_NAME}"])`, scaffold.workspaceCwd)
      snapshots.push(`## ${text}\n\n${imageAria}`)
    }
    await compareOrRefreshGolden(ATTACHMENTS_EXPECTED, snapshots.join('\n\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record' || !workflowMatrixEnabled)('inspects each image source, failure and lightbox at every touch viewport', async () => {
    const touchPage = await newWorkflowPage(browser)
    const touchTripwire = watchConsole(touchPage)
    try {
      await touchPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await touchPage.locator('[role="treeitem"]').first().click()
      await touchPage.locator(`[data-row-key^="session:"][data-row-key*="${SEED_ID}"]`).click()
      await touchPage.getByText('REMOTE_IMAGE_DONE', { exact: true }).waitFor()
      for (const [index, alt] of [REMOTE_ALT, LOCAL_ALT, WORKSPACE_ALT, 'Space path', 'Encoded path',
        'Encoded filename', 'Outside workspace image'].entries()) {
        const open = touchPage.getByRole('button', { name: `View full image: ${alt}`, exact: true })
        const image = open.getByRole('img', { name: alt, exact: true })
        await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0)
        await auditWorkflowState(touchPage, 'markdown', `image-source-${index}`, open, [open], undefined, async () => {
          const target = await open.boundingBox()
          expect(target?.width, `${alt}: touch preview width`).toBeGreaterThanOrEqual(44)
          expect(target?.height, `${alt}: touch preview height`).toBeGreaterThanOrEqual(44)
        })
        await open.tap()
        const lightbox = touchPage.getByRole('dialog', { name: 'Image preview', exact: true })
        await lightbox.waitFor({ state: 'visible', timeout: 5_000 })
        const opened = await lightbox.elementHandle()
        if (opened === null) throw new Error('Image preview did not mount after tapping its thumbnail')
        const close = lightbox.getByRole('button', { name: 'Close image preview', exact: true })
        await auditWorkflowState(touchPage, 'markdown', `image-lightbox-${index}`, lightbox, [close], undefined, async () => {
          expect(await opened.evaluate(element => element.isConnected), 'The same preview survives viewport changes').toBe(true)
          const target = await close.boundingBox()
          expect(target?.width, 'Touch preview close width').toBeGreaterThanOrEqual(44)
          expect(target?.height, 'Touch preview close height').toBeGreaterThanOrEqual(44)
        })
        await close.tap()
        await lightbox.waitFor({ state: 'hidden' })
        await expect.poll(() => open.evaluate(element => document.activeElement === element)).toBe(true)
      }
      for (const [state, text] of [['oversized', 'Oversized image'], ['missing', 'Missing image'],
        ['corrupt', join(scaffold.workspaceCwd, 'corrupt.png')]] as const) {
        const fallback = touchPage.getByText(`Image preview unavailable · ${text}`, { exact: true })
        await auditWorkflowState(touchPage, 'markdown', `image-${state}`, fallback, [], () => fallback.scrollIntoViewIfNeeded())
      }
      expect(touchTripwire.pageErrors).toEqual([])
    } catch (error) { await saveFailureShot(touchPage, 'markdown-images-responsive'); throw error }
    finally { await touchPage.close() }
  }, 240_000)

  it('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['ui.expected.md', 'attachments.expected.md'])
  })
})
