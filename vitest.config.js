import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.js', 'packages/**/*.test.js', 'apps/**/*.test.js'],
    exclude: ['**/node_modules/**'],
    // Integration tests bind real sockets on port 0 (ephemeral), so they are
    // parallel-safe. Timeout is generous enough for idle-timeout assertions.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    reporters: ['default'],
    coverage: {
      provider: 'v8',
      reportsDirectory: 'coverage',
      include: ['packages/*/src/**/*.js', 'apps/redis-server/src/**/*.js'],
      exclude: ['**/index.js'],
    },
  },
});
