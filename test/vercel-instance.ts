/**
 * One function instance in the Vercel simulation (test/vercel-sim.ts): serves api/islet.js, the bundle a
 * deployment serves, the way Vercel's Bun runtime calls it (its default export's fetch), on ISLET_SIM_PORT.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const port = Number(process.env.ISLET_SIM_PORT);
const fn = (await import(join(import.meta.dir, "..", "api", "islet.js"))) as { default: { fetch(request: Request): Promise<Response> } };

function peakRss(): number {
  const kb = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
  return kb ? Number(kb[1]) * 1024 : 0;
}

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch(request) {
    // The process's peak resident memory so far (VmHWM), which the simulation compares with vercel.json's memory.
    if (new URL(request.url).pathname === "/__instance") return Response.json({ peakRss: peakRss() });
    // Vercel hands the function the rewritten URL: /api/islet with the original path in the query.
    return fn.default.fetch(request);
  },
});
