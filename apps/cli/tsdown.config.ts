import { defineConfig } from 'tsdown'

/**
 * The dsh CLI ships the profile command and the dshx CLI-bus client referenced
 * by package.json `bin`. The root tsdown builds only `lib/types/index.js`, so
 * this override points at both executable entries instead.
 * Declarations come from `tsc -b` (dts: false), matching every package.
 */
export default defineConfig({
  entry: ['lib/types/{bin,cli-bus-bin}.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
