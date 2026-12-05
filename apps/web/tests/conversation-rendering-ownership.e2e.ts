/** Expand a historical Markdown image and inspect a rendered formula in the assembled client. */
import { expect, it } from 'vitest'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import { responsiveBrowser } from './responsive-browser.ts'
import { launchWebScaffold, seedSession } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const SOURCE = 'https://images.example/diagram.svg'
const ALT = 'Build diagram'

function displayFixture(): string {
  const id = SessionId('conversation-display')
  const session = Session.create(id)
  session.append('turn/start', { turn: 1 })
  const step = { turn: 1, step: 1 }
  session.append('step/start', step)
  session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'Show the diagram and its scale.' }],
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    ...step, stream: [], message: createMessage({
      role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [{ type: 'text', text: `![${ALT}](${SOURCE})\n\n$\\rule{21em}{1em}$` }],
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', step)
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({ type: 'session', version: SESSION_FORMAT_VERSION, id: '{{sessionId}}', createdAt: 0,
      cwd: '{{cwd}}', isSeeded: false, delegationDepth: 0 }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

it('shows the historical image at both sizes and limits the displayed formula dimension', async () => {
  const scaffold = await launchWebScaffold({})
  let browser: Awaited<ReturnType<typeof responsiveBrowser.launch>> | undefined
  try {
    await seedSession(scaffold, displayFixture(), 'conversation-display')
    browser = await responsiveBrowser.launch()
    const page = await newEnglishPage(browser)
    const referrers: boolean[] = []
    await page.route(SOURCE, async (route) => {
      referrers.push('referer' in route.request().headers())
      await route.fulfill({
        headers: { 'cache-control': 'no-store' }, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16"><rect width="32" height="16" fill="green"/></svg>',
      })
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    const group = page.getByRole('treeitem').first()
    await group.waitFor()
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    await page.locator('[data-row-key^="session:"][data-row-key*="conversation-display"]').click()
    const button = page.getByRole('button', { name: `View full image: ${ALT}`, exact: true })
    const inline = button.getByRole('img')
    await inline.waitFor()
    const formula = page.locator('.katex mspace')
    await formula.waitFor({ state: 'attached' })
    await button.click()
    const dialog = page.getByRole('dialog', { name: 'Image preview' })
    const expanded = dialog.getByRole('img', { name: ALT })
    await expanded.waitFor()
    await expect.poll(() => expanded.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(32)
    expect(referrers.length).toBeGreaterThan(0)
    expect(referrers).not.toContain(true)
    expect({
      image: await expanded.getAttribute('alt'), inlinePolicy: await inline.getAttribute('referrerpolicy'),
      expandedPolicy: await expanded.getAttribute('referrerpolicy'), formulaWidth: await formula.getAttribute('width'),
    }).toEqual({ image: ALT, inlinePolicy: 'no-referrer', expandedPolicy: 'no-referrer', formulaWidth: '20em' })
    expect(await dialog.ariaSnapshot()).toMatchInlineSnapshot(`
      "- dialog "Image preview":
        - img "Build diagram"
        - button "Close image preview":
          - img"
    `)
    await dialog.getByRole('button', { name: 'Close image preview' }).click()
    await dialog.waitFor({ state: 'detached' })
  } finally {
    try { await browser?.close() } finally { await scaffold.close() }
  }
}, 120_000)
