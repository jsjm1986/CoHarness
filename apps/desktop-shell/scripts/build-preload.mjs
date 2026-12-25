/**
 * Compile the launcher preload to a single CJS file. Sandboxed preload scripts
 * must be CommonJS and self-contained; esbuild (a transitive dependency of
 * electron-builder, but pinned here through electron) is not assumed, so this
 * uses the TypeScript compiler output plus a trivial wrapper — the preload has
 * no imports besides `electron`, which the sandbox provides.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = join(root, 'src', 'preload', 'shell.ts')
const outDir = join(root, 'lib', 'preload')
mkdirSync(outDir, { recursive: true })

// Strip types with the TypeScript compiler API (typescript is a devDependency).
const ts = await import(pathToFileURL(join(root, 'node_modules', 'typescript', 'lib', 'typescript.js')).href).then(m => m.default ?? m)
const input = readFileSync(source, 'utf8')
const js = ts.transpileModule(input, {
  compilerOptions: {
    module: ts.ModuleKind.ES2020,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText

// The output is ESM referencing the bare `electron` import; rewrite it into the
// CJS shape the sandbox expects.
const cjs = js
  .replace(/import\s*\{\s*contextBridge,\s*ipcRenderer\s*\}\s*from\s*['"]electron['"]/u,
    "const { contextBridge, ipcRenderer } = require('electron')")
writeFileSync(join(outDir, 'shell.cjs'), cjs, 'utf8')
console.log('preload built:', join(outDir, 'shell.cjs'))
