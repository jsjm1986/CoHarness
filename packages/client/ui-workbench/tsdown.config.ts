import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Rolldown, type UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'

const bundle = clientBundle('@deepseek-ai/dsh-client-ui-workbench', ['lib/types/index.js'], {
  clientBanner: fileName => fileName.endsWith('client.pdf.js') ? pdfLicenseBanner()
    : fileName.endsWith('client.excel.js') ? excelLicenseBanner() : undefined,
})
const require = createRequire(import.meta.url)
const workerSpecifier = 'pdfjs-dist/build/pdf.worker.mjs?raw'
const workerModule = '\0dsh-pdf-worker.mjs'

/** License files bundled with the lazy spreadsheet chunk: FortuneSheet omits its repository license from the npm payload. */
function excelLicenseBanner(): string {
  const fortune = readFileSync(join(import.meta.dirname, 'licenses/FortuneSheet.txt'), 'utf8')
  const excel = readFileSync(join(dirname(require.resolve('exceljs/package.json')), 'LICENSE'), 'utf8')
  const xml = readFileSync(join(dirname(dirname(require.resolve('fast-xml-parser'))), 'LICENSE'), 'utf8')
  const csv = readFileSync(join(dirname(require.resolve('papaparse/package.json')), 'LICENSE'), 'utf8')
  const zip = readFileSync(join(dirname(require.resolve('fflate/package.json')), 'LICENSE'), 'utf8')
  const xlsRoot = dirname(require.resolve('xlsx'))
  const xls = readdirSync(xlsRoot).filter(name => /^(LICENSE|NOTICE)(\.|$)/u.test(name)).sort()
    .map(name => readFileSync(join(xlsRoot, name), 'utf8')).join('\n')
  return ['//! Bundled spreadsheet license notices', ...`${fortune}\n${excel}\n${xml}\n${csv}\n${zip}\n${xls}`.trimEnd().split('\n').map(line => `//! ${line}`)].join('\n')
}

/** License files for PDF.js and the data embedded beside its runtime. */
function pdfLicenseFiles(root: string): string[] {
  return ['LICENSE', ...['cmaps', 'standard_fonts', 'wasm'].flatMap(directory =>
    readdirSync(join(root, directory)).filter(name => name.startsWith('LICENSE')).sort()
      .map(name => `${directory}/${name}`),
  )]
}

/** Keep every bundled PDF.js license visible in the published client artifact. */
function pdfLicenseBanner(): string {
  const root = dirname(require.resolve('pdfjs-dist/package.json'))
  const notice = pdfLicenseFiles(root).map(name =>
    `${name}\n\n${readFileSync(join(root, name), 'utf8').trimEnd()}`,
  ).join('\n\n')
  return ['//! Bundled PDF.js license notices', ...notice.split('\n').map(line => `//! ${line}`)].join('\n')
}

/** Preserve every same-version resource in its data-only lazy group. */
function pdfAssets(directory: 'cmaps' | 'standard_fonts' | 'wasm'): string {
  const root = dirname(require.resolve('pdfjs-dist/package.json'))
  return JSON.stringify(Object.fromEntries(
    readdirSync(join(root, directory)).filter(name => !name.startsWith('LICENSE')).sort()
      .map(name => [name, readFileSync(join(root, directory, name)).toString('base64')]),
  ))
}

/** Embed a Worker whose image decoders use the packaged binary resource loader. */
const pdfWorker: NonNullable<UserConfig['plugins']> = [{
  name: 'dsh-pdf-worker-source',
  resolveId(source) {
    return source === workerSpecifier ? workerModule : null
  },
  async load(id) {
    if (id !== workerModule) return null
    const path = require.resolve('pdfjs-dist/build/pdf.worker.mjs')
    this.addWatchFile(path)
    const worker = await Rolldown.rolldown({
      input: path, platform: 'neutral',
      plugins: [{
        name: 'dsh-pdf-decoder-fallback',
        transform(source, file) {
          if (file !== path) return null
          const nativeFallback = /const mod = await import\(\s*\/\*webpackIgnore: true\*\/\s*\/\*@vite-ignore\*\/\s*`\$\{WasmImage\.#wasmUrl\}\$\{this\._noWasmFilename\}`\);\s*instance = mod\.default\(\);/gu
          if ([...source.matchAll(nativeFallback)].length !== 1) {
            throw new Error('PDF.js worker decoder fallback changed; check the local resource adapter')
          }
          return source.replace(nativeFallback, `
            const bytes = await WasmImage.#handler.sendWithPromise("FetchBinaryData", {
              kind: "wasmUrl", filename: this._noWasmFilename,
            });
            const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
            try {
              const mod = await import(url);
              instance = mod.default();
            } finally {
              URL.revokeObjectURL(url);
            }
          `)
        },
      }],
    })
    try {
      const result = await worker.generate({ format: 'es', minify: true })
      const [chunk] = result.output
      if (result.output.length !== 1 || chunk?.type !== 'chunk') throw new Error('PDF worker must emit one JavaScript chunk')
      return `export default ${JSON.stringify(chunk.code)};`
    } finally { await worker.close() }
  },
}]

/** Embed a self-contained browser parser without giving it a loader-module dependency. */
const excelWorker: NonNullable<UserConfig['plugins']> = [{
  name: 'dsh-excel-worker-source',
  resolveId(source) { return source === './worker.ts?raw' ? '\0dsh-excel-worker-source' : null },
  async load(id) {
    if (id !== '\0dsh-excel-worker-source') return null
    const parent = this
    const worker = await Rolldown.rolldown({
      input: join(import.meta.dirname, 'src/client/components/excel/worker.ts'), platform: 'browser',
      resolve: { mainFields: ['browser', 'module', 'main'], aliasFields: [['browser']] },
      transform: { define: { 'process.env.NODE_ENV': JSON.stringify('production') } },
      plugins: [{
        name: 'dsh-excel-worker-dependencies',
        async resolveId(source, importer) {
          // The outer build's license analysis must also see imports embedded in Worker text.
          if (importer?.startsWith(join(import.meta.dirname, 'src')) && !source.startsWith('.')) await parent.resolve(source, importer)
          return null
        },
      }],
    })
    try {
      const result = await worker.generate({ format: 'iife', minify: true })
      const chunk = result.output[0]
      if (chunk?.type !== 'chunk') throw new Error('Excel parser did not emit a JavaScript chunk')
      for (const path of Object.keys(chunk.modules)) this.addWatchFile(path)
      return `export default ${JSON.stringify(chunk.code)};`
    } finally { await worker.close() }
  },
}]

export default (options: Parameters<typeof bundle>[0]): UserConfig[] => bundle(options).map(config =>
  config.name?.endsWith('/client') === true ? {
    ...config,
    inputOptions: {
      ...config.inputOptions,
      resolve: { ...config.inputOptions?.resolve, mainFields: ['browser', 'module', 'main'], aliasFields: [['browser']] },
    },
    plugins: [config.plugins, pdfWorker, excelWorker],
    define: {
      ...config.define,
      __DSH_PDFJS_CMAPS__: pdfAssets('cmaps'),
      __DSH_PDFJS_FONTS__: pdfAssets('standard_fonts'),
      __DSH_PDFJS_WASM__: pdfAssets('wasm'),
    },
  } : config,
)
