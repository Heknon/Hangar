import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { cliClient, httpClient, inProcessClient, runConformance, runContractConformance, serveProvider, type ProviderClient } from "@hangar/provider-kit";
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
    const bin = join(import.meta.dirname, "..", "..", "..", "apps", "cli", "src", "bin.ts");
    await expectConformant(cliClient([process.execPath, bin, "provider", "serve", "memory"], { env: { ...process.env, HANGAR_MEMORY_STATE: stateFile } }));
  });
});

describe("memory provider and the environment contract", () => {
  // No command runs inside a record, so only what can be checked from outside: refusals and placement.
  it("refuses what it cannot meet and places the rest, with no region or architecture to offer", async () => {
    const results = await runContractConformance(inProcessClient(memoryProvider({ readyAfterMs: 50 })), { spec, timeoutMs: 10_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("does the same with a region and an architecture", async () => {
    const results = await runContractConformance(inProcessClient(memoryProvider({ readyAfterMs: 50, regions: ["eu-de"], arch: ["amd64"] })), { spec, timeoutMs: 10_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("creates with what it can meet, and reports where it placed it");
  });
});
