import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { resolveSpec } from "@hangar/core";
import { cliClient, httpClient, inProcessClient, runConformance, serveProvider, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "./index.ts";

const { spec } = resolveSpec({ defaults: { image: "alpine:3.20" } });
const runtimes = [{ name: "t3-server" }];

async function expectConformant(client: ProviderClient) {
  const results = await runConformance(client, { spec, runtimes, timeoutMs: 10_000 });
  expect(results.filter((r) => !r.ok)).toEqual([]);
}

describe("memory provider conformance", () => {
  it("passes in-process", async () => {
    await expectConformant(inProcessClient(memoryProvider({ readyAfterMs: 150 })));
  });

  const servers: { close(): void }[] = [];
  afterAll(() => servers.forEach((s) => s.close()));

  it("passes over HTTP with bearer auth", async () => {
    const server = await serveProvider(memoryProvider({ readyAfterMs: 150 }), 0, { token: "secret-token" });
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await expect(httpClient(url, "wrong").call("capabilities", {})).rejects.toMatchObject({ code: "unauthorized" });
    await expectConformant(httpClient(url, "secret-token"));
  });

  it("passes over the CLI stdio contract", async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), "hangar-mem-")), "state.json");
    const bin = join(import.meta.dirname, "bin.ts");
    await expectConformant(cliClient([process.execPath, bin], { env: { ...process.env, HANGAR_MEMORY_STATE: stateFile } }));
  });
});
