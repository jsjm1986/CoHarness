import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { micromark } from 'micromark'
import sharp from 'sharp'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { clientBuildEnvironmentDefines } from '../../scripts/client-build-environment.ts'
import { withClientTitle } from './src/client-document-title.ts'
import { productWebBundleIsolation } from './product-isolation.ts'

const src = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url))
const STANDALONE_ERROR = 'apps/web is not a standalone application: bare Vite cannot inject window.__DSH_BOOT__. '
  + 'From a repository checkout, run `pnpm dsh web`; an installed package uses `dsh web`. '
  + 'For client-plugin HMR, run `DSH_CLIENT_HMR=1 pnpm dsh web` together with `pnpm run dev:web`.'
const DEFAULT_CLIENT_TITLE = 'COHARNESS'
const LOCAL_FAVICON_ASSET = 'favicon-coharness.svg'

/** Install tiles are opaque. The maskable mark fits inside the central safe circle. */
async function installTile(source: Buffer, size: number, maskable: boolean): Promise<Buffer> {
  const edge = Math.floor(size * (maskable ? 0.56 : 0.82))
  const mark = await sharp(source, { density: 2048 }).resize(edge, edge, { fit: 'inside' }).png().toBuffer()
  return await sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
    .composite([{ input: mark, gravity: 'centre' }]).removeAlpha().png().toBuffer()
}

/**
 * Project the public build title and profile-specific install assets into the
 * browser bundle. Local builds use CoHarness assets; the official profile
 * retains its explicitly selected DeepSeek Harness title and mark.
 */
function clientDocumentTitle(): Plugin {
  const title = process.env.DSH_CLIENT_TITLE ?? DEFAULT_CLIENT_TITLE
  const official = process.env.DSH_CLIENT_BUILD_PROFILE === 'official'
  const mark = src(official ? './public/favicon.svg' : './public/favicon-coharness.svg')
  let appleIcon: string
  let icons: { src: string; sizes: string; type: string; purpose: string }[]
  return {
    name: 'dsh-client-document-title',
    async buildStart() {
      this.addWatchFile(mark)
      const source = readFileSync(mark)
      const emit = async (size: number, maskable = false): Promise<string> => {
        const png = await installTile(source, size, maskable)
        const revision = createHash('sha256').update(png).digest('hex').slice(0, 16)
        const fileName = `assets/app-${size}-${revision}.png`
        this.emitFile({ type: 'asset', fileName, source: png })
        return '/' + fileName
      }
      appleIcon = await emit(180)
      icons = [
        { src: await emit(192), sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: await emit(512), sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: await emit(512, true), sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      ]
    },
    transformIndexHtml(html) {
      return {
        html: withClientTitle(html, title),
        tags: [{ tag: 'link', attrs: { rel: 'apple-touch-icon', href: appleIcon }, injectTo: 'head' }],
      }
    },
    writeBundle(options) {
      // Vite copies public files after the Rollup asset hook. Select the
      // profile-specific install assets after those files have reached disk,
      // then remove the source-only favicon companion from the published
      // directory.
      const outputDirectory = resolvePath(options.dir ?? src('./dist'))
      const manifestPath = join(outputDirectory, 'manifest.webmanifest')
      if (existsSync(manifestPath)) {
        const value = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          name?: string
          short_name?: string
          icons: typeof icons
        }
        value.name = title
        value.icons = icons
        value.short_name = official ? 'DSH' : 'COHARNESS'
        writeFileSync(manifestPath, `${JSON.stringify(value, null, 2)}\n`)
      }
      const localPath = join(outputDirectory, LOCAL_FAVICON_ASSET)
      if (!existsSync(localPath)) return
      if (!official) writeFileSync(join(outputDirectory, 'favicon.svg'), readFileSync(localPath))
      unlinkSync(localPath)
    },
  }
}

/** Fail before a Vite dev or preview server can expose the boot-manifest-free shell. */
function rejectStandaloneServe(): Plugin {
  return {
    name: 'dsh-reject-standalone-web-serve',
    config(_config, env) {
      if (env.command === 'serve') throw new Error(STANDALONE_ERROR)
    },
  }
}

/**
 * Vendor-chunk membership, by exact npm package name — the heavy render
 * families (math, highlight, markdown) that change only on dependency bumps.
 * Only packages workspace code imports DIRECTLY need listing: their private
 * transitive dependencies (oniguruma machinery, character tables, …) are
 * imported solely by these and rollup's chunk coloring pulls them into
 * vendor automatically. A dependency shared with index-side code falls back
 * to index — a few kB of dilution, never a correctness problem. Anything not
 * listed (react family, the vendored cordis workspace, tiny helpers like
 * anser/clsx, all workspace code) stays in the default `index` chunk, so
 * editing shell code re-hashes only index and returning clients keep the
 * cached vendor chunk.
 *
 * Every member must be React-free. A package that
 * imports react/jsx-runtime must never be listed — rollup folds a module
 * shared between the entry and a manual chunk into the manual chunk, so one
 * react-importing member would drag the single shared react copy into
 * vendor. The React side of markdown/math rendering is workspace code and
 * rides index.
 */
const VENDOR_PACKAGES: ReadonlySet<string> = new Set([
  // validation (shared into PLATFORM_MODULES via seed.ts)
  'zod',
  // syntax highlight (@shikijs/langs is handled separately below —
  // lazy grammars must not land here); katex loads on demand when math renders
  'shiki',
  // markdown parse pipeline (micromark/mdast; the incremental React renderer
  // over it is workspace code)
  'mdast-util-from-markdown',
  'mdast-util-gfm',
  'mdast-util-math',
  'micromark-core-commonmark',
  'micromark-extension-gfm',
  'micromark-extension-math',
  'micromark-factory-space',
  'micromark-util-character',
  'micromark-util-classify-character',
  'micromark-util-sanitize-uri',
  'micromark-util-symbol',
  'micromark-util-types',
])

/**
 * Boot grammars statically imported by ui-primitives' highlight.ts
 * (`@shikijs/langs/typescript` → `dist/typescript.mjs`, etc.). They live in
 * the same package as the lazy read-card grammars, but unlike those they are
 * part of the initial load and belong in the vendor chunk; the lazy ones must
 * stay unassigned so each keeps its own on-demand chunk.
 */
const BOOT_GRAMMAR_FILES: readonly string[] = [
  'dist/typescript.mjs',
  'dist/shellscript.mjs',
  'dist/json.mjs',
]

/** Font asset extensions routed to assets/fonts/ (KaTeX's woff2/woff/ttf faces). */
const FONT_EXTENSIONS: readonly string[] = ['.woff2', '.woff', '.ttf']

/**
 * npm package name of a resolved module id: the segment after the last
 * `node_modules/`. pnpm nests the real package under an inner node_modules.
 */
function npmPackageOf(id: string): string | undefined {
  const parts = id.split('/node_modules/')
  if (parts.length === 1) return undefined
  const [first, second] = parts.at(-1)?.split('/') ?? []
  if (first === undefined || first.startsWith('.')) return undefined // .pnpm store segment, not a package
  if (first.startsWith('@')) return second === undefined ? undefined : `${first}/${second}`
  return first
}

/** Emit modulepreload/style preload hints for critical dynamically-imported boot chunks to collapse the 3-hop waterfall. */
function preloadCriticalBootChunks(): Plugin {
  return {
    name: 'dsh-preload-critical-boot-chunks',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (ctx.bundle === undefined) return html
        const tags: { tag: string; attrs: Record<string, string | boolean>; injectTo: 'head' }[] = []
        for (const output of Object.values(ctx.bundle)) {
          const href = `/${output.fileName}`
          if (html.includes(href)) continue
          if (output.type === 'chunk' && (output.name === 'app' || output.name === 'seed' || output.name === 'vendor')) {
            tags.push({ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href }, injectTo: 'head' })
          } else if (output.type === 'asset' && /^assets\/(?:app|seed)-[^/]+\.css$/u.test(output.fileName)) {
            tags.push({ tag: 'link', attrs: { rel: 'preload', as: 'style', crossorigin: true, href }, injectTo: 'head' })
          }
        }
        return tags.length === 0 ? html : { html, tags }
      },
    },
  }
}

/** Ship the same illustrated guide as the docs site, without a runtime or a separate site deployment. */
function crossChatGuide(): Plugin {
  const guide = src('../../docs/user/guide/')
  return {
    name: 'dsh-cross-chat-guide',
    apply: 'build',
    async generateBundle() {
      const screenshot = async (name: string) => {
        const path = join(guide, name)
        this.addWatchFile(path)
        const source = readFileSync(path)
        const { width, height } = await sharp(source).metadata()
        this.emitFile({ type: 'asset', fileName: 'assets/help/' + name, source })
        return `width="${width}" height="${height}"`
      }
      for (const [lang, stem] of [['zh-CN', 'cross-chat.zh'], ['en', 'cross-chat']] as const) {
        const markdown = join(guide, stem + '.md')
        this.addWatchFile(markdown)
        const contents: string[] = []
        let body = micromark(readFileSync(markdown, 'utf8'))
          .replace(/href="(cross-chat(?:\.zh)?)\.md"/gu, 'href="$1.html"')
          .replace(/<h2>([^<]+)<\/h2>/gu, (_, heading: string) => {
            const id = 'section-' + (contents.length + 1)
            contents.push(`<a href="#${id}">${heading}</a>`)
            return `<h2 id="${id}">${heading}</h2>`
          })
        const title = /<h1>([^<]+)<\/h1>/u.exec(body)?.[1]
        if (!title) throw new Error('Missing guide title in ' + markdown)
        for (const match of body.matchAll(/<img src="(cross-chat-[\w-]+(?:\.zh)?\.png)"[^>]*>/gu)) {
          const name = match[1]!
          const mobile = name.replace('.', '-mobile.')
          const narrow = existsSync(join(guide, mobile))
            ? `<source media="(max-width: 600px)" srcset="${mobile}" ${await screenshot(mobile)}>` : ''
          const image = match[0].replace('<img ', `<img ${await screenshot(name)} `)
          body = body.replace(match[0], () => `<a href="${name}"><picture>${narrow}${image}</picture></a>`)
        }
        const label = lang === 'en' ? 'User guide' : '使用说明'
        const links = contents.join('')
        const source = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${label}</title>
<link rel="stylesheet" href="guide.css">
</head>
<body>
<nav aria-label="${label}"><strong>${label}</strong>${links}</nav>
<details><summary>${lang === 'en' ? 'On this page' : '本页目录'}</summary><nav aria-label="${label}">${links}</nav></details>
<main>${body}</main>
</body>
</html>\n`
        this.emitFile({ type: 'asset', fileName: `assets/help/${stem}.html`, source })
      }
    },
  }
}

export default defineConfig({
  plugins: [
    rejectStandaloneServe(),
    clientDocumentTitle(),
    crossChatGuide(),
    preloadCriticalBootChunks(),
    react(),
    productWebBundleIsolation(src('../..'), src('.')),
  ],
  build: {
    sourcemap: true,
    rollupOptions: {
      // Explicit HTML entry: scripts/browser-bundled-externals discovers the
      // published page set through rollupOptions.input, and notices fail when
      // a public browser app leaves it implicit.
      input: { index: src('./index.html') },
      output: {
        // Output layout: the two main chunks stay at assets/ root; lazy
        // @shikijs/langs grammar chunks group under assets/langs/; fonts
        // (all KaTeX faces referenced by vendor.css) group under
        // assets/fonts/. Sourcemaps need no arrangement: rollup writes each
        // .map next to its js and references it by bare relative filename.
        chunkFileNames(chunk): string {
          // Grammar chunks are recognized by their member modules, not the
          // facade: shared embedded-grammar chunks (e.g. html+javascript,
          // split out because php/ruby/mdx embed them) have no facade at all.
          // index and vendor are excluded by name — vendor legitimately
          // carries the three boot grammars.
          if (chunk.name === 'index' || chunk.name === 'vendor') return 'assets/[name]-[hash].js'
          const isLangChunk = chunk.moduleIds.some(id => id.includes('/node_modules/@shikijs/langs/'))
          return isLangChunk ? 'assets/langs/[name]-[hash].js' : 'assets/[name]-[hash].js'
        },
        assetFileNames(asset): string {
          const fileName = asset.names[0] ?? ''
          const isFont = FONT_EXTENSIONS.some(ext => fileName.endsWith(ext))
          return isFont ? 'assets/fonts/[name]-[hash][extname]' : 'assets/[name]-[hash][extname]'
        },
        manualChunks(id: string): string | undefined {
          const pkg = npmPackageOf(id)
          if (pkg === undefined) return undefined // workspace + vendored cordis: index
          if (pkg === 'katex') return 'katex'
          if (pkg === '@shikijs/langs') {
            return BOOT_GRAMMAR_FILES.some(file => id.endsWith(`/${file}`)) ? 'vendor' : undefined
          }
          return VENDOR_PACKAGES.has(pkg) ? 'vendor' : undefined
        },
      },
    },
  },
  resolve: {
    // One instance per shared npm identity: a bare specifier otherwise resolves
    // from the importer's directory, so a diverging range ships a second React
    // and splits hook and element identity. Entries are package ids — they cover
    // react/jsx-runtime and react-dom/client — and resolve from this package's
    // node_modules, so react must stay a devDependency here and any watcher must
    // run vite from this directory (scripts/dev-web.ts). Workspace packages need
    // no entry: pnpm links each of them to a single directory.
    dedupe: ['react', 'react-dom', 'zod'],
    // Workspace packages are consumed as built lib products: each resolves
    // through its own package.json exports from the importer's directory, and
    // CSS still rides Vite's pipeline because the client build preset emits it
    // beside the bundle. Plugin packages never enter this graph; they arrive as
    // runtime bundles through the client module system. The remaining alias
    // browserizes the vendored Cordis Loader's only Node import.
    alias: [
      { find: /^node:module$/, replacement: src('./src/node-module-stub.ts') },
    ],
  },
  define: {
    ...clientBuildEnvironmentDefines(process.env),
    // vendored loader internal.ts: fromInternal() probes the Node major —
    // "0.0.0" takes neither branch, returning undefined (exactly the empty
    // internal slot the shell boot fills with the client module loader).
    'process.versions.node': '"0.0.0"',
    'process.execArgv': '[]',
    // vendored loader tree.ts: import() converts drive-letter names only on win32.
    'process.platform': '"browser"',
    // vendored loader index.ts: envData falls to its default branch.
    'process.env.CORDIS_SHARED': 'undefined',
  },
})
