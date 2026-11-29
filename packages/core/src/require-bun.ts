import { unsupportedRuntime } from "./bun-version.ts";

/**
 * Imported first by every entry point (and preloaded by the tests): stops at once on a runtime Hangar does not run
 * on, instead of failing later and quietly (on Bun 1.2, a WebSocket through the gateway just hangs).
 */
const problem = unsupportedRuntime(typeof Bun === "undefined" ? undefined : Bun.version);
if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}
