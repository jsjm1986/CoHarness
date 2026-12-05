import { defineConfig } from 'tsdown'

/**
 * Vendored framework packages carry no Typert annotations, so their artifact
 * build needs only the plain bundling pass — unlike the workspace build, this
 * config must load in lanes where no `lib/` output exists yet.
 */
export default defineConfig({
  workspace: ['vendor/*'],
  entry: ['lib/types/{index,startup}.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
