import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist/server',
  clean: true,
  sourcemap: true,
  // Bundling Node dependencies that use dynamic require() breaks ESM output.
  // Keep node_modules external; they are installed by npm in deployment.
  skipNodeModulesBundle: true,
});
