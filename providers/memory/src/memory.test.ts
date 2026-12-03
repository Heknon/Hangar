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

  it("passes with prices, estimating from its bundled sheet over the CLI too", async () => {
    await expectConformant(inProcessClient(memoryProvider({ readyAfterMs: 150, pricing: { cloud: "aws", region: "eu-west-1" } })));
    const stateFile = join(mkdtempSync(join(tmpdir(), "hangar-mem-")), "state.json");
    const bin = join(import.meta.dirname, "..", "..", "..", "apps", "cli", "src", "bin.ts");
    const client = cliClient([process.execPath, bin, "provider", "serve", "memory"], { env: { ...process.env, HANGAR_MEMORY_STATE: stateFile, HANGAR_MEMORY_PRICING: "aws/eu-west-1" } });
    expect((await client.call("capabilities", {})).estimate).toEqual({ sources: ["bundled"] });
    const estimate = await client.call("estimate", { spec, sources: ["live", "bundled"] });
    expect(estimate).toMatchObject({ pricingSource: "bundled", label: "sample prices as of 2026-11-01", size: { region: "eu-west-1" } });
    expect(estimate.levels.map((l) => l.level)).toEqual(["stop"]);
    // Without prices it has no estimate verb: the kit answers `unsupported`, and the broker uses a rate card.
    await expect(inProcessClient(memoryProvider({})).call("estimate", { spec, sources: ["bundled"] })).rejects.toMatchObject({ code: "unsupported" });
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

describe("memory provider disks", () => {
  it("advertises its pretend disk methods, probes them, and answers unsupported once one is revoked", async () => {
    const memory = memoryProvider({ readyAfterMs: 0, disk: { methods: ["volume-clone"], snapshots: true } });
    const client = inProcessClient(memory);
    const caps = await client.call("capabilities", {});
    expect([caps.fork, caps.snapshots]).toEqual([{ methods: ["volume-clone"] }, { disk: true }]);
    const { envId } = await client.call("create", { requestId: "r1", owner: "alice", spec, specHash: "h", runtimes });
    const probed = await client.call("probe", {});
    expect(probed.results).toEqual({ "fork.volume-clone": { available: true }, "snapshots.disk": { available: true } });
    memory.revoke("fork.volume-clone", "revoked");
    expect((await client.call("probe", {})).results["fork.volume-clone"]).toEqual({ available: false, reason: "revoked" });
    await expect(client.call("create", { requestId: "r2", owner: "alice", spec, specHash: "h", runtimes, source: { method: "volume-clone", envId } })).rejects.toMatchObject({ code: "unsupported", retryable: false });
    // A method it never advertised is unsupported too, and a provider without disks has no probe at all.
    await expect(client.call("create", { requestId: "r3", owner: "alice", spec, specHash: "h", runtimes, source: { method: "volume-snapshot", envId } })).rejects.toMatchObject({ code: "unsupported" });
    await expect(inProcessClient(memoryProvider()).call("probe", {})).rejects.toMatchObject({ code: "unsupported" });
  });
});
