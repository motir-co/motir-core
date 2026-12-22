import { cpSync } from 'node:fs';
import { defineConfig } from 'tsup';

// Build config for the `motir` binary. Toolchain pick (the 7.9.1 card asked to
// evaluate + record): commander (the CLI framework) + tsup (the bundler). See
// the README for the rationale.
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  // The SDK + commander are real runtime deps installed alongside the package —
  // don't inline them; resolve from node_modules at run time.
  bundle: true,
  noExternal: [],
  // The bin entry needs a shebang so `motir` runs directly.
  banner: { js: '#!/usr/bin/env node' },
  outDir: 'dist',
  // The generation rule packs (MOTIR-13151) are Markdown read from disk at call
  // time, so the packed tarball the hosted image installs must carry them: the
  // bundle's one module sits in `dist/`, and its default pack folder is the
  // `packs` folder beside it.
  onSuccess: async () => {
    cpSync('src/generation/packs', 'dist/packs', { recursive: true });
  },
});
