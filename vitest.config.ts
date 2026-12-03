import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.spec.ts"],
    setupFiles: ["./src/test-helpers/setup.ts"],
    fileParallelism: false,
    // Only used by `npm run test:coverage`: report on the app code, not on
    // the specs or the shared test fixtures.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.spec.ts", "src/test-helpers/**"],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
});
