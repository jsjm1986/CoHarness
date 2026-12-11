import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin } from '../vitest.shared.ts'

// tsconfig paths consume the workspace packages' emitted declarations (the
// session-format durable JSON index signatures need exactOptionalPropertyTypes
// the gateway sources do not satisfy); a declaration file has no runtime, so
// the same specifiers resolve to the emitted JavaScript here instead of the
// .d.ts the type map names.
const emitted = (path: string) => fileURLToPath(new URL(`../${path}/lib/types`, import.meta.url))
// The emitted graph's bare workspace imports resolve nowhere in the
// standalone lane, which has no workspace node_modules; map each to the
// emitted module it needs. The LLM entry also exercises real resource admission;
// exact-match regexes keep subpath specifiers like dsh-llm/discovery and
// dsh-session-format/surface on their own entries.
const pkg = (path: string, file = 'index.js') => `${emitted(path)}/${file}`

export default defineConfig({
  plugins: [standardDecoratorPlugin()],
  resolve: {
    tsconfigPaths: true,
    alias: [
      { find: /^@deepseek-ai\/dsh-credentials$/, replacement: pkg('packages/credentials/credentials') },
      { find: /^@deepseek-ai\/dsh-credentials-local$/, replacement: pkg('packages/credentials/credentials-local') },
      { find: /^@deepseek-ai\/dsh-remote-desktop-vnc$/, replacement: pkg('packages/remote-desktop/remote-desktop-vnc') },
      { find: '@deepseek-ai/node-addon-system/flock', replacement: fileURLToPath(new URL('../native/system/packages/entry/lib/flock.js', import.meta.url)) },
      { find: /^@deepseek-ai\/dsh-subprocess-local$/, replacement: pkg('packages/subprocess/subprocess-local') },
      { find: /^@deepseek-ai\/dsh-subprocess$/, replacement: pkg('packages/subprocess/subprocess') },
      { find: /^@deepseek-ai\/dsh-resource-budget$/, replacement: pkg('packages/context/resource-budget') },
      { find: '@deepseek-ai/dsh-resource-budget/wire', replacement: pkg('packages/context/resource-budget', 'wire.js') },
      { find: '@deepseek-ai/dsh-gateway-runtime/steward-statement', replacement: pkg('packages/context/gateway-runtime', 'steward-statement.js') },
      { find: /^@deepseek-ai\/dsh-atomic-write$/, replacement: pkg('packages/util/atomic-write') },
      { find: /^@deepseek-ai\/dsh-native-command$/, replacement: pkg('packages/util/native-command') },
      { find: /^@deepseek-ai\/dsh-managed-data$/, replacement: pkg('packages/util/managed-data') },
      { find: /^@deepseek-ai\/dsh-session-format-catalog$/, replacement: pkg('packages/session/session-format-catalog') },
      { find: '@deepseek-ai/dsh-session-format-catalog/message-projections', replacement: pkg('packages/session/session-format-catalog', 'message-projections.js') },
      { find: '@deepseek-ai/dsh-session-format/surface', replacement: pkg('packages/session/session-format', 'surface.js') },
      { find: /^@deepseek-ai\/dsh-session-format$/, replacement: pkg('packages/session/session-format') },
      { find: /^@deepseek-ai\/dsh-session-format-v0-to-v1$/, replacement: pkg('packages/session/session-format-v0-to-v1') },
      { find: /^@deepseek-ai\/dsh-session-format-v1-to-v2$/, replacement: pkg('packages/session/session-format-v1-to-v2') },
      { find: /^@deepseek-ai\/dsh-session-format-v2-to-v3$/, replacement: pkg('packages/session/session-format-v2-to-v3') },
      { find: /^@deepseek-ai\/dsh-session-format-v3-to-v4$/, replacement: pkg('packages/session/session-format-v3-to-v4') },
      { find: /^@deepseek-ai\/dsh-session-format-v4-to-v5$/, replacement: pkg('packages/session/session-format-v4-to-v5') },
      { find: /^@deepseek-ai\/dsh-session-format-v5-to-v6$/, replacement: pkg('packages/session/session-format-v5-to-v6') },
      { find: /^@deepseek-ai\/dsh-session-format-v6-to-v7$/, replacement: pkg('packages/session/session-format-v6-to-v7') },
      { find: /^@deepseek-ai\/dsh-session$/, replacement: pkg('packages/core/session') },
      { find: /^@deepseek-ai\/dsh-session-persistence$/, replacement: pkg('packages/session/session-persistence') },
      { find: /^@deepseek-ai\/dsh-session-persistence-jsonl$/, replacement: pkg('packages/session/session-persistence-jsonl') },
      { find: '@deepseek-ai/dsh-compaction-image-offload/projection', replacement: pkg('packages/compaction/compaction-image-offload', 'projection.js') },
      { find: '@deepseek-ai/dsh-llm/discovery', replacement: pkg('packages/llm/llm', 'discovery.js') },
      { find: /^@deepseek-ai\/dsh-llm\/package\.json$/, replacement: fileURLToPath(new URL('../packages/llm/llm/package.json', import.meta.url)) },
      { find: /^@deepseek-ai\/dsh-llm$/, replacement: pkg('packages/llm/llm') },
      { find: /^@deepseek-ai\/dsh-scope$/, replacement: pkg('packages/core/scope') },
      { find: /^@deepseek-ai\/dsh-timeout$/, replacement: pkg('packages/util/timeout') },
      { find: /^@deepseek-ai\/dsh-typert-protocol$/, replacement: pkg('packages/typert/protocol') },
      { find: /^@deepseek-ai\/dsh-brand$/, replacement: pkg('packages/util/brand') },
      { find: /^@deepseek-ai\/dsh-util-crypto$/, replacement: pkg('packages/util/crypto') },
      { find: /^@deepseek-ai\/dsh-util-values$/, replacement: pkg('packages/util/values') },
      { find: /^@deepseek-ai\/dsh-home-paths$/, replacement: pkg('packages/util/home-paths') },
      { find: /^@deepseek-ai\/dsh-userdoc$/, replacement: pkg('packages/attachment/userdoc') },
      { find: '@deepseek-ai/dsh-userdoc-gateway/protocol', replacement: pkg('packages/attachment/userdoc-gateway', 'protocol.js') },
      { find: '@deepseek-ai/dsh-userdoc-gateway/server', replacement: pkg('packages/attachment/userdoc-gateway', 'server.js') },
      { find: /^@deepseek-ai\/dsh-schedule$/, replacement: fileURLToPath(new URL('../packages/schedule/schedule/lib/index.js',import.meta.url)) },
      { find: /^@deepseek-ai\/dsh-userdoc-local$/, replacement: pkg('packages/attachment/userdoc-local') },
      { find: /^@deepseek-ai\/dsh-host-userdoc-http$/, replacement: pkg('packages/host/userdoc-http') },
      { find: /^@deepseek-ai\/cordis$/, replacement: pkg('vendor/cordis') },
      { find: /^@deepseek-ai\/schemastery$/, replacement: pkg('vendor/schemastery') },
      { find: /^@deepseek-ai\/cosmokit$/, replacement: pkg('vendor/cosmokit') },
    ],
  },
  test: { include: ['tests/**/*.spec.ts'], testTimeout: 30000 },
})
