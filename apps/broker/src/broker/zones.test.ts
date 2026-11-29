import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type Template, type VerbRequest, type Zone, type ZoneApproval } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as zoneCli } from "../../../../packages/bundle/src/zone-cli.ts";
import { api, readAudit, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

type Items<T> = { items: T[] };
const MIN = 60_000;
const HOUR = 60 * MIN;

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup() {
  const dataDir = tempDir();
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  let now = Date.parse("2026-11-01T10:00:00Z");
  const policy = Policy.parse({
    ...testPolicy({ running: 5, total: 20 }),
    zones: {
      approvers: ["root-approver"],
      rules: [
        {
          name: "payments",
          match: { users: ["alice"], templates: ["perf"] },
          targets: [{ mode: "dynamic", maxPerEnv: 3, quota: { cpus: 8, memory: "16gb" } }],
          approvers: ["bob"],
          maxLifetime: "24h",
          onMaxLifetime: { agentResponse: "15m", approvalResponse: "4h" },
        },
      ],
    },
  });
  const templates = new Map<string, Template>([
    ...testTemplates(),
    ["perf", { name: "perf", spec: { image: "registry.internal/base:1", customizations: { hangar: { zones: { kinds: ["namespace"], max: { cpus: 32, memory: "64gb", count: 3 } } } } } }],
  ]);
  const broker = await startBroker(testConfig(dataDir), { db: testDb(), providers: { local: provider }, policy, templates, eventPollMs: 20, reaper: false, now: () => now });
  running.push(broker);
  const creates = () => provider.calls.filter((c) => c.verb === "create").map((c) => c.request as VerbRequest<"create">);
  const env = (token: string) => async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${broker.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T & { error?: { code: string; message: string } } };
  };
  const alice = api(broker.url, TOKENS.alice);
  /** A perf environment and its agent's view of the zone API. */
  const perfEnv = async (template = "perf") => {
    const created = (await alice<Environment>("POST", "/v1/environments", { template })).body;
    const access = creates().at(-1)!.hangar!;
    return { envId: created.envId, agent: env(access.token), access };
  };
  return { ...broker, dataDir, provider, alice, bob: api(broker.url, TOKENS.bob), perfEnv, advance: (ms: number) => (now += ms), now: () => now };
}

const ask = (cpus: number, extra: Record<string, unknown> = {}) => ({ size: { cpus, memory: "8gb" }, reason: "load test at 200 rps", ...extra });

describe("zones", () => {
  it("within policy's limits a zone is granted at once, with credentials, labels and a checkpoint", async () => {
    const t = await setup();
    const { envId, agent } = await t.perfEnv();
    const granted = await agent<Zone>("POST", "/v1/environment/zones", ask(4));
    expect(granted.status).toBe(201);
    expect(granted.body).toMatchObject({
      envId,
      owner: "alice",
      kind: "namespace",
      target: { mode: "dynamic" },
      state: "ready",
      rule: "payments",
      handle: expect.stringMatching(/^hangar-z-/),
      expiresAt: new Date(t.now() + 24 * HOUR).toISOString(),
      labels: { "app.kubernetes.io/part-of": `zone-${granted.body.zoneId}`, "hangar.dev/zone": granted.body.zoneId, "hangar.dev/zone-env": envId },
      pending: [],
    });
    const credentials = await agent<{ kind: string; namespace: string }>("GET", `/v1/environment/zones/${granted.body.zoneId}/credentials`);
    expect(credentials.body).toMatchObject({ kind: "kubeconfig", namespace: granted.body.handle });
    expect(t.provider.calls.find((c) => c.verb === "zoneCreate")!.request).toMatchObject({ envId, owner: "alice", size: { cpus: 4, memory: "8gb" } });
    // The owner sees it on the environment too.
    expect((await t.alice<Items<Zone>>("GET", `/v1/environments/${envId}/zones`)).body.items.map((z) => z.zoneId)).toEqual([granted.body.zoneId]);
    expect(readAudit(t.dataDir).map((e) => e.action)).toContain(`zones.create:${granted.body.zoneId}`);
  });

  it("beyond the limits it waits for an approver; the requester cannot approve it, the rule's approver can", async () => {
    const t = await setup();
    const { agent } = await t.perfEnv();
    const big = (await agent<Zone>("POST", "/v1/environment/zones", ask(12))).body;
    expect(big).toMatchObject({ state: "pending", pending: [{ type: "create", exceeds: "12 CPUs is over the 8 CPUs granted without approval", rule: "payments", state: "pending" }] });
    const requestId = big.pending[0]!.id;
    expect((await t.alice<Items<ZoneApproval>>("GET", "/v1/zone-requests")).body.items).toEqual([]);
    const own = await t.alice<{ error?: { code: string; message: string } }>("POST", `/v1/zone-requests/${requestId}:approve`, {});
    expect([own.status, own.body.error?.message]).toEqual([403, expect.stringContaining("cannot approve your own")]);
    const queue = (await t.bob<Items<ZoneApproval>>("GET", "/v1/zone-requests")).body.items;
    expect(queue.map((r) => [r.id, r.reason])).toEqual([[requestId, "load test at 200 rps"]]);
    const approved = await t.bob<ZoneApproval>("POST", `/v1/zone-requests/${requestId}:approve`, { note: "ok for today" });
    expect(approved.body).toMatchObject({ state: "approved", decidedBy: "bob", note: "ok for today" });
    expect((await agent<Zone>("GET", `/v1/environment/zones/${big.zoneId}`)).body).toMatchObject({ state: "ready", size: { cpus: 12 } });
    expect((await t.bob("POST", `/v1/zone-requests/${requestId}:deny`, {})).status).toBe(409);
  });

  it("resizes: within limits at once, beyond them for an approver; a denial leaves the size", async () => {
    const t = await setup();
    const { agent } = await t.perfEnv();
    const zone = (await agent<Zone>("POST", "/v1/environment/zones", ask(4))).body;
    expect((await agent<Zone>("POST", `/v1/environment/zones/${zone.zoneId}:resize`, { size: { cpus: 6, memory: "8gb" }, reason: "more rps" })).body).toMatchObject({ size: { cpus: 6 }, pending: [] });
    const asked = (await agent<Zone>("POST", `/v1/environment/zones/${zone.zoneId}:resize`, { size: { cpus: 10, memory: "8gb" }, reason: "500 rps" })).body;
    expect(asked).toMatchObject({ size: { cpus: 6 }, pending: [{ type: "resize", size: { cpus: 10 } }] });
    await t.bob("POST", `/v1/zone-requests/${asked.pending[0]!.id}:deny`, { note: "not this week" });
    expect((await agent<Zone>("GET", `/v1/environment/zones/${zone.zoneId}`)).body).toMatchObject({ size: { cpus: 6 }, pending: [] });
    // Past the template's ceiling there is nothing to approve.
    const tooBig = await agent("POST", `/v1/environment/zones/${zone.zoneId}:resize`, { size: { cpus: 40, memory: "8gb" }, reason: "x" });
    expect([tooBig.status, tooBig.body.error?.code]).toEqual([429, "quota_exceeded"]);
  });

  it("the checkpoint: the agent extends within maxLifetime itself; past it an approver must answer, and silence releases", async () => {
    const t = await setup();
    const { agent } = await t.perfEnv();
    const zone = (await agent<Zone>("POST", "/v1/environment/zones", ask(4))).body;
    t.advance(23 * HOUR + 50 * MIN);
    await t.broker.reap();
    const open = (await agent<Zone>("GET", `/v1/environment/zones/${zone.zoneId}`)).body;
    expect(open).toMatchObject({ state: "checkpoint", checkpoint: { waitingFor: "agent", respondBy: zone.expiresAt } });

    // 2h more would make 26h: past the 24h granted, so it waits for an approver, on the approver's clock.
    const extended = (await agent<Zone>("POST", `/v1/environment/zones/${zone.zoneId}:extend`, { by: "2h", reason: "soak test still running" })).body;
    expect(extended).toMatchObject({ state: "checkpoint", checkpoint: { waitingFor: "approver" }, pending: [{ type: "extend" }] });
    t.advance(30 * MIN);
    await t.broker.reap();
    expect((await agent<Zone>("GET", `/v1/environment/zones/${zone.zoneId}`)).body.state).toBe("checkpoint");
    t.advance(4 * HOUR);
    await t.broker.reap();
    expect((await agent<Zone>("GET", `/v1/environment/zones/${zone.zoneId}`)).body).toMatchObject({ state: "released", message: "the extension went unapproved past its deadline" });
    expect(t.provider.calls.some((c) => c.verb === "zoneDelete" && (c.request as { zoneId: string }).zoneId === zone.zoneId)).toBe(true);
  });

  it("an approved extension moves the checkpoint; an unanswered checkpoint releases the zone", async () => {
    const t = await setup();
    const { agent } = await t.perfEnv();
    const kept = (await agent<Zone>("POST", "/v1/environment/zones", ask(2))).body;
    const silent = (await agent<Zone>("POST", "/v1/environment/zones", ask(2))).body;
    t.advance(23 * HOUR + 50 * MIN);
    await t.broker.reap();
    const asked = (await agent<Zone>("POST", `/v1/environment/zones/${kept.zoneId}:extend`, { by: "6h", reason: "overnight soak" })).body;
    await t.bob("POST", `/v1/zone-requests/${asked.pending[0]!.id}:approve`, {});
    const after = (await agent<Zone>("GET", `/v1/environment/zones/${kept.zoneId}`)).body;
    expect(after).toMatchObject({ state: "ready", expiresAt: new Date(Date.parse(kept.expiresAt!) + 6 * HOUR).toISOString() });
    expect(after.checkpoint).toBeUndefined();
    t.advance(15 * MIN);
    await t.broker.reap();
    expect((await agent<Zone>("GET", `/v1/environment/zones/${silent.zoneId}`)).body).toMatchObject({ state: "released", message: "nobody answered the lifetime checkpoint" });
    expect((await agent<Zone>("GET", `/v1/environment/zones/${kept.zoneId}`)).body.state).toBe("ready");
  });

  it("zones follow their environment: released when it stops, unless touched; and with it when it is deleted", async () => {
    const t = await setup();
    const { envId, agent } = await t.perfEnv();
    const soak = (await agent<Zone>("POST", "/v1/environment/zones", ask(2, { reason: "soak test" }))).body;
    const plain = (await agent<Zone>("POST", "/v1/environment/zones", ask(2))).body;
    await agent("POST", `/v1/environment/zones/${soak.zoneId}:touch`, { for: "2h" });
    await t.alice("POST", `/v1/environments/${envId}:pause`);
    await t.broker.reap();
    const state = async (zoneId: string) => (await t.alice<Items<Zone>>("GET", `/v1/environments/${envId}/zones`)).body.items.find((z) => z.zoneId === zoneId)!.state;
    expect(await state(plain.zoneId)).toBe("released");
    expect(await state(soak.zoneId)).toBe("ready");
    t.advance(2 * HOUR + MIN);
    await t.broker.reap();
    expect(await state(soak.zoneId)).toBe("released");

    const other = await t.perfEnv();
    const zone = (await other.agent<Zone>("POST", "/v1/environment/zones", ask(2))).body;
    // One environment's credential never reaches another's zones.
    expect((await agent("GET", `/v1/environment/zones/${zone.zoneId}`)).status).toBe(404);
    await t.alice("DELETE", `/v1/environments/${other.envId}`);
    expect((await t.alice<Items<Zone>>("GET", `/v1/environments/${other.envId}/zones`)).body.items[0]).toMatchObject({ state: "released", message: "its environment was deleted" });
  });

  it("default deny: a template without zones, a user without a rule, and unanswered create requests", async () => {
    const t = await setup();
    const plain = await t.perfEnv("default");
    const refused = await plain.agent("POST", "/v1/environment/zones", ask(1));
    expect([refused.status, refused.body.error?.message]).toEqual([403, "this environment's template (default) does not allow zones"]);

    const { agent } = await t.perfEnv();
    const waiting = (await agent<Zone>("POST", "/v1/environment/zones", ask(12))).body;
    t.advance(25 * HOUR);
    await t.broker.reap();
    expect((await agent<Zone>("GET", `/v1/environment/zones/${waiting.zoneId}`)).body).toMatchObject({ state: "denied", message: "no approver answered in time" });
    const bad = await agent("POST", "/v1/environment/zones", { size: { cpus: 1, memory: "1gb" } });
    expect([bad.status, bad.body.error?.code]).toEqual([400, "invalid_spec"]);
  });

  it("hangar zone, the agent's CLI, drives the same API with the environment's credential", async () => {
    const t = await setup();
    const { access } = await t.perfEnv();
    const dir = mkdtempSync(join(tmpdir(), "hangar-zone-cli-"));
    writeFileSync(join(dir, "access.json"), JSON.stringify({ ...access, url: t.url }));
    process.env.HANGAR_ACCESS_FILE = join(dir, "access.json");
    const run = async (...argv: string[]) => {
      const lines: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string) => (lines.push(chunk), true)) as typeof process.stdout.write;
      try {
        const code = await zoneCli(argv);
        return { code, out: JSON.parse(lines.join("")) as Record<string, unknown> & { zoneId: string } };
      } finally {
        process.stdout.write = write;
      }
    };
    try {
      const requested = await run("request", "--cpus", "2", "--memory", "4gb", "--reason", "integration tests");
      expect(requested.out).toMatchObject({ state: "ready", size: { cpus: 2, memory: "4gb" } });
      const zoneId = requested.out.zoneId;
      expect((await run("wait", zoneId, "--timeout", "1m")).code).toBe(0);
      const kubeconfig = await run("connect", zoneId, "--out", join(dir, "zone"));
      expect(kubeconfig.out).toMatchObject({ env: { KUBECONFIG: join(dir, "zone", "kubeconfig") }, use: `export KUBECONFIG=${join(dir, "zone", "kubeconfig")}` });
      expect(readFileSync(join(dir, "zone", "kubeconfig"), "utf8")).toContain("kind: Config");
      const manifest = join(dir, "app.yaml");
      writeFileSync(manifest, "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: api }\n---\napiVersion: v1\nkind: Service\nmetadata: { name: api }\n");
      expect((await run("deploy", zoneId, "api", "--file", manifest)).out).toMatchObject({ name: "api", state: "ready", objects: [{ kind: "Deployment", name: "api" }, { kind: "Service", name: "api" }] });
      expect(((await run("apps", zoneId)).out as unknown as { name: string }[]).map((a) => a.name)).toEqual(["api"]);
      expect((await run("remove", zoneId, "api")).out as unknown).toEqual({ removed: ["Deployment/api", "Service/api"] });
      expect((await run("touch", zoneId, "--for", "2h")).out.keepUntil).toBeDefined();
      expect((await run("release", zoneId)).out).toMatchObject({ state: "released" });
      expect(((await run("list")).out as unknown as unknown[]).length).toBe(1);
      await expect(zoneCli(["request", "--cpus", "2", "--memory", "4gb"])).rejects.toMatchObject({ name: "UsageError", message: expect.stringMatching(/--reason is required/) });
      // The API's own error, with its code: the CLI exits 3 for it.
      await expect(zoneCli(["get", "z-nope00"])).rejects.toMatchObject({ code: "not_found" });
    } finally {
      delete process.env.HANGAR_ACCESS_FILE;
    }
  });
});
