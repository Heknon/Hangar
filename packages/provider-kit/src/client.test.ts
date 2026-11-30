import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "bun:test";
import { cliClient, httpClient } from "./client.ts";

/** A call given up through its signal stops, whatever the provider was doing. */
describe("giving up a provider call", () => {
  it("kills a CLI provider that has not answered", async () => {
    const client = cliClient([process.execPath, "-e", "setTimeout(() => {}, 30_000)"]);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const started = performance.now();
    const error = await client.call("status", { envId: "env-1" }, { signal: abort.signal }).catch((e: Error) => e);
    expect(performance.now() - started).toBeLessThan(5000);
    expect((error as Error).message).toMatch(/exited/);
  });

  it("does not start a CLI provider for a call already given up", async () => {
    const abort = new AbortController();
    abort.abort();
    const error = await cliClient([process.execPath, "-e", "0"]).call("status", { envId: "env-1" }, { signal: abort.signal }).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/given up/);
  });

  it("aborts the request to an HTTP provider that has not answered", async () => {
    let closed = false;
    const server = createServer((request) => request.on("close", () => (closed = true)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const client = httpClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 200);
      const started = performance.now();
      const error = await client.call("status", { envId: "env-1" }, { signal: abort.signal }).catch((e: Error) => e);
      expect(performance.now() - started).toBeLessThan(5000);
      expect((error as Error).message).toMatch(/unreachable/);
      for (let i = 0; i < 50 && !closed; i++) await Bun.sleep(20);
      expect(closed).toBe(true);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
