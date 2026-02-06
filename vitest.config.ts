import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each test file runs in its own worker (parallel by default)
    fileParallelism: true,
    // Use ts-node/tsx for TypeScript support
    globals: true,
    testTimeout: 15_000,
    hookTimeout: 10_000,
    include: ["tests/**/*.test.ts"],
  },
});
