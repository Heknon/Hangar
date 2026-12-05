/**
 * One function instance in the Vercel simulation (test/vercel-sim.ts): serves api/islet.js, the bundle a
 * deployment serves, the way Vercel's Bun runtime calls it (its default export's fetch), on ISLET_SIM_PORT.
 */
import { join } from "node:path";

const port = Number(process.env.ISLET_SIM_PORT);
const fn = (await import(join(import.meta.dir, "..", "api", "islet.js"))) as { default: { fetch(request: Request): Promise<Response> } };

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/__instance") return new Response("ok");
    // Vercel hands the function the rewritten URL: /api/islet with the original path in the query.
    return fn.default.fetch(request);
  },
});
