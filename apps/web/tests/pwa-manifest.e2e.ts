import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { z } from 'zod'

const DIST_ROOT = fileURLToPath(new URL('../dist', import.meta.url))

it('ships install metadata with the built web application', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />')

  const manifest: unknown = JSON.parse(await readFile(join(DIST_ROOT, 'manifest.webmanifest'), 'utf8'))
  const { icons } = z.object({ icons: z.array(z.object({ src: z.string() })) }).parse(manifest)
  const official = index.includes('<title>DeepSeek Harness</title>')
  const expectedName = official ? 'DeepSeek Harness' : 'COHARNESS'
  const expectedShortName = official ? 'DSH' : 'COHARNESS'
  expect(manifest).toEqual({
    id: '/',
    name: expectedName,
    short_name: expectedShortName,
    start_url: '/',
    scope: '/',
    display: 'fullscreen',
    icons: [
      { src: icons[0]!.src, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: icons[1]!.src, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: icons[2]!.src, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
  })
  const apple = /rel="apple-touch-icon" href="(\/assets\/app-180-[a-f0-9]{16}\.png)"/u.exec(index)?.[1]
  expect(apple).toBeDefined()
  const paths = [apple!, ...icons.slice(0, 3).map(icon => icon.src)]
  expect(new Set(paths).size).toBe(4)
  for (const [i, path] of paths.entries()) {
    const size = [180, 192, 512, 512][i]!
    expect(path).toMatch(/^\/assets\/app-\d+-[a-f0-9]{16}\.png$/u)
    const bytes = await readFile(join(DIST_ROOT, path))
    const revision = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    expect(path).toBe(`/assets/app-${size}-${revision}.png`)
    const tile = sharp(bytes)
    expect(await tile.metadata()).toMatchObject({ format: 'png', width: size, height: size, hasAlpha: false })
    const pixels = await tile.raw().toBuffer()
    let colored = false
    let hasMark = false
    let furthest = 0
    for (let n = 0; n < pixels.length; n += 3) {
      const r = pixels[n]!, g = pixels[n + 1]!, b = pixels[n + 2]!
      if (r > 250 && g > 250 && b > 250) continue
      hasMark = true
      if (b - r > 100) colored = true
      const x = n / 3 % size + 0.5, y = Math.floor(n / 3 / size) + 0.5
      furthest = Math.max(furthest, Math.hypot(x - size / 2, y - size / 2))
    }
    expect(hasMark).toBe(true)
    expect(colored).toBe(!official)
    if (i === 3) expect(furthest).toBeLessThan(size * 0.4)
  }
})

it('ships a favicon that switches to a light mark under dark color scheme', async () => {
  const favicon = await readFile(join(DIST_ROOT, 'favicon.svg'), 'utf8')
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  if (!index.includes('<title>DeepSeek Harness</title>')) {
    expect(favicon).toContain('class="arc"')
    expect(favicon).toContain('#2563eb')
    expect(favicon).toContain('#6b93ff')
    expect(favicon).toMatch(/@media \(prefers-color-scheme: dark\)/)
    return
  }
  expect(favicon).not.toContain('class="arc"')
  expect(favicon).toContain('viewBox="0 0 23.16 17.04"')
  // The official mark's light fill must live inside the dark-scheme media
  // query, so it stays black in light mode and turns white only in dark mode.
  expect(favicon).toMatch(/@media \(prefers-color-scheme: dark\)\s*{\s*path\s*{[^}]*fill:\s*#fff/i)
  expect(favicon).toContain('fill="#000"')
})
