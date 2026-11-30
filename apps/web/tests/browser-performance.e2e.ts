/** Sample a real managed Web document without retaining identity or request data. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { expect, it } from 'vitest'
import { computerBrowser } from './computer-browser.ts'
import { launchPersonalComputersFixture, personalTargets } from './personal-computers-fixture.ts'

it('queues a bounded anonymous request from a sampled managed browser document', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-browser-performance-'))
  let fixture: Awaited<ReturnType<typeof launchPersonalComputersFixture>> | undefined
  let page: Page | undefined
  try {
    const overlay = join(root, 'browser-sampling.yml')
    await writeFile(overlay, '- id: connection\n  config:\n    browserPerformanceSamplePercent: 100\n')
    fixture = await launchPersonalComputersFixture({ extraOverlayPath: overlay })
    const browser = await computerBrowser()
    page = await browser.newPage({ locale: 'en-US' })
    await page.addInitScript(() => { Reflect.defineProperty(globalThis, 'fetchLater', { value: undefined }) })
    const url = '**/account/api/performance/browser'
    await page.route(url, route => route.fulfill({ status: 204 }))
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    await page.waitForFunction(() => performance.getEntriesByName('dsh:boot:mounted').length === 1)
    const reported = page.waitForRequest(url)
    await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')) })
    const request = await reported
    expect(request.method()).toBe('POST')
    const payload = request.postDataJSON() as { samples: [string, number][] }
    expect(Object.keys(payload)).toEqual(['samples'])
    expect(payload.samples).toContainEqual(['pageMount', expect.any(Number)])
    expect(payload.samples.length).toBeLessThanOrEqual(64)
    expect(payload.samples.every(sample => sample.length === 2 && Number.isSafeInteger(sample[1]))).toBe(true)
    expect(JSON.stringify(payload)).not.toContain(personalTargets[0]!.runtimeId)
  } finally {
    await page?.close()
    await fixture?.close()
    await rm(root, { recursive: true, force: true })
  }
})
