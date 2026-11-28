import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  esbuild: { jsx: "automatic" },
  test: {
    include: ["app/**/*.test.ts", "app/**/*.test.tsx"],
    environment: "happy-dom",
  },
});
