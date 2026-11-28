import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 20_000,
    projects: [
      { extends: true, test: { name: "unit", include: ["packages/*/src/**/*.test.ts", "providers/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts"] } },
      // test/ starts real environments (Docker, Postgres), so it runs after everything else.
      { extends: true, test: { name: "e2e", include: ["test/**/*.test.ts"], sequence: { groupOrder: 1 } } },
    ],
  },
});
