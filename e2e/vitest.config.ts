import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './src/setup/daemon.ts',
    // e2e runs on real wall-clock time (second-scale lifecycle policies),
    // so tests legitimately take a few seconds each. The slowest take ~9s
    // alone and share the machine with every other package under
    // `pnpm -r test`, where one has run into a 15s limit (#19).
    testTimeout: 30_000,
  },
});
