import { defineConfig } from 'vitest/config';

// CI runners (docker executor) are far slower than a dev box — module
// import alone takes minutes across the suite — so the vitest default
// 5s testTimeout spuriously times out route/proxy tests that pass
// locally. 30s only raises the ceiling; nothing about what the tests
// assert changes.
export default defineConfig({
  test: {
    testTimeout: 30_000,
  },
});
