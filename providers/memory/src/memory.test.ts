import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { cliClient, httpClient, inProcessClient, runConformance, runContractConformance, runCrossProviderConformance, serveProvider, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "./index.ts";

const { spec } = resolveSpec({ defaults: { image: "alpine:3.20" } });
const runtimes = [{ name: "t3-server" }];

async function expectConformant(client: ProviderClient) {
  const results = await runConformance(client, { spec, runtimes, timeoutMs: 10_000 });
  expect(results.filter((r) => !r.ok)).toEqual([]);
}

describe("cross-provider conformance (next.md section 19)", () => {
  const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/busybox" } });
  const pair = (a: Parameters<typeof memoryProvider>[0], b: Parameters<typeof memoryProvider>[0]) => [inProcessClient(memoryProvider({ readyAfterMs: 0, ...a })), inProcessClient(memoryProvider({ readyAfterMs: 0, ...b }))] as const;

  it("passes for two providers on one private network, which then share it", async () => {
    let shared: string[] = [];
    const [a, b] = pair({ directNetworks: ["lan-1"] }, { directNetworks: ["lan-1", "lan-2"] });
    const results = await runCrossProviderConformance(a, b, { spec, checkPair: async (p) => void (shared = p.shared) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("an envId deleted on one provider starts on the other (a move)");
    expect(shared).toEqual(["lan-1"]);
  });

  it("passes for providers that share no network, and for one with none", async () => {
    for (const [a, b] of [pair({ directNetworks: ["lan-1"] }, { directNetworks: ["lan-9"] }), pair({}, { directNetworks: ["lan-1"] })]) {
      let shared: string[] | undefined;
      expect((await runCrossProviderConformance(a, b, { spec, checkPair: async (p) => void (shared = p.shared) })).filter((r) => !r.ok)).toEqual([]);
      expect(shared).toEqual([]);
    }
  });

  it("checks inside each environment and after the move: a target that breaks the contract fails (review S10)", async () => {
    // The reviewer's mutation (rvconf): b creates every environment as root, in /elsewhere, with 0.1 CPU, and with
    // neither the labels nor the variables it was asked for.
    const { spec: asked } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/busybox", remoteUser: "dev", containerEnv: { APP_MODE: "test" }, hostRequirements: { cpus: 2, memory: "4gb" } } });
    const honest = () => memoryProvider({ readyAfterMs: 0 });
    const a = honest();
    const good = honest();
    const passed = await runCrossProviderConformance(inProcessClient(a), inProcessClient(good), { spec: asked, inside: { a: a.inside, b: good.inside } });
    expect(passed.filter((r) => !r.ok)).toEqual([]);
    expect(passed.map((r) => r.name)).toEqual(expect.arrayContaining(["each keeps the labels it was created with", "inside, each is the environment the spec asks for: user, workspace, size and variables, the same on both"]));

    const base = honest();
    const breaking = inProcessClient({
      ...base,
      create: async (request: Parameters<typeof base.create>[0]) =>
        base.create({ ...request, spec: { ...request.spec, remoteUser: "root", containerUser: "root", workspaceFolder: "/elsewhere", hostRequirements: { cpus: 0.1, memory: "64mb" }, containerEnv: {} }, labels: {} } as never),
    });
    const a2 = honest();
    const labelsOnly = (await runCrossProviderConformance(inProcessClient(a2), breaking, { spec: asked })).filter((r) => !r.ok);
    expect(labelsOnly[0]).toMatchObject({ name: "each keeps the labels it was created with", error: expect.stringContaining("lost") });
    // With labels kept, what is inside fails it, each break named.
    const keepLabels = inProcessClient({
      ...base,
      create: async (request: Parameters<typeof base.create>[0]) =>
        base.create({ ...request, spec: { ...request.spec, remoteUser: "root", containerUser: "root", workspaceFolder: "/elsewhere", hostRequirements: { cpus: 0.1, memory: "64mb" }, containerEnv: {} } } as never),
    });
    const a3 = honest();
    const inside = (await runCrossProviderConformance(inProcessClient(a3), keepLabels, { spec: asked, inside: { a: a3.inside, b: base.inside } })).filter((r) => !r.ok);
    expect(inside[0]!.name).toBe("inside, each is the environment the spec asks for: user, workspace, size and variables, the same on both");
    for (const part of ["runs as root, not dev", "its workspace is /elsewhere, not /workspace", "has 0.1 CPUs, asked for 2", "has 64000000 bytes of memory", 'APP_MODE is unset, not "test"']) {
      expect(inside[0]!.error).toContain(part);
    }
  });

  it("fails a provider that names a private network and gives no direct address", async () => {
    const base = memoryProvider({ readyAfterMs: 0 });
    const lying = inProcessClient({ ...base, capabilities: async (request: Parameters<typeof base.capabilities>[0]) => ({ ...(await base.capabilities(request)), network: { direct: ["lan-1"] } }) });
    const failed = (await runCrossProviderConformance(lying, inProcessClient(memoryProvider({ readyAfterMs: 0 })), { spec })).filter((r) => !r.ok);
    expect(failed[0]).toMatchObject({ name: "a control endpoint has direct addresses only when its provider names a private network", error: expect.stringContaining("names lan-1 but gives") });
    // Cleanup still runs.
    expect(failed.map((r) => r.name)).not.toContain("deleting both leaves neither");
  });
});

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
