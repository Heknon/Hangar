import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { HangarError, Policy, type Template } from "@hangar/protocol";
import { inProcessClient, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { runtimesFromBundle } from "../config.ts";
import { startBroker, type RunningBroker } from "../server.ts";
import { principal, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates } from "../testkit.ts";

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

const alice = principal("alice");

/** A provider whose entrypoint is not root, as restricted Kubernetes says. */
const nonRoot = (inner: ProviderClient): ProviderClient => ({
  description: inner.description,
  async call(verb, request) {
    const answer = await inner.call(verb, request);
    return (verb === "capabilities" ? { ...(answer as object), root: false } : answer) as typeof answer;
  },
});

async function setup(extra: Record<string, unknown> = {}) {
  const local = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const cluster = nonRoot(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const templates = new Map<string, Template>([
    ...testTemplates(),
    ["web", { name: "web", spec: { image: "registry.internal/base:1", customizations: { hangar: { runtimes: ["t3-server"] } } } }],
    ["bare", { name: "bare", spec: { image: "registry.internal/base:1", customizations: { hangar: { runtimes: [] } } } }],
  ]);
  const started = await startBroker(testConfig(tempDir(), { providers: { local: { cli: ["unused"] }, cluster: { cli: ["unused"] } }, ...extra }), {
    db: testDb(),
    providers: { local, cluster },
    policy: testPolicy({ running: 50, total: 50 }),
    templates,
    reaper: false,
    logger: silentLogger,
  });
  running.push(started);
  return { broker: started.broker, local };
}

const names = (runtimes: { name: string }[]) => runtimes.map((r) => r.name);
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HangarError) return { code: error.code, message: error.message, path: error.path };
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("runtimes made opt-in", () => {
  it("runs agents with control when nothing chooses, what a template chooses, and what the request picks instead", async () => {
    const { broker, local } = await setup();
    expect(names((await broker.create(alice, { template: "default" })).runtimes)).toEqual(["control", "agents"]);
    expect(names((await broker.create(alice, { template: "web" })).runtimes)).toEqual(["control", "t3-server"]);
    expect(names((await broker.create(alice, { template: "web", runtimes: ["code-server"] })).runtimes)).toEqual(["control", "code-server"]);
    expect(names((await broker.create(alice, { template: "web", runtimes: ["control"] })).runtimes)).toEqual(["control"]);
    // A template can choose nothing but control, too.
    expect(names((await broker.create(alice, { template: "bare" })).runtimes)).toEqual(["control"]);
    // The provider is asked for control as for any runtime, so it publishes its port.
    const creates = local.calls.filter((c) => c.verb === "create").map((c) => names((c.request as { runtimes: { name: string }[] }).runtimes));
    expect(creates).toEqual([["control", "agents"], ["control", "t3-server"], ["control", "code-server"], ["control"], ["control"]]);
  });

  it("lists nothing to connect to for control alone, and never control itself, and shows what is running", async () => {
    const { broker } = await setup();
    const bare = await broker.create(alice, { template: "default", runtimes: ["control"] });
    expect((await broker.connect(alice, bare.envId)).endpoints).toEqual([]);
    expect(await broker.get(alice, bare.envId)).toMatchObject({ state: "ready", running: [{ name: "control", kind: "ws", healthy: true }] });
    const web = await broker.create(alice, { template: "web" });
    expect((await broker.connect(alice, web.envId)).endpoints.map((e) => e.runtime)).toEqual(["t3-server"]);
  });

  it("refuses a runtime it does not offer, naming those it does", async () => {
    const { broker } = await setup();
    expect(await refusal(broker.create(alice, { template: "default", runtimes: ["jupyter"] }))).toEqual({
      code: "invalid_spec",
      message: "runtime jupyter is not available on this broker; it offers agents, t3-server, code-server, sshd",
      path: "runtimes",
    });
    const check = await broker.checkSpec(alice, { template: "default", runtimes: ["jupyter"] });
    expect(check).toMatchObject({ ok: false, error: { code: "invalid_spec", path: "runtimes" } });
  });

  it("refuses sshd before create where the entrypoint is not root, and says so in the spec check", async () => {
    const { broker } = await setup();
    const check = await broker.checkSpec(alice, { template: "default", runtimes: ["sshd"] });
    const reason = "the sshd runtime needs root, and the cluster provider runs environments as a non-root user";
    expect(check.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "local", ok: true }),
        expect.objectContaining({ provider: "cluster", ok: false, unsupported: [{ field: "customizations.hangar.runtimes", reason }] }),
      ]),
    );
    expect(await refusal(broker.create(alice, { template: "default", runtimes: ["sshd"], provider: "cluster" }))).toEqual({ code: "unsupported_field", message: reason, path: "customizations.hangar.runtimes" });
    expect(names((await broker.create(alice, { template: "default", runtimes: ["control"], provider: "cluster" })).runtimes)).toEqual(["control"]);
  });

  it("tells consoles what each runtime needs: root, the default set, and control as always on", async () => {
    const { broker } = await setup();
    const hello = await broker.hello(alice, { client: { name: "t", version: "1" }, protocols: ["hangar/1"] });
    const by = Object.fromEntries(hello.runtimes.map((r) => [r.name, r]));
    expect(by.control).toMatchObject({ always: true, hidden: true });
    expect(by.agents).toMatchObject({ default: true, kind: "none" });
    expect(by.sshd).toMatchObject({ root: true, kind: "ssh" });
    expect(by["code-server"]).toMatchObject({ kind: "ws" });
    expect(by["code-server"]!.default).toBeUndefined();
    expect(by.echo).toMatchObject({ hidden: true });
  });

  it("refuses a version range nothing it offers meets, control's included, as bootstrap would", async () => {
    const { broker } = await setup();
    expect(await refusal(broker.create(alice, { template: "default", runtimes: ["agents@>=9"] }))).toEqual({
      code: "invalid_spec",
      message: "runtime agents@>=9 was requested, and this broker offers agents 0.1.0",
      path: "runtimes",
    });
    expect(await refusal(broker.create(alice, { template: "default", runtimes: ["control@>=9"] }))).toMatchObject({ message: "runtime control@>=9 was requested, and this broker offers control 0.1.0" });
    expect((await broker.create(alice, { template: "default", runtimes: ["t3-server@>=0.1 <1"] })).runtimes).toEqual([{ name: "control" }, { name: "t3-server", version: ">=0.1 <1" }]);
  });

  it("falls back to what it offers and policy allows when nothing names runtimes: control alone when that is nothing", async () => {
    const noAgents = await setup({ runtimes: [{ name: "control", version: "0.1.0", kind: "ws" }, { name: "t3-server", version: "0.1.13", kind: "ws" }] });
    expect(names((await noAgents.broker.create(alice, { template: "default" })).runtimes)).toEqual(["control"]);
    const hello = await noAgents.broker.hello(alice, { client: { name: "t", version: "1" }, protocols: ["hangar/1"] });
    expect(hello.runtimes.filter((r) => r.default)).toEqual([]);

    const local = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const policy = Policy.parse({ ...testPolicy({ running: 50, total: 50 }), runtimes: { allow: ["t3-server"] } });
    const started = await startBroker(testConfig(tempDir()), { db: testDb(), providers: { local }, policy, templates: testTemplates(), reaper: false, logger: silentLogger });
    running.push(started);
    expect(names((await started.broker.create(alice, { template: "default" })).runtimes)).toEqual(["control"]);
  });

  it("knows the built-in runtimes' needs in a list written by hand that leaves them out", async () => {
    // Written without control: the broker offers it anyway, since every environment runs it.
    const { broker } = await setup({ runtimes: [{ name: "agents", version: "0.1.0", kind: "none" }, { name: "sshd", version: "0.1.0", kind: "ssh" }] });
    const hello = await broker.hello(alice, { client: { name: "t", version: "1" }, protocols: ["hangar/1"] });
    expect(hello.runtimes.find((r) => r.name === "sshd")).toMatchObject({ root: true });
    expect(hello.runtimes.find((r) => r.name === "control")).toMatchObject({ always: true, hidden: true });
    expect(await refusal(broker.create(alice, { template: "default", runtimes: ["sshd"], provider: "cluster" }))).toMatchObject({ code: "unsupported_field" });
    expect(names((await broker.create(alice, { template: "default", runtimes: ["control"] })).runtimes)).toEqual(["control"]);
  });

  it("offers what the bundle carries, with sizes, when given its manifest", async () => {
    const dir = tempDir();
    const path = join(dir, "manifest.json");
    writeFileSync(
      path,
      JSON.stringify({
        runtimes: [
          { name: "control", version: "0.1.0", kind: "ws", always: true, root: false, size: 0 },
          { name: "agents", version: "0.1.0", kind: "none", root: false, size: 300_000_000 },
          { name: "echo", version: "0.1.0", kind: "ws", root: false, size: 0 },
          { name: "sshd", version: "0.1.0", kind: "ssh", root: true, size: 0 },
        ],
      }),
    );
    expect(runtimesFromBundle(path).map((r) => [r.name, r.hidden])).toEqual([["control", true], ["agents", false], ["echo", true], ["sshd", false]]);
    const { broker } = await setup({ bundleManifest: path });
    const hello = await broker.hello(alice, { client: { name: "t", version: "1" }, protocols: ["hangar/1"] });
    expect(hello.runtimes.find((r) => r.name === "agents")).toMatchObject({ size: 300_000_000, default: true });
    expect(await refusal(broker.create(alice, { template: "default", runtimes: ["t3-server"] }))).toMatchObject({ message: "runtime t3-server is not available on this broker; it offers agents, sshd" });
  });
});
