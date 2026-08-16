import { defineConfig } from 'tsdown'

/** Build the registry plus its carrier, clients, and optional adapter plugins. */
export default defineConfig({
  entry: [
    'lib/types/index.js',
    'lib/types/invariant.js',
    'lib/types/client.js',
    'lib/types/server.js',
    'lib/types/skill-adapter.js',
    'lib/types/tool-adapter.js',
    'lib/types/web-adapter.js',
  ],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
