/**
 * Shipped creator skills: every rendered skill stays below the pruner threshold, referenced
 * files exist, templates parse, and no skill bans reading DSH sources.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, matchesGlob } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as yaml from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { readPluginMeta } from '@deepseek-ai/dsh-app-boot'
import { codePointLength } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { renderSkillContent } from '@deepseek-ai/dsh-skill'
import { describe, expect, it } from 'vitest'

const skills = fileURLToPath(new URL('../config/agent-presets/cordis/skills/', import.meta.url))
const names = readdirSync(skills)
  .filter(entry => statSync(join(skills, entry)).isDirectory())
  .filter(entry => statSync(join(skills, entry, 'SKILL.md')).isFile())

const externalSkills = fileURLToPath(new URL('../config/agent-presets/external-plugin/skills/', import.meta.url))
const externalNames = readdirSync(externalSkills)
  .filter(entry => statSync(join(externalSkills, entry)).isDirectory())
  .filter(entry => statSync(join(externalSkills, entry, 'SKILL.md')).isFile())

/**
 * `compaction-tool-result-pruner` prunes a tool result only above `thresholdChars: 8192`
 * code points; a skill result below it reaches the model intact.
 */
const PRUNER_THRESHOLD_CHARS = 8192

/** The body the `skill` tool returns: the file without its YAML frontmatter. */
function body(name: string): string {
  const text = readFileSync(join(skills, name, 'SKILL.md'), 'utf8')
  const end = text.indexOf('\n---\n', 4)
  return text.slice(end + '\n---\n'.length)
}

function externalBody(name: string): string {
  const text = readFileSync(join(externalSkills, name, 'SKILL.md'), 'utf8')
  const end = text.indexOf('\n---\n', 4)
  return text.slice(end + '\n---\n'.length)
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.md'))
    .map(file => join(dir, file))
}

describe('the shipped creator skills', () => {
  it('keeps instructions below the pruner threshold in local and deep installations', () => {
    for (const name of names) {
      for (const root of [skills, join('/opt', 'components/'.repeat(90))]) {
        const rendered = renderSkillContent({
          name, provider: 'filesystem', resourceBase: { kind: 'directory', path: join(root, name) }, content: body(name),
        })
        expect(codePointLength(rendered), name).toBeLessThan(PRUNER_THRESHOLD_CHARS)
      }
    }
  })

  it('names only files that exist', () => {
    for (const name of names) {
      const referenced = [...body(name).matchAll(/`((?:references|templates)\/[^`]+)`/g)].map(match => match[1] ?? match[0])
      for (const path of referenced) expect(() => statSync(join(skills, name, path)), `${name}: ${path}`).not.toThrow()
    }
  })

  it('ship templates whose manifest, patch, and JavaScript parse', () => {
    const templates = join(skills, 'cordis-plugin-development', 'templates')
    for (const name of readdirSync(templates)) {
      const dir = join(templates, name)
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dsh: { bundle: { patch: string } } }
      const patch = yaml.load(readFileSync(join(dir, manifest.dsh.bundle.patch), 'utf8'), { schema: entryListSchema })
      expect(Array.isArray(patch)).toBe(true)
      for (const file of readdirSync(dir).filter(entry => entry.endsWith('.js'))) {
        execFileSync(process.execPath, ['--check', join(dir, file)])
      }
    }
  })

  it('ships discoverable, exported, packaged display resources with every plugin template', () => {
    const templates = join(skills, 'cordis-plugin-development', 'templates')
    for (const name of readdirSync(templates)) {
      const dir = join(templates, name)
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        exports: Record<string, string> & { './icon': string }
        files: string[]
        dsh: { bundle: { patch: string } }
      }
      expect(manifest).not.toHaveProperty('icon')
      expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
      // The package-meta gate validates these resources through the real metadata reader.
      expect(manifest.exports['./icon']).toBe('./icon.svg')
      const locales = readdirSync(join(dir, 'locale')).map(file => `locale/${file}`)
      expect(locales).toContain('locale/en.json')
      for (const file of locales) {
        const locale = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { meta: { title: string; description: string } }
        expect(locale.meta.title).toMatch(/\S/u)
        expect(locale.meta.description).toMatch(/\S/u)
      }
      const resources = new Set([...Object.values(manifest.exports).filter(file => !file.includes('*')),
        ...locales, manifest.dsh.bundle.patch])
      for (const resource of resources) {
        const file = resource.replace(/^\.\//u, '')
        expect(body('cordis-plugin-development'), file).toContain(`\`templates/${name}/${file}\``)
        expect(statSync(join(dir, file)).isFile(), file).toBe(true)
        if (file !== 'package.json') expect(manifest.files.some(pattern => matchesGlob(file, pattern)), file).toBe(true)
      }
    }
  })

  it('never forbid reading DSH package sources and never route skill files through the shell', () => {
    for (const name of names) {
      for (const file of markdownFiles(join(skills, name))) {
        const text = readFileSync(file, 'utf8')
        expect(text, file).not.toMatch(/do not read (DSH |package |DSH package )?sources/i)
        // Desktop ships the skill directory inside app.asar, which only the Host process can open.
        expect(text, file).not.toMatch(/`(cat|cp|ls) /)
      }
    }
  })
})

describe('the shipped external-plugin skills', () => {
  it('keeps instructions below the pruner threshold in local and deep installations', () => {
    expect(externalNames).toHaveLength(5)
    for (const name of externalNames) {
      for (const root of [externalSkills, join('/opt', 'components/'.repeat(90))]) {
        const rendered = renderSkillContent({
          name, provider: 'filesystem', resourceBase: { kind: 'directory', path: join(root, name) }, content: externalBody(name),
        })
        expect(codePointLength(rendered), name).toBeLessThan(PRUNER_THRESHOLD_CHARS)
      }
    }
  })

  it('names only files that exist', () => {
    for (const name of externalNames) {
      const referenced = [...externalBody(name).matchAll(/`((?:references|templates)\/[^`]+)`/g)].map(match => match[1] ?? match[0])
      for (const path of referenced) expect(() => statSync(join(externalSkills, name, path)), `${name}: ${path}`).not.toThrow()
    }
  })

  it('ships an external template whose manifest, patch, JavaScript, locales, icon, and README validate', () => {
    const dir = join(externalSkills, 'external-plugin-dev', 'templates', 'external-plugin')
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      description: string
      exports: Record<string, string> & { './icon': string }
      files: string[]
      dsh: { bundle: { patch: string } }
    }
    expect(manifest.description).toMatch(/\S/u)
    expect(manifest).not.toHaveProperty('icon')
    expect(manifest.exports['.']).toBe('./index.js')
    expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.exports['./icon']).toBe('./icon.svg')
    expect(manifest.files).toEqual(['index.js', 'cordis.patch.yml', 'README.md', 'locale/*.json', 'icon.svg'])
    const patch = yaml.load(readFileSync(join(dir, manifest.dsh.bundle.patch), 'utf8'), { schema: entryListSchema })
    expect(Array.isArray(patch)).toBe(true)
    for (const file of readdirSync(dir).filter(entry => entry.endsWith('.js'))) {
      execFileSync(process.execPath, ['--check', join(dir, file)])
    }
    for (const file of ['locale/en.json', 'locale/zh.json']) {
      const locale = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { meta: { title: string; description: string } }
      expect(locale.meta.title).toMatch(/\S/u)
      expect(locale.meta.description).toMatch(/\S/u)
    }
    const meta = readPluginMeta('@local/external-plugin-template', pathToFileURL(join(dir, 'package.json')).href)
    expect(meta?.error).toBeUndefined()
    expect(meta?.title).toMatchObject({ en: 'External Plugin Template', zh: '对外服务插件模板' })
    expect(meta?.description).toMatchObject({
      en: expect.stringMatching(/\S/u) as string,
      zh: expect.stringMatching(/\S/u) as string,
    })
    expect(meta?.icon).toMatch(/^data:image\/svg\+xml;base64,/u)
    const readme = readFileSync(join(dir, 'README.md'), 'utf8')
    expect(readme).toContain('临时隧道')
    expect(readme).toContain('命名隧道')
    for (const file of ['index.js', 'cordis.patch.yml', 'README.md', 'locale/en.json', 'locale/zh.json', 'icon.svg']) {
      expect(statSync(join(dir, file)).isFile(), file).toBe(true)
      expect(manifest.files.some(pattern => matchesGlob(file, pattern)), file).toBe(true)
    }
  })

  it('never forbid reading DSH package sources and never route skill files through the shell', () => {
    for (const name of externalNames) {
      for (const file of markdownFiles(join(externalSkills, name))) {
        const text = readFileSync(file, 'utf8')
        expect(text, file).not.toMatch(/do not read (DSH |package |DSH package )?sources/i)
        // Desktop ships the skill directory inside app.asar, which only the Host process can open.
        expect(text, file).not.toMatch(/`(cat|cp|ls) /)
      }
    }
  })
})
