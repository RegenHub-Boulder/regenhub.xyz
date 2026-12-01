import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    environment: "node",
    // The PGlite tests build a database from every migration; on a busy CI runner that
    // passes 5 s (main's CI timed out on it). Same values as the documented full-suite run.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
  },
});
