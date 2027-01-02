import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'lib/types/index.js',
    runner: 'lib/types/bin.js',
    'runner-darwin-tree': 'lib/types/runner-darwin-tree.js',
    output: 'lib/types/output.js',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
