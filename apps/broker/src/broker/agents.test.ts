import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentEnrollment, AgentList, AgentPollResponse, AgentRegistered, AgentView, Environment } from "@islet/protocol";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { startBroker } from "../server.ts";
import { api, tempDir, testBroker, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { enroll, startAgent, type RunningAgent } from "../agent/agent.ts";
import { AgentPolicy } from "../agent/config.ts";
import { AgentState } from "../agent/state.ts";
import { AGENT_ONLY_CUSTODY } from "./providers.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
});

const AGENTS = { pollWaitSeconds: 1, pollIntervalMs: 50, offlineAfterSeconds: 5, leaseSeconds: 2, backgroundWaitSeconds: 1 };

async function setup(extra: { config?: Record<string, unknown>; now?: () => number } = {}) {
  const t = await testBroker({ config: { agents: AGENTS, ...extra.config }, ...(extra.now ? { now: extra.now } : {}), providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(t.close);
  return { ...t, alice: t.as(TOKENS.alice), bob: t.as(TOKENS.bob) };
}
type T = Awaited<ReturnType<typeof setup>>;

/** A raw agent: the HTTP calls an agent makes, with its credential. */
function raw(t: T, credential: string) {
  return api(t.url, credential);
}

async function enrolled(t: T, who: "alice" | "bob" = "alice", name = `${who}-laptop`) {
  const created = await t[who]<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
  expect(created.status).toBe(201);
  const done = await t.as(undefined)<{ agentId: string; credential: string; owner: string }>("POST", "/v1/agent/enroll", { token: created.body.token, name });
  expect(done.status).toBe(201);
  return done.body;
}

/** Waits for the environment to reach `want` (deleted: gone from GET). */
async function reach(t: T, name: string, want: string): Promise<void> {
  let last = "";
  for (let i = 0; i < 300; i++) {
    const got = await t.alice<Environment>("GET", `/v1/environments/${name}`);
    last = got.status === 404 ? "deleted" : got.body.state;
    if (last === want) return;
    if (last === "failed") throw new Error(`${name} failed: ${JSON.stringify(got.body)}`);
    await Bun.sleep(50);
  }
  throw new Error(`${name} is ${last}, not ${want}`);
}

async function capabilities(client: ProviderClient) {
  return client.call("capabilities", {});
}

/** A real agent (the code `islet agent start` runs) with the memory provider as `name`. */
async function running(t: T, who: "alice" | "bob" = "alice", options: { name?: string; policy?: Record<string, unknown>; provider?: ProviderClient; gateway?: boolean; fetch?: typeof fetch } = {}) {
  const dir = tempDir();
  const state = new AgentState(join(dir, "state"));
  const created = await t[who]<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
  const credential = await enroll({ controlPlane: t.url, token: created.body.token, name: `${who}-agent`, version: "test" });
  state.saveCredential(credential);
  const agent = await startAgent({
    controlPlane: t.url,
    state,
    credential,
    providers: { [options.name ?? "mem"]: options.provider ?? inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    ...(options.gateway ? { gateway: { listen: { host: "127.0.0.1", port: 0 } } } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    policy: AgentPolicy.parse(options.policy ?? {}),
    auditPath: join(dir, "audit.jsonl"),
    version: "test",
    logger: silentLogger,
  });
  closers.push(() => agent.close());
  return { agent, state, dir, credential };
}

describe("agent enrollment", () => {
  it("gives a one-time token with the command to start an agent, which works once", async () => {
    const t = await setup();
    const created = await t.alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
    expect(created.body.token).toMatch(/^isle_/);
    expect(created.body.command).toBe(`islet agent start --control-plane ${t.broker.config.publicUrl} --enroll ${created.body.token}`);
    const first = await t.as(undefined)<{ credential: string }>("POST", "/v1/agent/enroll", { token: created.body.token, name: "laptop" });
    expect(first.status).toBe(201);
    expect(first.body.credential).toMatch(/^isla_/);
    const again = await t.as(undefined)("POST", "/v1/agent/enroll", { token: created.body.token, name: "laptop-2" });
    expect(again.status).toBe(401);
  });

  it("refuses a token past its minutes", async () => {
    let clock = Date.now();
    const t = await setup({ now: () => clock });
    const created = await t.alice<AgentEnrollment>("POST", "/v1/agents/enrollments", { minutes: 1 });
    clock += 61_000;
    const late = await t.as(undefined)("POST", "/v1/agent/enroll", { token: created.body.token, name: "late" });
    expect(late.status).toBe(401);
  });

  it("refuses a revoked agent's credential, and a rotated one's old credential", async () => {
    const t = await setup();
    const agent = await enrolled(t);
    expect((await raw(t, agent.credential)("POST", "/v1/agent/poll", { waitSeconds: 0 })).status).toBe(200);
    const rotated = await raw(t, agent.credential)<{ credential: string }>("POST", "/v1/agent/credential:rotate");
    expect(rotated.status).toBe(200);
    expect((await raw(t, agent.credential)("POST", "/v1/agent/poll", { waitSeconds: 0 })).status).toBe(401);
    expect((await raw(t, rotated.body.credential)("POST", "/v1/agent/poll", { waitSeconds: 0 })).status).toBe(200);
    expect((await t.bob("DELETE", `/v1/agents/${agent.agentId}`)).status).toBe(404);
    expect((await t.alice("DELETE", `/v1/agents/${agent.agentId}`)).status).toBe(200);
    expect((await raw(t, rotated.body.credential)("POST", "/v1/agent/poll", { waitSeconds: 0 })).status).toBe(401);
    expect((await t.alice<AgentList>("GET", "/v1/agents")).body.items).toEqual([]);
  });

  it("keeps the credential, and the gateway token, readable by the owner only", async () => {
    const t = await setup();
    const { state } = await running(t, "alice", { gateway: true });
    for (const file of ["credential.json", "gateway.json", "status.json"]) expect(statSync(join(state.dir, file)).mode & 0o777).toBe(0o600);
    expect(statSync(state.dir).mode & 0o777).toBe(0o700);
  });
});

describe("an agent's providers", () => {
  it("runs an environment's whole life on the agent: create, view with the agent, pause, resume, delete", async () => {
    const t = await setup();
    const { agent } = await running(t);
    const listed = await t.alice<AgentList>("GET", "/v1/agents");
    expect(listed.body.items).toMatchObject([{ id: agent.agentId, name: "alice-agent", online: true, version: "test", providers: [{ name: "mem", kind: "memory" }] }]);
    const created = await t.alice<Environment>("POST", "/v1/environments", { name: "on-agent", provider: "mem" });
    expect(created.status).toBe(202);
    const viewed = await t.alice<Environment>("GET", "/v1/environments/on-agent");
    expect(viewed.body.provider).toBe("mem");
    expect(viewed.body.agent).toMatchObject({ id: agent.agentId, name: "alice-agent", online: true });
    await reach(t, "on-agent", "ready");
    expect((await t.alice<Environment>("POST", "/v1/environments/on-agent:pause")).status).toBe(202);
    await reach(t, "on-agent", "paused");
    expect((await t.alice<Environment>("POST", "/v1/environments/on-agent:resume")).status).toBe(202);
    await reach(t, "on-agent", "ready");
    expect((await t.alice("DELETE", "/v1/environments/on-agent")).status).toBeLessThan(300);
    await reach(t, "on-agent", "deleted");
  });

  it("never gives one owner's calls to another owner's agent", async () => {
    const t = await setup();
    const bob = await enrolled(t, "bob");
    await running(t, "alice");
    const bobPoll = raw(t, bob.credential);
    const created = await t.alice<Environment>("POST", "/v1/environments", { name: "alices", provider: "mem" });
    expect(created.status).toBe(202);
    const seen = await bobPoll<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 0 });
    expect(seen.body.calls).toEqual([]);
    // Bob cannot use Alice's agent's provider either.
    const refused = await t.bob("POST", "/v1/environments", { name: "bobs", provider: "mem" });
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it("refuses a second agent registering a provider name the first one has, naming it", async () => {
    const t = await setup();
    const { agent } = await running(t);
    const second = await enrolled(t, "alice", "second");
    const memory = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const registered = await raw(t, second.credential)<AgentRegistered>("POST", "/v1/agent/register", { version: "test", providers: [{ name: "mem", capabilities: await capabilities(memory) }] });
    expect(registered.status).toBe(409);
    expect(JSON.stringify(registered.body)).toContain(agent.agentId);
    // Under another name it is fine.
    const other = await raw(t, second.credential)("POST", "/v1/agent/register", { version: "test", providers: [{ name: "mem-two", capabilities: await capabilities(memory) }] });
    expect(other.status).toBe(200);
    // Nor may it take the name of the control plane's own provider, which it would hide from its owner.
    const shadow = await raw(t, second.credential)("POST", "/v1/agent/register", { version: "test", providers: [{ name: "local", capabilities: await capabilities(memory) }] });
    expect(shadow.status).toBe(409);
    expect(JSON.stringify(shadow.body)).toContain("provider local is the name of one of this control plane's own providers");
  });

  it("never dials an agent's gateway: a check reports it verified by the agent, and connects keep working (e4)", async () => {
    const t = await setup({ config: { agents: { ...AGENTS, offlineAfterSeconds: 60 } } });
    const { agent } = await running(t, "alice", { gateway: true });
    expect((await t.alice("POST", "/v1/environments", { name: "gw", provider: "mem" })).status).toBe(202);
    await reach(t, "gw", "ready");
    expect((await t.alice("POST", "/v1/environments/gw:connect", {})).status).toBe(200);
    const listed = (await t.alice<{ items: { id: string; agent?: { id: string }; verifiedAt?: string; lastError?: string }[] }>("GET", "/v1/gateways")).body.items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ agent: { id: agent.agentId, name: "alice-agent" } });
    expect(listed[0]!.verifiedAt).toBeDefined();
    const checked = await t.alice<{ agent?: unknown; lastError?: string }>("POST", `/v1/gateways/${listed[0]!.id}:check`);
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({ agent: { id: agent.agentId } });
    expect(checked.body.lastError).toBeUndefined();
    expect((await t.alice("POST", "/v1/environments/gw:connect", {})).status).toBe(200);
  });

  it("fails a user's call at once when the agent is offline, says so on the environment, and recovers when it returns", async () => {
    const t = await setup({ config: { agents: { ...AGENTS, offlineAfterSeconds: 2 } } });
    const { agent, state, credential, dir } = await running(t);
    expect((await t.alice<Environment>("POST", "/v1/environments", { name: "offline", provider: "mem" })).status).toBe(202);
    await reach(t, "offline", "ready");
    await agent.close();
    await Bun.sleep(2500);
    const view = await t.alice<Environment>("GET", "/v1/environments/offline");
    expect(view.body.agent).toMatchObject({ online: false });
    const started = Date.now();
    const refused = await t.alice("POST", "/v1/environments", { name: "offline-2", provider: "mem" });
    expect(refused.status).toBe(503);
    expect(JSON.stringify(refused.body)).toContain("is offline");
    expect(Date.now() - started).toBeLessThan(3000);
    const back = await startAgent({ controlPlane: t.url, state, credential, providers: { mem: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: AgentPolicy.parse({}), auditPath: join(dir, "audit.jsonl"), version: "test", logger: silentLogger });
    closers.push(() => back.close());
    expect((await t.alice<Environment>("POST", "/v1/environments", { name: "offline-3", provider: "mem" })).status).toBe(202);
    await reach(t, "offline-3", "ready");
    expect((await t.alice<Environment>("GET", "/v1/environments/offline")).body.agent).toMatchObject({ online: true });
  });

  it("refuses what the agent's policy forbids, and writes the refusal to its audit log", async () => {
    const t = await setup();
    const { dir } = await running(t, "alice", { policy: { deny: ["delete"] } });
    expect((await t.alice<Environment>("POST", "/v1/environments", { name: "kept", provider: "mem" })).status).toBe(202);
    await reach(t, "kept", "ready");
    const refused = await t.alice("DELETE", "/v1/environments/kept");
    expect(JSON.stringify(refused.body)).toContain("the agent's policy refuses delete");
    const lines = readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.some((line) => line.verb === "create" && line.outcome === "ok")).toBe(true);
    expect(lines.find((line) => line.outcome === "refused")).toMatchObject({ verb: "delete", provider: "mem", code: "policy_denied" });
    // What was asked stays out of the log: the spec, the request.
    expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).not.toContain("kept");
  });
});

describe("the agent call queue", () => {
  /** An agent registered by hand, so a test answers its calls itself. */
  async function manual(t: T) {
    const agent = await enrolled(t);
    const memory = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const as = raw(t, agent.credential);
    expect((await as("POST", "/v1/agent/register", { version: "test", providers: [{ name: "mem", capabilities: await capabilities(memory) }] })).status).toBe(200);
    return { ...agent, as, memory };
  }

  it("takes the first answer to a call and ignores the rest; an unknown call is not found", async () => {
    const t = await setup();
    const agent = await manual(t);
    const pending = t.alice<Environment>("POST", "/v1/environments", { name: "answered", provider: "mem" });
    let call: AgentPollResponse["calls"][number] | undefined;
    while (!call) call = (await agent.as<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 1 })).body.calls.find((c) => c.verb === "create");
    const response = await agent.memory.call("create", call.request as never);
    expect((await agent.as<{ accepted: boolean }>("POST", `/v1/agent/calls/${call.id}/result`, { response })).body).toEqual({ accepted: true });
    expect((await agent.as<{ accepted: boolean }>("POST", `/v1/agent/calls/${call.id}/result`, { error: { code: "internal", message: "late" } })).body).toEqual({ accepted: false });
    expect((await agent.as("POST", "/v1/agent/calls/call-nothing/result", { response: {} })).status).toBe(404);
    // Answer the rest (get, connect…) until the create returns.
    const answering = (async () => {
      for (let i = 0; i < 50; i++) {
        const { calls } = (await agent.as<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 0 })).body;
        for (const each of calls) await agent.as("POST", `/v1/agent/calls/${each.id}/result`, { response: await agent.memory.call(each.verb as never, each.request as never) });
      }
    })();
    expect((await pending).status).toBe(202);
    await answering;
  });

  it("keeps a call's own secrets out of the error the agent answers with, stored and returned", async () => {
    const t = await setup();
    const agent = await manual(t);
    const secret = "agent-call-secret-value-7d2f";
    const waiting = t.broker.agents.call(agent.agentId, "mem", "pause", { protocol: "islet/1", envId: "env-secret", secrets: { TOKEN: secret } }).catch((error: unknown) => error as Error);
    let call: AgentPollResponse["calls"][number] | undefined;
    while (!call) call = (await agent.as<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 1 })).body.calls.find((c) => c.verb === "pause");
    await agent.as("POST", `/v1/agent/calls/${call.id}/result`, { error: { code: "backend_unavailable", message: `the cloud refused ${secret}` } });
    expect(((await waiting) as Error).message).toBe("the cloud refused [redacted]");
    const stored = (await t.broker.store.db.query("select error from agent_calls where id = $1", [call.id])).rows[0]!;
    expect(JSON.stringify(stored.error)).not.toContain(secret);
  });

  it("gives a call whose lease lapsed to the next poll, and keeps a lease the agent says it is working on", async () => {
    const t = await setup();
    const agent = await manual(t);
    void t.alice("POST", "/v1/environments", { name: "leased", provider: "mem" }).catch(() => undefined);
    let first: AgentPollResponse["calls"][number] | undefined;
    while (!first) first = (await agent.as<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 1 })).body.calls[0];
    expect(first.attempt).toBe(1);
    // Working on it: the lease is extended, and the call is not handed out again.
    await Bun.sleep(1500);
    expect((await agent.as<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 1, working: [first.id] })).body.calls.map((c) => c.id)).not.toContain(first.id);
    // No longer said: once the lease lapses, the call comes back.
    await Bun.sleep(2200);
    let again: AgentPollResponse["calls"][number] | undefined;
    for (let i = 0; i < 5 && !again; i++) again = (await agent.as<AgentPollResponse>("POST", "/v1/agent/poll", { waitSeconds: 1 })).body.calls.find((c) => c.id === first.id);
    expect(again).toMatchObject({ id: first.id, attempt: 2 });
  }, 15_000);

  it("purges finished calls and their payloads after keepCallsHours", async () => {
    let clock = Date.now();
    const t = await setup({ now: () => clock, config: { agents: { ...AGENTS, keepCallsHours: 1 } } });
    await running(t);
    expect((await t.alice<Environment>("POST", "/v1/environments", { name: "purged", provider: "mem" })).status).toBe(202);
    const count = async () => Number((await t.broker.store.db.query<{ n: number }>("select count(*)::int as n from agent_calls")).rows[0]!.n);
    expect(await count()).toBeGreaterThan(0);
    expect((await t.broker.agents.tick()).purged).toBe(0);
    clock += 2 * 3600_000;
    const ticked = await t.broker.agents.tick();
    expect(ticked.purged).toBeGreaterThan(0);
    const left = await t.broker.store.db.query<{ state: string }>("select state from agent_calls where state in ('done', 'expired')");
    expect(left.rows).toEqual([]);
  });

  it("answers a call posted to another broker on the same database (a result to instance B finishes A's call)", async () => {
    const db = testDb();
    const dataDir = tempDir();
    const config = testConfig(dataDir, { agents: AGENTS });
    const options = { db, policy: testPolicy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger };
    const a = await startBroker(config, options);
    closers.push(a.close);
    const b = await startBroker(config, options);
    closers.push(b.close);
    const created = await api(a.url, TOKENS.alice)<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
    const state = new AgentState(join(tempDir(), "state"));
    // The agent talks to B only; the user to A only.
    const credential = await enroll({ controlPlane: b.url, token: created.body.token, version: "test" });
    const agent = await startAgent({ controlPlane: b.url, state, credential, providers: { mem: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: AgentPolicy.parse({}), auditPath: join(state.dir, "audit.jsonl"), version: "test", logger: silentLogger });
    closers.push(() => agent.close());
    const env = await api(a.url, TOKENS.alice)<Environment>("POST", "/v1/environments", { name: "across", provider: "mem" });
    expect(env.status).toBe(202);
    let seen: Environment | undefined;
    for (let i = 0; i < 200 && seen?.state !== "ready"; i++) seen = (await api(a.url, TOKENS.alice)<Environment>("GET", "/v1/environments/across")).body, await Bun.sleep(50);
    expect(seen).toMatchObject({ state: "ready", agent: { online: true } });
  });
});

describe("agent-only custody", () => {
  it("refuses broker.yaml providers at start", async () => {
    const dataDir = tempDir();
    await expect(
      startBroker(testConfig(dataDir, { agents: { custody: "agent-only" }, providers: { local: { cli: ["true"] } } }), { db: testDb(), policy: testPolicy(), templates: testTemplates(), reaper: false, logger: silentLogger }),
    ).rejects.toThrow(/agent-only/);
  });

  it("refuses provider and bucket credentials through the API, pointing at the agent", async () => {
    const dataDir = tempDir();
    const running = await startBroker(testConfig(dataDir, { agents: { ...AGENTS, custody: "agent-only" }, providers: {}, userProviders: { enabled: true } }), { db: testDb(), policy: testPolicy(), templates: testTemplates(), reaper: false, logger: silentLogger });
    closers.push(running.close);
    const alice = api(running.url, TOKENS.alice);
    const provider = await alice("POST", "/v1/providers", { name: "cloud", kind: "hetzner", token: "hcloud-secret-0123456789" });
    expect(provider.status).toBe(403);
    expect(provider.body.error?.message).toBe(AGENT_ONLY_CUSTODY);
    const store = await alice("POST", "/v1/stores", { name: "bucket", kind: "s3", endpoint: "https://s3.example.com", bucket: "snaps", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret-0123456789" });
    expect(store.status).toBe(403);
    expect(store.body.error?.message).toBe(AGENT_ONLY_CUSTODY);
    // An agent's providers are the way in: with one running, environments work, without any credential here.
    const created = await alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
    const state = new AgentState(join(tempDir(), "state"));
    const credential = await enroll({ controlPlane: running.url, token: created.body.token, version: "test" });
    const agent: RunningAgent = await startAgent({ controlPlane: running.url, state, credential, providers: { mem: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: AgentPolicy.parse({}), auditPath: join(state.dir, "audit.jsonl"), version: "test", logger: silentLogger });
    closers.push(() => agent.close());
    // No provider named: the only one there is, the agent's.
    const env = await alice<Environment>("POST", "/v1/environments", { name: "custody" });
    expect(env.status).toBe(202);
    expect(env.body.provider).toBe("mem");
    expect(existsSync(join(state.dir, "credential.json"))).toBe(false); // enroll() returns it; the CLI saves it
    const views = await alice<AgentView>("GET", `/v1/agents/${agent.agentId}`);
    expect(views.body.providers).toEqual([{ name: "mem", kind: "memory", regions: [] }]);
  });
});

describe("the agent's gateway learns revocations from its polls (review S7b)", () => {
  it("asks the control plane itself once at start, then only through the poll, and acts on what the poll brings", async () => {
    const t = await setup();
    const seen: { path: string; body?: string }[] = [];
    const counting = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      seen.push({ path: url.pathname, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
      return fetch(input, init);
    }) as typeof fetch;
    const { agent } = await running(t, "alice", { gateway: true, fetch: counting });
    expect((await t.alice("POST", "/v1/environments", { name: "rv", provider: "mem" })).status).toBe(202);
    await reach(t, "rv", "ready");
    const env = (await t.alice<Environment>("GET", "/v1/environments/rv")).body;
    const before = seen.length;
    // Past the gateway's own 10 s check, which a gateway fed by polls skips.
    await Bun.sleep(10_500);
    const window = seen.slice(before);
    const polls = window.filter((r) => r.path === "/v1/agent/poll");
    // Before: a revocation check every 10 s beside two polls a minute (6 of the 8 requests an idle agent made).
    expect(window.filter((r) => r.path === "/v1/internal/revocations")).toHaveLength(0);
    expect(seen.filter((r) => r.path === "/v1/internal/revocations")).toHaveLength(1);
    expect(polls.length).toBeGreaterThanOrEqual(2);
    expect(polls.every((r) => JSON.parse(r.body!).revocations !== undefined)).toBe(true);
    // A revocation made now reaches the gateway with the next poll's answer: its cursor moves past it.
    const cursor = agent.revocationCursor();
    await t.broker.store.addRevocations([{ envId: env.envId, user: "bob", scope: "all" }]);
    for (let i = 0; i < 60 && agent.revocationCursor() === cursor; i++) await Bun.sleep(100);
    expect(agent.revocationCursor()).not.toBe(cursor);
    const last = seen.filter((r) => r.path === "/v1/agent/poll").at(-1)!;
    expect(JSON.parse(last.body!).revocations.after).toBe(agent.revocationCursor());
  }, 30_000);
});
