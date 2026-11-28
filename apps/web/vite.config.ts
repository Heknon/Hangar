import { defineConfig } from "vite";

// The console is served by the broker on the same origin as the API, so the bundle only ever uses
// relative URLs. In dev, Vite proxies the API paths to a broker (or the mock broker).
const broker = process.env.HANGAR_BROKER_URL ?? "http://127.0.0.1:8080";
const proxy = Object.fromEntries(["/v1", "/.well-known", "/healthz"].map((path) => [path, { target: broker, changeOrigin: true }]));

export default defineConfig({
  root: import.meta.dirname,
  esbuild: { jsx: "automatic" },
  server: { proxy, host: "127.0.0.1" },
  preview: { proxy },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // The broker's CSP forbids inline scripts; Vite's preload polyfill would be the only one.
    modulePreload: { polyfill: false },
    sourcemap: false,
    rollupOptions: { output: { manualChunks: { react: ["react", "react-dom"], zod: ["zod"] } } },
  },
});
