import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const decoratorSyntax = /^\s*@[A-Za-z_$][\w$]*/m

/**
 * Src-plane stand-ins for specifiers whose real module exists only as a built
 * `lib/` artifact. Vite applies `resolve.alias` before tsconfig paths and
 * package exports, so test lanes land on the committed stand-in while
 * typecheck and the bundle keep resolving the generated file.
 */
export const sourcePlaneAliases = [
  {
    find: /^@deepseek-ai\/dsh-api-terminal-controller\/remote$/,
    replacement: fileURLToPath(new URL('./packages/api/terminal-controller/tests/remote-standin.ts', import.meta.url)),
  },
  {
    find: /^@deepseek-ai\/dsh-experimental-client-ui-cot-translation\/remote$/,
    replacement: fileURLToPath(new URL('./packages/experimental/client-ui-cot-translation/tests/remote-standin.ts', import.meta.url)),
  },
  {
    find: /^@deepseek-ai\/dsh-api-remote-desktop-controller\/remote$/,
    replacement: fileURLToPath(new URL('./packages/api/remote-desktop-controller/tests/remote-standin.ts', import.meta.url)),
  },
  {
    find: /^@deepseek-ai\/dsh-api-remote-access\/remote$/,
    replacement: fileURLToPath(new URL('./packages/api/remote-access/tests/remote-standin.ts', import.meta.url)),
  },
  {
    find: /^@deepseek-ai\/dsh-experimental-client-ui-forge\/remote$/,
    replacement: fileURLToPath(new URL('./packages/experimental/client-ui-forge/tests/remote-standin.ts', import.meta.url)),
  },
  {
    find: /^@deepseek-ai\/dsh-experimental-read-aloud\/remote$/,
    replacement: fileURLToPath(new URL('./packages/experimental/read-aloud/tests/remote-standin.ts', import.meta.url)),
  },
  {
    find: /^@deepseek-ai\/dsh-experimental-session-auto-resume\/remote$/,
    replacement: fileURLToPath(new URL('./packages/experimental/session-auto-resume/tests/remote-standin.ts', import.meta.url)),
  },
]

/**
 * Worker arguments that keep process-wide Web Storage from shadowing jsdom storage.
 * Node lists the positive spelling in `allowedNodeEnvironmentFlags` for this negatable flag.
 */
export const vitestExecArgv = process.allowedNodeEnvironmentFlags.has('--webstorage') ? ['--no-webstorage'] : []

/**
 * Transform standard TypeScript decorators before Vite's default parser sees source files.
 * @returns a pre-transform Vite plugin shared by source-mode test configurations.
 */
export function standardDecoratorPlugin() {
  return {
    name: 'dsh-standard-decorators',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?', 1)[0]!
      if (!/\.[cm]?tsx?$/.test(file) || !decoratorSyntax.test(code)) return
      const result = ts.transpileModule(code, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2024,
          module: ts.ModuleKind.ESNext,
          jsx: file.endsWith('x') ? ts.JsxEmit.ReactJSX : undefined,
          sourceMap: true,
        },
      })
      return {
        code: result.outputText
          .replace(
            /^(\s*)(__esDecorate\()/gmu,
            '$1/* v8 ignore next -- compiler-synthetic decorator accessors have no source behavior */ $2',
          )
          .replace(/\n?\/\/# sourceMappingURL=.*$/u, '\n'),
        map: result.sourceMapText,
      }
    },
  }
}
