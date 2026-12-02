import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { bundledStagehandOrigin, unpackedExtensionOrigin } from '../src/extension-origin.ts'

it('resolves the unkeyed runtime shipped by the installed SDK', async () => {
  const manifest = new URL('./extension/manifest.json', import.meta.resolve('@browserbasehq/stagehand'))
  const data: unknown = JSON.parse(await readFile(manifest, 'utf8'))
  expect(data).toMatchObject({ name: 'Stagehand Runtime' })
  expect(data).not.toHaveProperty('key')
  await expect(bundledStagehandOrigin()).resolves.toMatch(/^chrome-extension:\/\/[a-p]{32}$/u)
})

it('matches Chromium directory identities for POSIX, Windows drives and UNC shares', () => {
  expect(unpackedExtensionOrigin('/opt/工具/Stagehand Runtime', 'linux')).toBe('chrome-extension://ollnkhjomkfaldmiiojfimdeeohdjgao')
  for (const letter of ['c', 'C']) {
    expect(unpackedExtensionOrigin(`${letter}:\\工具\\Stagehand Runtime`, 'win32')).toBe('chrome-extension://pmkfkhkfgahflhadoeepbdikdanjiglm')
  }
  expect(unpackedExtensionOrigin('\\\\files\\Apps\\Stagehand Runtime', 'win32')).toBe('chrome-extension://efkenpfbobibjmkchmcbdgfhabfcnckf')
})
