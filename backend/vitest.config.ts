import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration tests boot an in-process Postgres (PGlite) per test; give them room on a busy machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Each integration file runs its own in-process Postgres; more workers than this time out
    // on a busy laptop.
    maxWorkers: 3,
  },
});
