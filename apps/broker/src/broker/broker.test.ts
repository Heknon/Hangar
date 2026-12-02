import { afterEach, describe, expect, it } from "bun:test";
import { decodeJwt } from "jose";
import type { ConnectResponse, Environment, HelloResponse, Spec, Template, VerbRequest } from "@hangar/protocol";
import { cliClient, inProcessClient, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, fakeRepoReader, principal, readAudit, readEvents, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS, type ApiBody, shareEnv } from "../testkit.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "https://gitlab.internal/acme/app.git";
const REPO_FILE = `// the repo's own config
{
  "postCreateCommand": "make setup",
  "customizations": { "hangar": { "template": "python", "agents": ["claude-code"] } },
}`;

type Items<T> = { items: T[] };

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(
  options: { provider?: ProviderClient; files?: Record<string, string>; limits?: { running: number; total: number }; now?: () => number; templates?: Map<string, Template> } = {},
) {
  const dataDir = tempDir();
  const provider = spyClient(options.provider ?? inProcessClient(memoryProvider({ readyAfterMs: 30 })));
  const repoReader = fakeRepoReader(options.files ?? { [REPO]: REPO_FILE });
  const broker = await startBroker(testConfig(dataDir), {
    db: testDb(),
    providers: { local: provider },
    repoReader,
    policy: testPolicy(options.limits),
    templates: options.templates ?? testTemplates(),
    eventPollMs: 20,
    reaper: false,
    ...(options.now ? { now: options.now } : {}),
  });
  running.push(broker);
  return { ...broker, dataDir, provider, repoReader, alice: api(broker.url, TOKENS.alice), bob: api(broker.url, TOKENS.bob), root: api(broker.url, TOKENS.root) };
}

async function lifecycle(provider?: ProviderClient) {
  const t = await setup(provider ? { provider } : {});
  const override: Spec = { customizations: { hangar: { mcp: { docs: { type: "http", url: "https://mcp.internal/docs" } } } } };
  expect((await t.alice("PUT", "/v1/me/overrides", override)).status).toBe(200);
  expect((await t.alice("PUT", "/v1/me/credentials/gitlab", { value: "glpat-secret" })).status).toBe(200);
  expect((await t.alice("PUT", "/v1/me/credentials/gitlab.internal", { value: "git-token" })).status).toBe(200);
  expect((await t.alice<Items<{ name: string }>>("GET", "/v1/me/credentials")).body).toEqual({ items: [{ name: "gitlab" }, { name: "gitlab.internal" }] });

  const created = await t.alice<Environment>("POST", "/v1/environments", { requestId: "r1", repo: { url: REPO, ref: "main" }, runtimes: ["echo"] });
  expect(created.status).toBe(202);
  const env = created.body;
  expect(env).toMatchObject({ owner: "alice", provider: "local", template: "python", runtimes: [{ name: "control" }, { name: "echo" }] });
  expect(t.repoReader.credentials).toEqual(["git-token"]);

  const createCall = t.provider.calls.find((c) => c.verb === "create")!.request as VerbRequest<"create">;
  expect(createCall.secrets).toEqual({ "gitlab-token": "glpat-secret", "hangar-git": "git-token" });
  expect(createCall.git).toEqual({ username: "oauth2", secret: "hangar-git" });
  expect(createCall.assertion).toEqual({ issuer: t.broker.issuer, jwksUrl: t.broker.jwksUrl, keys: t.broker.signer.jwks.keys });
  // Every environment gets the control runtime, first; its record keeps what was asked for.
  expect(createCall.runtimes?.[0]).toEqual({ name: "control" });
  const hangar = createCall.spec.customizations!.hangar!;
  expect(createCall.spec.image).toBe("registry.internal/python:3.12");
  expect(createCall.spec.postCreateCommand).toEqual({ "1-template": "uv sync", "2-repo": "make setup" });
  expect(hangar).toMatchObject({ repo: { url: REPO, ref: "main" }, network: "restricted", agents: ["claude-code"], template: "python" });
  expect(Object.keys(hangar.mcp ?? {})).toEqual(["docs"]);
  expect(createCall.specHash).toBe(env.specHash);

  const again = await t.alice<Environment>("POST", "/v1/environments", { requestId: "r1", repo: { url: REPO } });
  expect(again.body.envId).toBe(env.envId);

  const events = await readEvents(`${t.url}/v1/environments/${env.envId}/events`, TOKENS.alice, (e) => e.state === "ready");
  expect(events.at(-1)!.state).toBe("ready");
  const detail = await t.alice<Environment & { spec: Spec }>("GET", `/v1/environments/${env.envId}`);
  expect(detail.body.spec.image).toBe("registry.internal/python:3.12");

  const connected = await t.alice<ConnectResponse>("POST", `/v1/environments/${env.envId}:connect`);
  expect(connected.status).toBe(200);
  const endpoint = connected.body.endpoints[0]!;
  expect(endpoint).toMatchObject({ runtime: "echo", kind: "ws", url: `wss://envs.test/e/${env.envId}/echo/` });
  const claims = decodeJwt(endpoint.kind === "ws" ? endpoint.token! : "");
  expect(claims).toMatchObject({ iss: "https://hangar.test", aud: env.envId, sub: "alice", runtime: "echo" });
  expect(claims.upstream).toMatch(/^ws:\/\//);
  expect(claims.exp! - claims.iat!).toBe(15 * 60);

  expect((await t.alice<Environment>("POST", `/v1/environments/${env.envId}:pause`)).status).toBe(202);
  await readEvents(`${t.url}/v1/environments/${env.envId}/events`, TOKENS.alice, (e) => e.state === "paused");
  expect((await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`)).status).toBe(202);
  const startCall = t.provider.calls.find((c) => c.verb === "resume")!.request as VerbRequest<"resume">;
  expect(startCall.secrets).toEqual({ "gitlab-token": "glpat-secret", "hangar-git": "git-token" });
  await readEvents(`${t.url}/v1/environments/${env.envId}/events`, TOKENS.alice, (e) => e.state === "ready");

  const deleted = await t.alice<Environment>("DELETE", `/v1/environments/${env.envId}`);
  expect(deleted.body.state).toBe("deleted");
  expect((await t.alice("GET", `/v1/environments/${env.envId}`)).status).toBe(404);
  expect((await t.alice<Items<Environment>>("GET", "/v1/environments")).body.items).toEqual([]);

  const audit = readAudit(t.dataDir).filter((e) => e.envId === env.envId);
  expect(audit.map((e) => `${e.action}:${e.result}`)).toEqual(["create:ok", "connect:ok", "pause:ok", "resume:ok", "delete:ok"]);
  expect(audit.every((e) => e.user === "alice" && e.specHash === env.specHash)).toBe(true);
}

describe("broker over HTTP", () => {
  it("runs the full lifecycle against the in-process memory provider", () => lifecycle());

  it("runs the full lifecycle against the memory provider CLI", () =>
    lifecycle(
      cliClient([process.execPath, fileURLToPath(new URL("../../../cli/src/bin.ts", import.meta.url)), "provider", "serve", "memory"], {
        env: { ...process.env, HANGAR_MEMORY_STATE: join(tempDir(), "memory.json") },
      }),
    ));

  it("streams status for all of the caller's environments on one connection", async () => {
    const t = await setup({ limits: { running: 5, total: 5 } });
    const { body: one } = await t.alice<Environment>("POST", "/v1/environments", {});
    const { body: two } = await t.alice<Environment>("POST", "/v1/environments", {});
    await t.bob("POST", "/v1/environments", {});
    const ready = new Set<string>();
    const events = await readEvents(`${t.url}/v1/environments/events`, TOKENS.alice, (e) => {
      if (e.state === "ready") ready.add(e.envId);
      return ready.size === 2;
    });
    expect(new Set(events.map((e) => e.envId))).toEqual(new Set([one.envId, two.envId]));
    const deleted = readEvents(`${t.url}/v1/environments/events`, TOKENS.alice, (e) => e.envId === one.envId && e.state === "deleted");
    await new Promise((r) => setTimeout(r, 50));
    await t.alice("DELETE", `/v1/environments/${one.envId}`);
    expect((await deleted).at(-1)).toMatchObject({ envId: one.envId, state: "deleted" });
  });

  it("also listens where asked, skipping an address this machine does not have", async () => {
    const broker = await startBroker(testConfig(tempDir(), { alsoListen: [{ host: "127.0.0.2" }, { host: "192.0.2.1" }] }), {
      db: testDb(),
      providers: { local: inProcessClient(memoryProvider({})) },
      repoReader: fakeRepoReader({}),
      policy: testPolicy(),
      templates: testTemplates(),
      reaper: false,
    });
    running.push(broker);
    const port = new URL(broker.url).port;
    expect((await fetch(`http://127.0.0.2:${port}/.well-known/hangar`)).status).toBe(200);
  });

  it("answers CORS preflights so browser harnesses can call the API", async () => {
    const t = await setup();
    const preflight = await fetch(`${t.url}/v1/environments`, {
      method: "OPTIONS",
      headers: { origin: "https://app.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type, traceparent, b3" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    // Harnesses add tracing headers (T3 Code's client sends traceparent); the preflight allows what is asked.
    const traced = await fetch(`${t.url}/.well-known/hangar`, {
      method: "OPTIONS",
      headers: { origin: "https://app.example", "access-control-request-method": "GET", "access-control-request-headers": "traceparent, b3" },
    });
    expect(traced.headers.get("access-control-allow-headers")).toBe("traceparent, b3");
    const list = await fetch(`${t.url}/v1/environments`, { headers: { origin: "https://app.example", authorization: "Bearer nope-nope-nope-nope" } });
    expect(list.status).toBe(401);
    expect(list.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("serves discovery, JWKS, hello and templates", async () => {
    const t = await setup();
    const wellKnown = await api(t.url, undefined)("GET", "/.well-known/hangar");
    expect(wellKnown.body).toMatchObject({ name: "hangar", instanceName: "test", protocols: ["hangar/1"], auth: { kind: "token" } });
    const jwks = await api(t.url, undefined)<{ keys: { kty: string; kid: string; d?: string }[] }>("GET", "/.well-known/jwks.json");
    expect(jwks.body.keys[0]).toMatchObject({ kty: "EC", alg: "ES256" });
    expect(jwks.body.keys[0]!.d).toBeUndefined();

    const hello = await t.alice<HelloResponse>("POST", "/v1/hello", { client: { name: "t", version: "1" }, protocols: ["hangar/1"], runtimes: ["t3-server@>=0.0.40", "nope"] });
    expect(hello.body).toEqual({
      protocol: "hangar/1",
      user: { id: "alice" },
      quotas: { running: 2, total: 3, used: { running: 0, total: 0 } },
      runtimes: [{ name: "t3-server", version: "0.1.13", kind: "ws", description: "T3 Code's server: connect from the T3 Code app.", requires: ["agents"] }],
    });
    const bad = await t.alice("POST", "/v1/hello", { client: { name: "t", version: "1" }, protocols: ["hangar/2"] });
    expect([bad.status, bad.body.error?.code]).toEqual([400, "unsupported_protocol"]);

    const templates = await t.alice<Items<Template>>("GET", "/v1/templates");
    expect(templates.body.items.map((x) => x.name)).toEqual(["default", "python"]);

    expect((await t.alice("GET", "/v1/secrets")).body).toEqual({ items: [{ name: "gitlab-token", from: "user" }] });
    expect((await t.alice("GET", "/v1/network-profiles")).body).toEqual({ items: [{ name: "restricted", default: true }, { name: "open", default: false }] });
    expect((await t.alice("GET", "/v1/storage-volumes")).body).toEqual({ items: [{ name: "user-home", scope: "user", access: "exclusive", size: "5gb" }] });
    expect((await t.bob<Items<{ name: string }>>("GET", "/v1/storage-volumes")).body.items.map((v) => v.name)).toEqual(["user-home", "bob-only"]);
  });

  it("rejects missing and invalid credentials", async () => {
    const t = await setup();
    const none = await api(t.url, undefined)("GET", "/v1/environments");
    expect([none.status, none.body.error?.code]).toEqual([401, "unauthorized"]);
    const wrong = await api(t.url, "not-a-real-token-at-all")("GET", "/v1/environments");
    expect(wrong.status).toBe(401);
    const activity = await api(t.url, "wrong-gateway-secret")("POST", "/v1/internal/activity", { envIds: [] });
    expect(activity.status).toBe(401);
  });

  it("hides environments from other users unless shared, and lets admins see all", async () => {
    const t = await setup();
    const { body: env } = await t.alice<Environment>("POST", "/v1/environments", {});
    const { body: shared } = await t.alice<Environment>("POST", "/v1/environments", {});
    await shareEnv(t.broker.store, shared.envId, ["carol", "bob"]);

    for (const [method, path] of [
      ["GET", `/v1/environments/${env.envId}`],
      ["POST", `/v1/environments/${env.envId}:connect`],
      ["POST", `/v1/environments/${env.envId}:pause`],
      ["DELETE", `/v1/environments/${env.envId}`],
    ] as const) {
      const response = await t.bob(method, path);
      expect([response.status, response.body.error?.code]).toEqual([404, "not_found"]);
    }
    expect((await t.bob<Items<Environment>>("GET", "/v1/environments")).body.items.map((e) => e.envId)).toEqual([shared.envId]);
    expect((await t.bob("GET", `/v1/environments/${shared.envId}`)).status).toBe(200);
    expect((await t.bob<Items<Environment>>("GET", "/v1/environments?all=1")).body.items).toHaveLength(1);
    expect((await t.root<Items<Environment>>("GET", "/v1/environments?all=1")).body.items).toHaveLength(2);
    expect((await t.root("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
    expect(readAudit(t.dataDir).find((e) => e.user === "bob" && e.action === "pause")).toMatchObject({ envId: env.envId, result: "not_found" });
  });

  it("surfaces locked_field, policy_denied, forbidden overrides and quota_exceeded with their HTTP status", async () => {
    const locked = `{ "customizations": { "hangar": { "template": "python", "network": "open" } } }`;
    const t = await setup({ files: { [REPO]: locked }, limits: { running: 1, total: 2 } });

    const lockedRes = await t.alice("POST", "/v1/environments", { repo: { url: REPO } });
    expect([lockedRes.status, lockedRes.body.error?.code, lockedRes.body.error?.path]).toEqual([400, "locked_field", "customizations.hangar.network"]);

    const denied = await t.alice("POST", "/v1/environments", { spec: { image: "docker.io/evil:latest" } });
    expect([denied.status, denied.body.error?.code, denied.body.error?.path]).toEqual([403, "policy_denied", "image"]);

    const badOverride = await t.alice("PUT", "/v1/me/overrides", { image: "registry.internal/other:1" });
    expect([badOverride.status, badOverride.body.error?.code]).toEqual([403, "forbidden"]);
    const invalid = await t.alice("PUT", "/v1/me/overrides", { customizations: { hangar: { bogus: true } } });
    expect([invalid.status, invalid.body.error?.code]).toEqual([400, "invalid_spec"]);

    const missingSecret = await t.alice("POST", "/v1/environments", { template: "python" });
    expect([missingSecret.status, missingSecret.body.error?.code]).toEqual([403, "forbidden"]);

    const first = await t.alice<Environment>("POST", "/v1/environments", {});
    expect(first.status).toBe(202);
    const overRunning = await t.alice("POST", "/v1/environments", {});
    expect([overRunning.status, overRunning.body.error?.code, overRunning.body.error?.retryable]).toEqual([429, "quota_exceeded", false]);

    await t.alice("POST", `/v1/environments/${first.body.envId}:pause`);
    await readEvents(`${t.url}/v1/environments/${first.body.envId}/events`, TOKENS.alice, (e) => e.state === "paused");
    expect((await t.alice("POST", "/v1/environments", {})).status).toBe(202);
    const overTotal = await t.alice("POST", "/v1/environments", {});
    expect([overTotal.status, overTotal.body.error?.code]).toEqual([429, "quota_exceeded"]);

    const results = readAudit(t.dataDir).filter((e) => e.action === "create").map((e) => e.result);
    expect(results).toEqual(["locked_field", "policy_denied", "forbidden", "ok", "quota_exceeded", "ok", "quota_exceeded"]);
  });

  it("returns host-routed connect URLs when gatewayHostSuffix is set", async () => {
    const dataDir = tempDir();
    const broker = await startBroker(testConfig(dataDir, { gatewayUrl: "wss://envs.test:8443", gatewayHostSuffix: "envs.test" }), {
    db: testDb(),
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
      templates: testTemplates(),
      policy: testPolicy(),
      reaper: false,
    });
    running.push(broker);
    const alice = api(broker.url, TOKENS.alice);
    const { body: env } = await alice<Environment>("POST", "/v1/environments", { runtimes: ["echo"] });
    const { body } = await alice<ConnectResponse>("POST", `/v1/environments/${env.envId}:connect`);
    expect(body.endpoints[0]).toMatchObject({ url: `wss://${env.envId}--echo.envs.test:8443/` });
    expect(broker.broker.issuer).toBe("https://hangar.test");
    expect(broker.broker.jwksUrl).toBe("https://hangar.test/.well-known/jwks.json");
  });

  it("hands environments the JWKS on the broker URL they reach, keeping the public issuer", async () => {
    const broker = await startBroker(testConfig(tempDir(), { environmentBrokerUrl: "http://172.17.0.1:8080/" }), {
      db: testDb(),
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
      templates: testTemplates(),
      policy: testPolicy(),
      reaper: false,
    });
    running.push(broker);
    expect(broker.broker.issuer).toBe("https://hangar.test");
    expect(broker.broker.jwksUrl).toBe("http://172.17.0.1:8080/.well-known/jwks.json");
  });

  it("reaps idle environments, and gateway activity keeps them alive", async () => {
    let clock = Date.now();
    const t = await setup({ now: () => clock, limits: { running: 5, total: 5 } });
    const { body: idle } = await t.alice<Environment>("POST", "/v1/environments", {});
    const { body: busy } = await t.alice<Environment>("POST", "/v1/environments", {});
    const { body: forever } = await t.alice<Environment>("POST", "/v1/environments", { spec: { customizations: { hangar: { lifecycle: { idleTimeout: "7d" } } } } });

    clock += 50 * 60_000;
    const activity = await api(t.url, "gateway-secret-0123456789")<ApiBody>("POST", "/v1/internal/activity", { envIds: [busy.envId] });
    expect(activity.status).toBe(200);
    clock += 20 * 60_000;

    expect(await t.broker.reap()).toEqual([idle.envId]);
    expect((await t.broker.store.getEnv(busy.envId))!.lastActiveAt).toBe(new Date(clock - 20 * 60_000).toISOString());
    expect((await t.broker.store.getEnv(forever.envId))!.state).not.toBe("pausing");
    expect(readAudit(t.dataDir).at(-1)).toMatchObject({ user: "system", action: "pause", envId: idle.envId, result: "ok" });
    expect(await t.broker.reap()).toEqual([]);
  });

  /** A memory provider whose status can report a busy runtime, or fail as an unreachable backend would. */
  function reaperProvider() {
    const memory = memoryProvider({ readyAfterMs: 0 });
    const inner = inProcessClient(memory);
    const control = { down: false };
    const client: ProviderClient = {
      description: inner.description,
      call: (verb, request) => (control.down && verb === "status" ? Promise.reject(new Error("connect ECONNREFUSED")) : inner.call(verb, request)),
    };
    return { memory, client, control };
  }

  it("asks the provider before an idle stop: recent busy activity keeps the environment, old activity does not, no answer skips", async () => {
    let clock = Date.now();
    const { memory, client, control } = reaperProvider();
    const t = await setup({ provider: client, now: () => clock, limits: { running: 5, total: 5 } });
    const { body: busy } = await t.alice<Environment>("POST", "/v1/environments", {});
    const { body: quiet } = await t.alice<Environment>("POST", "/v1/environments", {});

    clock += 50 * 60_000;
    memory.setLastActiveAt(busy.envId, new Date(clock).toISOString());
    memory.setLastActiveAt(quiet.envId, new Date(clock - 55 * 60_000).toISOString());
    clock += 20 * 60_000;
    const statusCalls = () => t.provider.calls.filter((c) => c.verb === "status").length;
    const before = statusCalls();
    expect(await t.broker.reap()).toEqual([quiet.envId]);
    expect(statusCalls() - before).toBe(2);
    expect((await t.broker.store.getEnv(busy.envId))!.lastActiveAt).toBe(new Date(clock - 20 * 60_000).toISOString());

    clock += 60 * 60_000;
    control.down = true;
    expect(await t.broker.reap()).toEqual([]);
    expect((await t.broker.store.getEnv(busy.envId))!.state).not.toMatch(/^paus/);
    control.down = false;
    expect(await t.broker.reap()).toEqual([busy.envId]);
  });

  it("deletes environments inactive past their ttl, counting busy activity, and never when the provider is unreachable", async () => {
    let clock = Date.now();
    const { memory, client } = reaperProvider();
    const t = await setup({ provider: client, now: () => clock, limits: { running: 5, total: 5 } });
    const lifecycle = { idleTimeout: "2h", ttl: "14d" };
    const create = async () => (await t.alice<Environment>("POST", "/v1/environments", { spec: { customizations: { hangar: { lifecycle } } } })).body;
    const [gone, used, unreachable] = [await create(), await create(), await create()];
    expect((await t.broker.store.getEnv(gone.envId))!.ttl).toBe("14d");

    clock += 3 * 60 * 60_000;
    expect((await t.broker.reap()).sort()).toEqual([gone.envId, used.envId, unreachable.envId].sort());
    expect((await t.broker.store.getEnv(gone.envId))!.state).toMatch(/^paus/);

    clock += 14 * 24 * 60 * 60_000 - 3 * 60 * 60_000 + 60_000;
    // `used` restarted a day ago and ran an agent turn: the start is its last activity.
    await t.broker.resume(principal("alice"), used.envId, {});
    memory.setLastActiveAt(used.envId, new Date(clock).toISOString());
    const reaped = await (async () => {
      const inner = client.call;
      client.call = (verb, request) =>
        verb === "status" && (request as { envId: string }).envId === unreachable.envId ? Promise.reject(new Error("timeout")) : inner(verb, request);
      try {
        return await t.broker.reap();
      } finally {
        client.call = inner;
      }
    })();
    expect(reaped).toEqual([gone.envId]);
    expect((await t.broker.store.getEnv(gone.envId))!.state).toBe("deleted");
    expect(t.provider.calls.filter((c) => c.verb === "delete").map((c) => c.request)).toEqual([{ envId: gone.envId }]);
    expect(readAudit(t.dataDir).find((e) => e.action === "reap.ttl")).toMatchObject({ user: "system", envId: gone.envId, result: "ok" });
    expect((await t.broker.store.getEnv(unreachable.envId))!.state).not.toBe("deleted");
    expect((await t.broker.store.getEnv(used.envId))!.state).not.toBe("deleted");
  });
});
