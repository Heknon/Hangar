import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "bun:test";
import type { Environment, PauseDescriptor } from "@islet/protocol";
import { loadConfig, saveConfig } from "../config.ts";
import { cli, environment, sendError, sendJson, serve, tempDir, type RecordedRequest } from "../test-helpers.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

let jti = 0;
const fakeJwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ ...claims, jti: ++jti })).toString("base64url")}.sig`;

const PARK: PauseDescriptor = { level: "park", default: true, label: "Park", billing: "storage", survives: "disk", resumeSeconds: { typical: 20 }, notes: [] };

interface FakeBrokerOptions {
  tokens?: string[];
  auth?: { kind: "token" | "oidc"; issuer?: string; clientId?: string };
  /** States the events stream walks through after create, resume and pause. */
  script?: (env: Environment) => Partial<Environment>[];
  /** Close the SSE stream after this many events (forces the CLI to poll and reconnect). */
  closeAfter?: number;
}

/** A broker that answers like the real one: the routes the CLI calls, environments by envId or name, SSE events. */
async function fakeBroker(options: FakeBrokerOptions = {}) {
  const tokens = new Set(options.tokens ?? ["good-token"]);
  const envs = new Map<string, Environment>();
  const deleted = new Map<string, Environment>();
  const snapshots = new Map<string, { id: string; envId: string; owner: string; createdAt: string; size: number; reason: string; name?: string; kind?: string }[]>();
  const pending = new Map<string, Partial<Environment>[]>();
  const apiTokens: { id: string; name: string; createdAt: string; expiresAt?: string }[] = [];
  let overrides: unknown = {};
  const credentials = new Map<string, string>();
  let counter = 0;
  const script =
    options.script ??
    ((env: Environment) =>
      env.state === "pausing"
        ? [{ state: "paused", pause: { level: "park", label: "Park", billing: "storage", survives: "disk", resumeSeconds: { typical: 20 }, notes: [], since: "2026-01-01T00:00:00Z" } }]
        : [{ state: "provisioning", phase: "image" }, { state: "bootstrapping", phase: "runtimes" }, { state: "ready" }]);

  const sse = async (_req: RecordedRequest, res: ServerResponse, envId: string) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let sent = 0;
    const send = (env: Environment) => {
      res.write(`: comment\nevent: status\ndata: ${JSON.stringify(env)}\n\n`);
      sent++;
    };
    send(envs.get(envId)!);
    const queue = pending.get(envId) ?? [];
    while (queue.length && !(options.closeAfter !== undefined && sent >= options.closeAfter)) {
      await new Promise((r) => setTimeout(r, 10));
      const next = { ...envs.get(envId)!, phase: undefined, ...queue.shift() } as Environment;
      envs.set(envId, next);
      send(next);
    }
    if (options.closeAfter !== undefined) res.end();
  };

  const server = await serve(async (req, res) => {
    if (req.path === "/.well-known/islet") {
      return sendJson(res, 200, { name: "islet", instanceName: "test broker", protocols: ["islet/1"], apiBase: "/v1", auth: options.auth ?? { kind: "token" } });
    }
    if (req.path === "/v1/auth/login" && req.method === "POST") {
      const { username, password } = req.body as { username: string; password: string };
      if (username !== "alice" || password !== "s3cret") return sendError(res, 401, "unauthorized", "invalid username or password");
      tokens.add("isls_session");
      return sendJson(res, 200, { token: "isls_session", expiresAt: "2099-01-01T00:00:00.000Z", user: { id: "alice", admin: false, via: "session" } });
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !tokens.has(token)) return sendError(res, 401, "unauthorized", "invalid token");
    if (req.path === "/v1/hello" && req.method === "POST") {
      return sendJson(res, 200, {
        protocol: "islet/1",
        user: { id: "alice", name: "Alice" },
        quotas: { running: 4, total: 20, used: { running: 1, total: 2 } },
        runtimes: [{ name: "t3-server", version: "0.0.40", kind: "ws" }, { name: "sshd", version: "0.1.0", kind: "ssh" }],
      });
    }
    if (req.path === "/v1/me") return sendJson(res, 200, { id: "alice", name: "Alice", admin: false, via: "static-token" });
    if (req.path === "/v1/me/tokens") {
      if (req.method === "POST") {
        const body = req.body as { name: string; expiresInDays?: number };
        const created = { id: `tok_${apiTokens.length + 1}`, name: body.name, createdAt: "2026-01-01T00:00:00Z", ...(body.expiresInDays ? { expiresAt: "2026-01-08T00:00:00Z" } : {}) };
        apiTokens.push(created);
        return sendJson(res, 201, { ...created, token: "islt_secret_value" });
      }
      return sendJson(res, 200, { items: apiTokens });
    }
    const tokenRoute = /^\/v1\/me\/tokens\/(.+)$/.exec(req.path);
    if (tokenRoute && req.method === "DELETE") {
      const at = apiTokens.findIndex((t) => t.id === tokenRoute[1]);
      if (at === -1) return sendError(res, 404, "not_found", `no token ${tokenRoute[1]}`);
      apiTokens.splice(at, 1);
      return sendJson(res, 200, {});
    }
    if (req.path === "/v1/templates" && req.method === "GET") {
      return sendJson(res, 200, { items: [{ name: "default", description: "Base image", scope: "shared", ref: "default", tags: [], uses: 0, source: '// base\n{ "image": "alpine:3.20" }' }, { name: "go", scope: "user", ref: "alice/go", tags: [], uses: 0, source: '{ "image": "golang:1.23" }' }] });
    }
    if (req.path === "/v1/templates" && req.method === "POST") return sendJson(res, 201, { ...(req.body as object), scope: "user", ref: `alice/${(req.body as { name: string }).name}`, tags: [], uses: 0 });
    if (req.path === "/v1/templates/default") return sendJson(res, 200, { name: "default", scope: "shared", ref: "default", tags: [], uses: 0, source: '// base\n{ "image": "alpine:3.20" }' });
    if (req.path.startsWith("/v1/templates/")) return sendError(res, 404, "not_found", `no template ${decodeURIComponent(req.path.slice(14))}`);
    if (req.path === "/v1/specs:check") {
      const body = req.body as { template?: string };
      if (body.template === "locked") return sendJson(res, 200, { ok: false, error: { code: "locked_field", message: "customizations.islet.network is locked by template locked", path: "customizations.islet.network" }, notes: [], providers: [] });
      return sendJson(res, 200, {
        ok: true,
        resolved: { image: "alpine:3.20" },
        specHash: "sha256:abc",
        notes: [],
        providers: [
          { provider: "docker", scope: "shared", ok: true, unsupported: [] },
          { provider: "boat", scope: "shared", ok: false, unsupported: [{ field: "image", reason: "boat runs its own image only" }, { field: "arch", reason: "amd64 only" }] },
        ],
      });
    }
    if (req.path === "/v1/me/overrides") {
      if (req.method === "PUT") overrides = req.body;
      if (req.method === "DELETE") overrides = {};
      return req.method === "DELETE" ? res.writeHead(204).end() : sendJson(res, 200, overrides);
    }
    if (req.path === "/v1/me/credentials") return sendJson(res, 200, { items: [...credentials.keys()].map((name) => ({ name, updatedAt: "2026-01-01T00:00:00Z" })) });
    const cred = /^\/v1\/me\/credentials\/([^/]+)$/.exec(req.path);
    if (cred) {
      if (req.method === "PUT") credentials.set(decodeURIComponent(cred[1]!), (req.body as { value: string }).value);
      else credentials.delete(decodeURIComponent(cred[1]!));
      return res.writeHead(204).end();
    }
    const own = { name: "mine", kind: "kubernetes", scope: "user", environments: 0 };
    if (req.path === "/v1/providers") return sendJson(res, 200, { items: [{ name: "docker", kind: "operator", scope: "shared", environments: 1 }, own] });
    if (req.path === "/v1/providers/mine:test") return sendJson(res, 200, { ok: true, testedAt: "2026-01-01T00:00:00Z", checks: [{ name: "reach", ok: true, message: "reached the API server" }] });
    if (req.path === "/v1/providers/mine") return sendJson(res, 200, req.method === "DELETE" ? {} : own);
    if (req.path === "/v1/providers/docker") return sendJson(res, 200, { name: "docker", kind: "operator", scope: "shared", environments: 1 });
    if (req.path === "/v1/providers/docker:check") {
      const reason = "no VolumeSnapshot API on this cluster: the external-snapshotter CRDs (snapshot.storage.k8s.io) are not installed";
      return sendJson(res, 200, { probe: { checkedAt: "2026-01-01T00:00:00Z", scope: { namespace: "islet" }, results: { "fork.volume-clone": { available: true }, "fork.volume-snapshot": { available: false, reason } } } });
    }
    const snapshotRoute = /^\/v1\/snapshots\/([^/]+)$/.exec(req.path);
    if (snapshotRoute && req.method === "DELETE") {
      for (const [envId, list] of snapshots) snapshots.set(envId, list.filter((s) => s.id !== snapshotRoute[1]));
      return sendJson(res, 200, {});
    }
    if (req.path === "/v1/environments" && req.method === "POST") {
      const body = req.body as { name?: string; template?: string; labels: Record<string, string>; runtimes: (string | { name: string })[]; spec?: { image?: string; hostRequirements?: Record<string, unknown> }; provider?: string };
      if (body.spec?.image === "evil:1") return sendError(res, 403, "policy_denied", "image evil:1 is not allowed by policy", "image");
      if (body.provider === "down") return sendError(res, 503, "backend_unavailable", "provider down is not answering");
      if (body.name && [...envs.values()].some((e) => e.name === body.name)) return sendError(res, 409, "conflict", `you already have an environment named ${body.name}`, "name");
      const env = environment(`env-${++counter}`, {
        labels: body.labels,
        runtimes: body.runtimes.map((r) => (typeof r === "string" ? { name: r } : r)),
        template: body.template ?? "default",
        pauseLevels: [PARK],
        ...(body.name ? { name: body.name } : { name: `brisk-otter-${counter}` }),
      });
      Object.assign(env, { spec: { image: "alpine:3.20", hostRequirements: { cpus: 2, memory: "4gb", ...body.spec?.hostRequirements } } });
      envs.set(env.envId, env);
      pending.set(env.envId, script(env));
      return sendJson(res, 201, env);
    }
    if (req.path === "/v1/environments") {
      const all = [...envs.values()].filter((e) => !req.query.get("state") || req.query.get("state")!.split(",").includes(e.state));
      const start = Number(req.query.get("cursor") ?? 0);
      const limit = Number(req.query.get("limit") ?? 50);
      const end = start + limit;
      return sendJson(res, 200, { items: all.slice(start, end), ...(end < all.length ? { nextCursor: String(end) } : {}) });
    }
    if (req.path === "/v1/environments:resumable") {
      return sendJson(res, 200, { items: [...deleted.values()].filter((e) => snapshots.get(e.envId)?.length).map((e) => ({ environment: e, latest: snapshots.get(e.envId)![0], snapshots: snapshots.get(e.envId)!.length })) });
    }
    const match = /^\/v1\/environments\/([^/:]+)(?::(\w+))?(\/events|\/snapshots)?$/.exec(req.path);
    const ref = match ? decodeURIComponent(match[1]!) : "";
    // An {id} is an envId or a name, as on the broker; resume also finds a deleted one.
    const live = envs.get(ref) ?? [...envs.values()].find((e) => e.name === ref);
    const gone = !live && match?.[2] === "resume" ? (deleted.get(ref) ?? [...deleted.values()].find((e) => e.name === ref)) : undefined;
    const env = live ?? gone;
    if (!match || !env) return sendError(res, 404, "not_found", `environment ${ref} not found`);
    const [, , action, sub] = match as unknown as [string, string, string | undefined, string | undefined];
    const envId = env.envId;
    if (sub === "/events") return sse(req, res, envId);
    if (sub === "/snapshots" && req.method === "POST") {
      const body = req.body as { name: string; kind: string };
      if (body.kind === "disk") return sendError(res, 501, "unsupported", `${env.name} cannot take a disk snapshot: its provider does not take disk snapshots. A light snapshot keeps the workspace and agent history: islet snapshot save ${env.name} ${body.name}`, "kind");
      const saved = { id: `snap-${(snapshots.get(envId)?.length ?? 0) + 1}`, envId, owner: "alice", createdAt: new Date().toISOString(), size: 1_200_000, reason: "manual", name: body.name, kind: "light", store: "filesystem" };
      snapshots.set(envId, [saved, ...(snapshots.get(envId) ?? [])]);
      return sendJson(res, 201, saved);
    }
    if (sub === "/snapshots") return sendJson(res, 200, { items: snapshots.get(envId) ?? [] });
    if (action === "fork") {
      const body = req.body as { name: string; dryRun?: boolean; snapshot?: string; personal?: boolean };
      const org = body.personal ? undefined : env.org;
      const plan = { name: body.name, method: "light", fidelity: "workspace", skipped: [{ method: "volume-clone", reason: "storage class local-path uses provisioner rancher.io/local-path, which is not a CSI driver; cloning a disk needs one" }], notes: ["A light fork has the repository's files, uncommitted work included, and the paths the runtimes and agents keep."], ...(org ? { org } : {}) };
      if (body.dryRun) return sendJson(res, 200, plan);
      const forked = environment(`env-${++counter}`, { name: body.name, template: env.template, pauseLevels: [PARK] });
      envs.set(forked.envId, forked);
      pending.set(forked.envId, script(forked));
      return sendJson(res, 202, { ...plan, envId: forked.envId, environment: forked });
    }
    if (action === "restore") {
      const next = { ...env, state: "pending", phase: undefined } as Environment;
      envs.set(envId, next);
      pending.set(envId, script(next));
      return sendJson(res, 202, next);
    }
    if (gone) {
      const back = environment(`env-${++counter}`, { name: gone.name, template: gone.template, pauseLevels: [PARK] });
      deleted.delete(gone.envId);
      envs.set(back.envId, back);
      pending.set(back.envId, script(back));
      return sendJson(res, 202, back);
    }
    if (action === "resume" || action === "pause") {
      const next = { ...env, state: action === "resume" ? "pending" : "pausing", phase: undefined } as Environment;
      envs.set(envId, next);
      pending.set(envId, script(next));
      return sendJson(res, 202, next);
    }
    if (action === "connect") {
      return sendJson(res, 200, {
        endpoints: [
          { runtime: "sshd", kind: "ssh", host: "10.0.0.5", port: 2222, user: "dev", hostKey: "ssh-ed25519 AAAA", credential: { type: "key", value: "k" } },
          { runtime: "t3-server", kind: "ws", url: `wss://gw.example/e/${envId}/t3-server/`, token: "gw-token", expiresAt: "2026-01-01T00:15:00Z" },
        ],
      });
    }
    if (req.method === "PATCH") {
      const renamed = { ...env, name: (req.body as { name: string }).name };
      envs.set(envId, renamed);
      return sendJson(res, 200, renamed);
    }
    if (req.method === "DELETE") {
      envs.delete(envId);
      const removed = { ...env, state: "deleted" as const, deletedAt: new Date().toISOString(), deletedBy: "alice", deletedReason: "user" as const };
      deleted.set(envId, removed);
      return sendJson(res, 200, removed);
    }
    return sendJson(res, 200, env);
  });
  closers.push(server.close);
  return {
    ...server,
    envs,
    snapshots,
    credentials,
    tokens,
    get overrides() {
      return overrides;
    },
  };
}

async function loggedIn(options: FakeBrokerOptions = {}) {
  const broker = await fakeBroker(options);
  const env = { ISLET_CONFIG: join(tempDir(), "config.json") };
  const login = await cli(["login", broker.url, "--token", "good-token"], { env });
  expect(login).toMatchObject({ code: 0, err: "" });
  return { broker, env };
}

describe("signing in", () => {
  it("signs in with a token, stores it 0600, and whoami shows the user and quotas", async () => {
    const { broker, env } = await loggedIn();
    const host = new URL(broker.url).host;
    expect(loadConfig(env.ISLET_CONFIG)).toEqual({ current: host, instances: { [host]: { url: broker.url, token: "good-token" } } });
    expect(statSync(env.ISLET_CONFIG).mode & 0o777).toBe(0o600);

    const whoami = await cli(["whoami"], { env });
    expect(whoami.out).toBe(`user      Alice (alice)\ninstance  ${host} (${broker.url})\nrunning   1 of 4\ntotal     2 of 20\n`);
    expect(JSON.parse((await cli(["whoami", "--json"], { env })).out)).toEqual({ id: "alice", name: "Alice", admin: false, via: "static-token" });
    expect(broker.requests.find((r) => r.path === "/v1/hello")?.body).toMatchObject({ protocols: ["islet/1"], client: { name: "islet-cli" } });
  });

  it("reads the token from stdin and refuses a bad one without saving", async () => {
    const broker = await fakeBroker();
    const env = { ISLET_CONFIG: join(tempDir(), "config.json") };
    const bad = await cli(["login", broker.url], { env, stdin: "wrong\n" });
    expect(bad).toMatchObject({ code: 4, err: "error unauthorized: invalid token\nnext: islet login, to sign in again\n" });
    expect(existsSync(env.ISLET_CONFIG)).toBe(false);
    expect((await cli(["login", broker.url, "--name", "dev"], { env, stdin: "good-token\n" })).out).toBe("signed in to test broker as Alice (alice); this CLI calls it dev\nnext: islet new <name>\n");
    expect(loadConfig(env.ISLET_CONFIG).current).toBe("dev");
    // Without a URL, login signs in to the current instance again.
    expect((await cli(["login"], { env, stdin: "good-token\n" })).code).toBe(0);
    expect(await cli(["login"], { env: { ISLET_CONFIG: join(tempDir(), "c.json") } })).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: missing <url>: this CLI knows no instance yet\n/) });
  });

  it("signs in with a username and password and stores the session", async () => {
    const broker = await fakeBroker();
    const env = { ISLET_CONFIG: join(tempDir(), "config.json") };
    const bad = await cli(["login", broker.url, "--username", "alice", "--password-stdin"], { env, stdin: "nope\n" });
    expect(bad.err).toBe("error unauthorized: invalid username or password\nnext: islet login, to sign in again\n");
    const ok = await cli(["login", broker.url, "--username", "alice", "--password-stdin"], { env, stdin: "s3cret\n" });
    expect(ok.code).toBe(0);
    expect(broker.requests.filter((r) => r.path === "/v1/auth/login").at(-1)?.body).toEqual({ username: "alice", password: "s3cret" });
    const host = new URL(broker.url).host;
    expect(loadConfig(env.ISLET_CONFIG).instances[host]).toEqual({ url: broker.url, token: "isls_session", expiresAt: "2099-01-01T00:00:00.000Z" });
    // --provider names who checks the password (an LDAP directory, or Islet's own accounts), and needs --username.
    expect((await cli(["login", broker.url, "--username", "alice", "--password-stdin", "--provider", "ldap"], { env, stdin: "s3cret\n" })).code).toBe(0);
    expect(broker.requests.filter((r) => r.path === "/v1/auth/login").at(-1)?.body).toEqual({ username: "alice", password: "s3cret", provider: "ldap" });
    expect(await cli(["login", broker.url, "--provider", "ldap"], { env })).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: --provider picks who checks a password: give --username too\n/) });
  });
});

describe("environments", () => {
  it("new waits until ready with a progress line, and names the next step", async () => {
    const { broker, env } = await loggedIn();
    const spec = join(tempDir(), "devcontainer.json");
    writeFileSync(spec, `// comment\n{ "image": "python:3.12", "postCreateCommand": "uv sync", }`);
    const created = await cli(
      ["new", "my-app", "--template", "python", "--repo", "https://git.example/a.git", "--ref", "main", "--no-repo-config", "--file", spec, "--cpus", "4", "--memory", "8GB", "--disk", "20gb", "--region", "eu-de", "--arch", "arm64", "--runtime", "t3-server@>=0.0.40", "--label", "team=core", "--provider", "docker"],
      { env },
    );
    expect(created.code).toBe(0);
    expect(created.err).toBe("creating my-app on docker: pending\ncreating my-app on docker: provisioning (image)\ncreating my-app on docker: bootstrapping (runtimes)\ncreating my-app on docker: ready\n");
    expect(created.out).toBe("my-app is ready on docker (4 CPUs, 8gb memory, 20gb disk)\nnext: islet shell my-app\n");
    const body = broker.requests.find((r) => r.method === "POST" && r.path === "/v1/environments")!.body;
    expect(body).toMatchObject({
      name: "my-app",
      template: "python",
      spec: { image: "python:3.12", postCreateCommand: "uv sync", hostRequirements: { cpus: 4, memory: "8gb", storage: "20gb" }, customizations: { islet: { region: "eu-de", arch: "arm64" } } },
      repo: { url: "https://git.example/a.git", ref: "main" },
      useRepoConfig: false,
      runtimes: [{ name: "t3-server", version: ">=0.0.40" }],
      labels: { team: "core" },
      provider: "docker",
    });
    expect((body as { requestId: string }).requestId).toMatch(/^[0-9a-f-]{36}$/);

    // A terminal sees one line rewritten in place, and --json is the API's own object (its spec included).
    const tty = await cli(["new", "--json"], { env, tty: true });
    expect(tty.err).toContain("\r\x1b[2Kcreating brisk-otter-2 on docker: ready");
    expect(JSON.parse(tty.out)).toMatchObject({ name: "brisk-otter-2", state: "ready", spec: { image: "alpine:3.20" } });

    const later = await cli(["new", "later", "--no-wait"], { env });
    expect(later.out).toBe("later is being created on docker\nnext: islet status later --watch\n");
  });

  it("checks sizes before asking, and maps errors to exit codes", async () => {
    const { env } = await loggedIn();
    expect(await cli(["new", "--memory", "lots"], { env })).toMatchObject({ code: 2, err: "error usage: --memory is a size like 8gb\nusage: islet new [<name>] [options]\nRun islet new --help for more.\n" });
    expect(await cli(["new", "--image", "evil:1"], { env })).toMatchObject({ code: 4, out: "", err: "error policy_denied: image evil:1 is not allowed by policy (at image)\n" });
    expect(await cli(["new", "--provider", "down"], { env })).toMatchObject({ code: 5, err: "error backend_unavailable: provider down is not answering\n" });
    expect(await cli(["status", "nope"], { env })).toMatchObject({ code: 3, err: "error not_found: environment nope not found\nnext: islet list --all, to see yours and the ones that can be brought back\n" });
    const down = await cli(["list"], { env: { ISLET_URL: "http://127.0.0.1:1", ISLET_TOKEN: "x" } });
    expect(down.code).toBe(5);
    expect(down.err).toMatch(/^error backend_unavailable: cannot reach the Islet instance at http:\/\/127\.0\.0\.1:1 \(ECONNREFUSED\)\nnext: islet instance list, to check the URL; or try again shortly\n$/);
    // --json errors are the API's error object.
    expect(JSON.parse((await cli(["status", "nope", "--json"], { env })).err)).toEqual({ error: { code: "not_found", message: "environment nope not found", retryable: false } });
  });

  it("follows a dropped event stream by polling again", async () => {
    const { env } = await loggedIn({ closeAfter: 2 });
    const created = await cli(["new", "app"], { env });
    expect(created.code).toBe(0);
    expect(created.err.trim().split("\n").at(-1)).toBe("creating app on docker: ready");
  });

  it("fails a wait with the environment's own words and where to look", async () => {
    const { env } = await loggedIn({ script: () => [{ state: "bootstrapping", phase: "runtimes" }, { state: "failed", phase: "runtimes", message: "t3-server health check failed" }] });
    const created = await cli(["new", "app"], { env });
    expect(created.code).toBe(1);
    expect(created.err).toMatch(/error internal: app failed during runtimes: t3-server health check failed; islet status app shows what happened\n$/);
  });

  it("lists, shows, pauses, resumes and renames", async () => {
    const { broker, env } = await loggedIn();
    expect(await cli(["list"], { env })).toMatchObject({ code: 0, out: "", err: "no environments yet\nnext: islet new <name>\n" });
    await cli(["new", "my-app", "--runtime", "t3-server"], { env });
    const list = await cli(["list"], { env });
    expect(list.out).toMatch(/^NAME\s+STATE\s+PROVIDER\s+TEMPLATE\s+AGE\s+ID\nmy-app\s+ready\s+docker\s+default\s+\d+s\s+env-1\n$/);
    expect(JSON.parse((await cli(["list", "--json"], { env })).out).items).toHaveLength(1);
    await cli(["list", "--state", "ready,paused", "--everyone", "--label", "team=core", "--search", "my"], { env });
    const query = broker.requests.filter((r) => r.path === "/v1/environments" && r.method === "GET").at(-1)!.query;
    expect([query.get("state"), query.get("all"), query.getAll("label"), query.get("q")]).toEqual(["ready,paused", "1", ["team=core"], "my"]);

    const status = await cli(["status", "my-app"], { env });
    expect(status.out).toMatch(/^name\s+my-app\nenvId\s+env-1\nstate\s+ready\n/);
    expect(status.out).toMatch(/size\s+2 CPUs, 4gb memory\n/);
    expect(status.out).toMatch(/runtimes\s+t3-server\n[\s\S]*next: islet shell my-app\n$/);

    const paused = await cli(["pause", "my-app", "--level", "park"], { env });
    expect(paused.out).toBe("my-app paused (Park) · disk kept · billed for storage\nnext: islet resume my-app\n");
    expect(broker.requests.find((r) => r.path.endsWith(":pause"))?.body).toEqual({ level: "park" });
    expect(await cli(["pause", "my-app", "--level", "nap"], { env })).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: --level is one of suspend, stop, park, archive\n/) });
    expect((await cli(["status", "my-app"], { env })).out).toMatch(/paused\s+Park since .* \(disk kept, billed for storage\)\n[\s\S]*next: islet resume my-app\n$/);
    const resumed = await cli(["resume", "my-app"], { env });
    expect(resumed.out).toBe("my-app is running again, same files\nnext: islet shell my-app\n");

    expect((await cli(["rename", "my-app", "my-api"], { env })).out).toBe("my-app is now my-api\nnext: islet status my-api\n");
    expect(broker.requests.find((r) => r.method === "PATCH")?.body).toEqual({ name: "my-api" });
  }, 20_000);

  it("saves, restores and deletes named snapshots, forks, and says ahead when a fork is less than the disk", async () => {
    const { broker, env } = await loggedIn();
    await cli(["new", "app"], { env });
    const saved = await cli(["snapshot", "save", "app", "before-migration"], { env });
    expect(saved).toMatchObject({ code: 0, err: "saving light snapshot before-migration of app…\n" });
    expect(saved.out).toBe(
      "saved before-migration of app: the repository's files and uncommitted work, and agent history, 1.2 MB\nnext: islet snapshot restore app before-migration, to go back to it\nnext: islet fork app <new-name> --from before-migration, to try something beside it\n",
    );
    expect(await cli(["snapshot", "save", "app", "Bad_Name"], { env })).toMatchObject({ code: 2, err: expect.stringContaining("Bad_Name is not a snapshot name") });
    // A disk snapshot of a running environment is crash-consistent, and the help says so.
    expect((await cli(["snapshot", "save", "--help"], { env })).out).toContain("taken as the disk is, like\npulling the plug");
    const disk = await cli(["snapshot", "save", "app", "whole", "--disk"], { env });
    expect(disk).toMatchObject({ code: 1, err: expect.stringContaining("app cannot take a disk snapshot: its provider does not take disk snapshots") });
    expect((await cli(["snapshot", "list", "app"], { env })).out).toMatch(/^NAME\s+KIND\s+TAKEN\s+SIZE\s+WHY\s+ID\nbefore-migration\s+light\s+0s ago\s+1\.2 MB\s+saved\s+snap-1\nnext: islet snapshot restore app before-migration\n$/);
    // Disk ones the provider is still taking, or could not finish, say so, and why.
    const envId = [...broker.envs.values()].find((e) => e.name === "app")!.envId;
    const disk1 = { envId, owner: "alice", createdAt: new Date().toISOString(), size: 0, reason: "manual", kind: "disk" };
    broker.snapshots.set(envId, [{ ...disk1, id: "snap-d2", name: "broken", failed: "the CSI driver ran out of space" }, { ...disk1, id: "snap-d1", name: "taking", pending: true }, ...broker.snapshots.get(envId)!] as never);
    const listed = (await cli(["snapshot", "list", "app"], { env })).out;
    expect(listed).toMatch(/\nbroken\s+disk \(failed\)\s+0s ago\s+-\s+saved\s+snap-d2\ntaking\s+disk \(saving\)\s+0s ago/);
    expect(listed).toContain("broken failed: the CSI driver ran out of space; delete it: islet snapshot delete app broken\n");
    broker.snapshots.set(envId, broker.snapshots.get(envId)!.slice(2));

    const restore = await cli(["snapshot", "restore", "app", "before-migration"], { env, answers: ["app"] });
    expect(restore.err).toMatch(/^This puts app back to before-migration, taken 0s ago:\n  - it comes back with the repository's files and uncommitted work, and agent history as they were then\n  - its disk now is deleted, with everything not in the snapshot\nType app to confirm: app\n/);
    expect(restore.out).toBe("app is back to before-migration\nnext: islet shell app\n");
    expect(broker.requests.find((r) => r.path.endsWith(":restore"))?.body).toEqual({ snapshot: "snap-1" });

    const fork = await cli(["fork", "app", "app-try"], { env });
    expect(fork.err).toMatch(/^fork copies the repository's files and uncommitted work, and agent history \(fork from a light snapshot\)\n  not fork by cloning the disk: storage class local-path uses provisioner rancher.io\/local-path, which is not a CSI driver; cloning a disk needs one\n  A light fork has/);
    expect(fork.out).toBe("app-try is ready, forked from app with its files and agent history\nnext: islet shell app-try\n");
    expect(fork.err).not.toContain("will be org");
    // An org's: the fork will be the org's, and it says so first; --personal asks for it to be yours.
    broker.envs.set(envId, { ...broker.envs.get(envId)!, org: "acme" });
    const orgFork = await cli(["fork", "app", "app-org"], { env });
    expect(orgFork.err).toStartWith("the fork will be org acme's, as app is (--personal makes it yours, with acme's admin role)\n");
    const mine = await cli(["fork", "app", "app-mine", "--personal"], { env });
    expect(mine.err).not.toContain("will be org");
    expect(broker.requests.filter((r) => r.path.endsWith(":fork")).at(-1)?.body).toEqual({ name: "app-mine", personal: true });
    broker.envs.set(envId, { ...broker.envs.get(envId)!, org: undefined } as never);

    const gone = await cli(["delete", "app"], { env, answers: ["app"] });
    expect(gone.err).toContain("  - its 1 named snapshot (before-migration); --keep-snapshots keeps them\nIt has no snapshot left, so it cannot be brought back.\n");
    await cli(["new", "kept"], { env });
    await cli(["snapshot", "save", "kept", "keep-me"], { env });
    expect((await cli(["delete", "kept", "--keep-snapshots"], { env, answers: ["kept"] })).err).toContain("  - but not its 1 named snapshot (--keep-snapshots)\nIt keeps 1 snapshot");
    expect(broker.requests.filter((r) => r.method === "DELETE").at(-1)?.query.get("keepSnapshots")).toBe("1");

    // A provider's probe, in the generic words for each capability and the provider's own reasons.
    const check = await cli(["provider", "check", "docker"], { env });
    expect(check.out).toMatch(/^CAPABILITY\s+RESULT\s+WHY\nFork by cloning the disk\s+works\s*\nFork from a disk snapshot\s+not here\s+no VolumeSnapshot API on this cluster: the external-snapshotter CRDs \(snapshot\.storage\.k8s\.io\) are not installed\ndocker passed\n$/);
  });

  it("deletes only after the name is typed, or with --yes, and resume brings it back from a snapshot", async () => {
    const { broker, env } = await loggedIn();
    await cli(["new", "my-app"], { env });
    broker.snapshots.set("env-1", [{ id: "snap-1", envId: "env-1", owner: "alice", createdAt: new Date().toISOString(), size: 2_500_000, reason: "stop" }]);
    expect((await cli(["snapshot", "list", "my-app"], { env })).out).toMatch(/^NAME\s+KIND\s+TAKEN\s+SIZE\s+WHY\s+ID\n-\s+light\s+0s ago\s+2\.5 MB\s+stop\s+snap-1\n/);
    expect(JSON.parse((await cli(["snapshot", "list", "my-app", "--json"], { env })).out)).toEqual({ items: [expect.objectContaining({ id: "snap-1" })] });

    const noTerminal = await cli(["delete", "my-app"], { env });
    expect(noTerminal).toMatchObject({ code: 2, err: expect.stringContaining("error usage: islet delete my-app asks you to confirm; pass --yes when there is no terminal") });
    const wrong = await cli(["delete", "my-app"], { env, answers: ["my-ap"] });
    expect(wrong).toMatchObject({ code: 2, err: expect.stringContaining("my-ap is not my-app; nothing was deleted") });
    expect(broker.envs.size).toBe(1);
    const asked = await cli(["delete", "my-app"], { env, answers: ["my-app"] });
    expect(asked.err).toBe(
      "This deletes my-app (env-1) on docker:\n  - the environment, and everything running in it\n  - its disk\nIt keeps 1 snapshot: islet resume my-app brings it back.\nType my-app to confirm: my-app\n",
    );
    expect(asked.out).toBe("my-app deleted\nnext: islet resume my-app, to bring it back\n");

    const all = await cli(["list", "--all"], { env });
    expect(all.out).toMatch(/^Deleted, and a snapshot can bring them back \(islet resume <name>\):\nNAME\s+DELETED\s+SNAPSHOT\s+ID\nmy-app\s+0s ago\s+0s ago\s+env-1\n$/);
    // --json is the API's objects: the resumable entries keep their snapshot; --all honours the other filters.
    const allJson = JSON.parse((await cli(["list", "--all", "--json"], { env })).out);
    expect(allJson).toMatchObject({ items: [], resumable: [{ environment: { name: "my-app", envId: "env-1" }, latest: { id: "snap-1" }, snapshots: 1 }] });
    expect(JSON.parse((await cli(["list", "--json"], { env })).out)).toEqual({ items: [] });
    expect(JSON.parse((await cli(["list", "--all", "--state", "ready", "--json"], { env })).out).resumable).toEqual([]);
    expect(JSON.parse((await cli(["list", "--all", "--state", "deleted", "--json"], { env })).out).resumable).toHaveLength(1);
    expect(JSON.parse((await cli(["list", "--all", "--search", "nomatch", "--json"], { env })).out).resumable).toEqual([]);
    expect(JSON.parse((await cli(["list", "--all", "--search", "MY-A", "--json"], { env })).out).resumable).toHaveLength(1);
    expect(await cli(["list", "--all", "--search", "nomatch"], { env })).toMatchObject({ out: "", err: expect.stringMatching(/^no environments match\n/) });
    // Every list prints { items }, as the API does.
    for (const argv of [["token", "list"], ["credential", "list"], ["instance", "list"], ["provider", "list"], ["template", "list"]]) {
      expect(Object.keys(JSON.parse((await cli([...argv, "--json"], { env })).out)), argv.join(" ")).toEqual(["items"]);
    }
    const back = await cli(["resume", "my-app"], { env });
    // Its runtimes are not web ones (the fake resumes it with none): status, not open.
    expect(back.out).toBe("my-app is running again, restored from its snapshot\nnext: islet shell my-app\n");

    await cli(["new", "other"], { env });
    const yes = await cli(["delete", "other", "-y", "--keep-disk", "--json"], { env });
    expect(JSON.parse(yes.out)).toMatchObject({ name: "other", state: "deleted" });
    expect(broker.requests.filter((r) => r.method === "DELETE").at(-1)?.query.get("keepDisk")).toBe("1");
  });

  it("asks which environment at a terminal, defaults to the current one inside one, and needs one in scripts", async () => {
    const { broker, env } = await loggedIn();
    await cli(["new", "one"], { env });
    await cli(["new", "two"], { env });
    const picked = await cli(["status"], { env, answers: ["2"] });
    expect(picked.err).toBe("Which environment?\n   1  one  ready\n   2  two  ready\nNumber or name (1-2): 2\n");
    expect(picked.out).toMatch(/^name\s+two\n/);
    expect((await cli(["status"], { env, answers: ["one"] })).out).toMatch(/^name\s+one\n/);
    expect(await cli(["status"], { env, answers: ["7"] })).toMatchObject({ code: 2, err: expect.stringContaining("error usage: 7 is not one of the choices") });
    expect(await cli(["status"], { env })).toMatchObject({ code: 2, err: "error usage: missing <env>: name the environment\nusage: islet status [<env>] [--watch] [--json]\nRun islet status --help for more.\n" });
    const inside = await cli(["status"], { env: { ...env, ISLET_ENV_ID: "env-2" } });
    expect(inside.out).toMatch(/^name\s+two\n/);
    expect(broker.requests.filter((r) => r.path.startsWith("/v1/environments/")).at(-1)?.path).toBe("/v1/environments/env-2");
  });

  it("status --watch prints each change until the environment is deleted", async () => {
    const { env } = await loggedIn({ script: () => [{ state: "ready" }, { state: "deleted" }] });
    await cli(["new", "app", "--no-wait"], { env });
    const watched = await cli(["status", "app", "--watch"], { env });
    expect(watched.code).toBe(0);
    expect(watched.out.trim().split("\n").map((line) => line.slice(10))).toEqual(["app  pending", "app  ready", "app  deleted"]);
  });

  it("open prints the browser URL with its token and starts a browser", async () => {
    const { env } = await loggedIn();
    await cli(["new", "app"], { env });
    const dir = tempDir();
    const record = join(dir, "record.txt");
    const script = join(dir, "fake.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(process.env.FAKE_RECORD, process.argv[2]);`);
    const open = await cli(["open", "app"], { env: { ...env, BROWSER: `${process.execPath} ${script}`, FAKE_RECORD: record } });
    expect(open.out).toBe("https://gw.example/e/env-1/t3-server/?islet_token=gw-token\n");
    expect(readFileSync(record, "utf8")).toBe("https://gw.example/e/env-1/t3-server/?islet_token=gw-token");
    expect(JSON.parse((await cli(["open", "app", "--json"], { env })).out)).toMatchObject({ runtime: "t3-server", kind: "ws" });
    expect(await cli(["open", "app", "code-server", "--print"], { env })).toMatchObject({ code: 3, err: "error not_found: app has no web runtime named code-server; it has sshd, t3-server\n" });
  });
});

describe("--json", () => {
  /** Commands that cannot run against the fake broker here, and where their --json is covered instead. */
  const ELSEWHERE: Record<string, string> = {
    "server start": "runs a server (build.test.ts runs --local)",
    "gateway start": "runs a server",
    "provider serve": "speaks the provider protocol, JSON by definition",
    "provider worker": "hidden: the devpod worker",
    "provider test": "local.test.ts runs it with --json",
    "airgap mirror": "supply/bundle.test.ts runs it with --json",
    "airgap import": "supply/bundle.test.ts runs it with --json",
    "admin billing": "commands/billing-admin.test.ts runs it with --json against a cloud-mode broker",
    login: "signing in above runs it",
    init: "writes into a repository; below",
    "environment boot": "the container's entrypoint",
    "environment echo": "the test runtime",
    "environment control": "the control runtime, started by the environment",
    storage: "commands/storage.test.ts runs it with --json against a real broker",
    "provider add": "commands/storage.test.ts runs it with --json against a real broker",
    "bucket update": "commands/buckets.test.ts runs it with --json against a real broker and bucket",
    run: "commands/work.test.ts runs it with --json against a real control runtime",
    shell: "a terminal session: --json is a usage error (commands/work.test.ts)",
    "share add": "commands/access.test.ts runs it with --json against a real broker",
    "share list": "commands/access.test.ts runs it with --json against a real broker",
    "share remove": "commands/access.test.ts runs it with --json against a real broker",
    ssh: "a session; ssh setup --json in commands/work.test.ts",
    "port preview": "commands/ports.test.ts runs it with --json against a real broker and gateway",
    "port list": "commands/ports.test.ts runs it with --json",
    "port close": "commands/ports.test.ts runs it with --json",
    "port forward": "a session: --json is a usage error (commands/ports.test.ts)",
    ...Object.fromEntries(["add", "list", "test", "deliveries", "redeliver", "rotate", "remove"].map((verb) => [`webhook ${verb}`, "commands/webhooks.test.ts runs it with --json against a real broker"])),
    ...Object.fromEntries(["enroll", "status", "list"].map((verb) => [`agent ${verb}`, "commands/agent.test.ts runs it with --json against a real broker and agent"])),
    "agent start": "runs the agent until stopped (commands/agent.test.ts)",
    "agent revoke": "commands/agent.test.ts runs it against a real broker and agent",
    "agent rotate": "commands/agent.test.ts runs it against a real broker and agent",
    "network create": "commands/networks.test.ts runs it against a real broker",
    "network list": "commands/networks.test.ts runs it with --json against a real broker",
    "network delete": "commands/networks.test.ts runs it with --json against a real broker",
    "network add": "commands/networks.test.ts runs it with --json against a real broker",
    "network remove": "commands/networks.test.ts runs it with --json against a real broker",
    "network expose": "commands/networks.test.ts runs it with --json against a real broker",
    "network unexpose": "commands/networks.test.ts runs it with --json against a real broker",
    "network status": "commands/networks.test.ts runs it with --json against a real broker",
    "network hosts": "inside an environment: commands/networks.test.ts runs it with --json",
    "identity token": "inside an environment: commands/networks.test.ts runs it with --json against a real broker",
    move: "commands/networks.test.ts runs it with --json against a real broker",
    cost: "commands/cost.test.ts runs it with --json against a real broker",
    currency: "commands/cost.test.ts runs it with --json against a real broker",
    "budget list": "commands/cost.test.ts runs it with --json against a real broker",
    "budget set": "commands/cost.test.ts runs it with --json against a real broker",
    "budget remove": "commands/cost.test.ts runs it with --json against a real broker",
  };

  it("prints only JSON on stdout for every command, the API's object or a small result", async () => {
    const { env } = await loggedIn();
    const dir = tempDir();
    const spec = join(dir, "t.jsonc");
    writeFileSync(spec, `{ "image": "alpine:3.20" }`);
    const instances = { ...env };
    saveConfig(env.ISLET_CONFIG, { ...loadConfig(env.ISLET_CONFIG), instances: { ...loadConfig(env.ISLET_CONFIG).instances, spare: { url: "http://127.0.0.1:1", token: "x" } } });
    const host = loadConfig(env.ISLET_CONFIG).current!;
    const runs: [string, string[], Record<string, string | undefined>?, string?][] = [
      ["new", ["new", "json-app", "--runtime", "t3-server"]],
      ["list", ["list", "--all"]],
      ["status", ["status", "json-app"]],
      ["pause", ["pause", "json-app"]],
      ["resume", ["resume", "json-app"]],
      ["open", ["open", "json-app"]],
      ["rename", ["rename", "json-app", "json-api"]],
      ["snapshot save", ["snapshot", "save", "json-api", "before"]],
      ["snapshot list", ["snapshot", "list", "json-api"]],
      ["snapshot restore", ["snapshot", "restore", "json-api", "before", "--yes"]],
      ["fork", ["fork", "json-api", "json-fork"]],
      ["snapshot delete", ["snapshot", "delete", "json-api", "before", "--yes"]],
      ["delete", ["delete", "json-api", "--yes"]],
      ["whoami", ["whoami"]],
      ["instance list", ["instance", "list"]],
      ["instance use", ["instance", "use", host]],
      ["instance remove", ["instance", "remove", "spare", "--yes"]],
      ["token create", ["token", "create", "ci"]],
      ["token list", ["token", "list"]],
      ["token revoke", ["token", "revoke", "tok_1", "--yes"]],
      ["credential set", ["credential", "set", "k", "--value-stdin"], undefined, "v\n"],
      ["credential list", ["credential", "list"]],
      ["credential delete", ["credential", "delete", "k", "--yes"]],
      ["override set", ["override", "set", "--file", spec]],
      ["override show", ["override", "show"]],
      ["override clear", ["override", "clear", "--yes"]],
      ["spec", ["spec", "--template", "default"]],
      ["template list", ["template", "list"]],
      ["template show", ["template", "show", "default"]],
      ["template publish", ["template", "publish", spec, "--name", "tjson"]],
      ["provider list", ["provider", "list"]],
      ["provider check", ["provider", "check", "mine"]],
      ["provider remove", ["provider", "remove", "mine", "--yes"]],
      ["package doctor", ["package", "doctor"]],
      ["logout", ["logout"]],
    ];
    // Every zone verb, against a zones API that answers each one.
    const zone = { id: "z-1", state: "ready", kind: "namespace" };
    const zones = await serve((req, res) => {
      const path = req.path.replace("/v1/environment/zones", "");
      if (path === ":kinds" || (path === "" && req.method === "GET") || (path === "/z-1/apps" && req.method === "GET")) return sendJson(res, 200, { items: path === "" ? [zone] : [] });
      if (path === "/z-1/credentials") return sendJson(res, 200, { kind: "network", network: "zone-net", message: "join zone-net" });
      if (path === "/z-1/apps/web/logs") return sendJson(res, 200, { sources: [{ source: "pod/web", lines: ["up"] }] });
      if (path.startsWith("/z-1/apps")) return sendJson(res, 200, { app: "web", objects: [] });
      if (path === "" || path.startsWith("/z-1")) return sendJson(res, 200, { ...zone, ...(req.method === "DELETE" ? { state: "released" } : {}) });
      return sendError(res, 404, "not_found", `no route ${path}`);
    });
    closers.push(zones.close);
    const access = join(dir, "access.json");
    writeFileSync(access, JSON.stringify({ url: zones.url, token: "t" }));
    writeFileSync(join(dir, "app.yaml"), "kind: ConfigMap\n");
    runs.push(
      ["zone kinds", ["zone", "kinds"]],
      ["zone request", ["zone", "request", "--reason", "tests", "--cpus", "2", "--memory", "4gb"]],
      ["zone list", ["zone", "list"]],
      ["zone get", ["zone", "get", "z-1"]],
      ["zone wait", ["zone", "wait", "z-1", "--timeout", "5s"]],
      ["zone deploy", ["zone", "deploy", "z-1", "web", "--file", join(dir, "app.yaml")]],
      ["zone apps", ["zone", "apps", "z-1"]],
      ["zone logs", ["zone", "logs", "z-1", "web"]],
      ["zone remove", ["zone", "remove", "z-1", "web"]],
      ["zone connect", ["zone", "connect", "z-1", "--out", join(dir, "zone")]],
      ["zone resize", ["zone", "resize", "z-1", "--cpus", "4", "--memory", "8gb", "--reason", "more"]],
      ["zone extend", ["zone", "extend", "z-1", "--by", "4h", "--reason", "still testing"]],
      ["zone touch", ["zone", "touch", "z-1"]],
      ["zone release", ["zone", "release", "z-1"]],
    );
    const { fullTree } = await import("./full.ts");
    // Package verbs pass --json to the package tool, which needs Artifactory (doctor runs here; packages/bundle tests the rest).
    const passThrough = fullTree.commands.filter((c) => c.path[0] === "package").map((c) => c.path.join(" "));
    const covered = new Set([...runs.map(([name]) => name), ...Object.keys(ELSEWHERE), ...passThrough]);
    const missing = fullTree.commands.filter((c) => !c.planned && !covered.has(c.path.join(" "))).map((c) => c.path.join(" "));
    expect(missing, "every command's --json is run here, or the list says where").toEqual([]);
    // The zone verbs read the process's own environment, as they do inside an environment.
    const before = process.env.ISLET_ACCESS_FILE;
    process.env.ISLET_ACCESS_FILE = access;
    try {
      for (const [name, argv, extra, stdin] of runs) {
        // A person at a terminal: --json still asks nothing. Every one of these succeeds against the fakes.
        const result = await cli([...argv, "--json"], { env: { ...instances, ...extra }, ...(stdin === undefined ? { answers: [] } : { stdin }) });
        expect([name, result.code], result.err).toEqual([name, 0]);
        expect(() => JSON.parse(result.out), `${name}: ${result.out}`).not.toThrow();
        expect(result.out, name).not.toMatch(/^next: /m);
      }
    } finally {
      if (before === undefined) delete process.env.ISLET_ACCESS_FILE;
      else process.env.ISLET_ACCESS_FILE = before;
    }
  });

  it("prints a usage error as an error object", async () => {
    const usage = await cli(["list", "--stat", "ready", "--json"]);
    expect([usage.code, usage.out]).toEqual([2, ""]);
    expect(JSON.parse(usage.err)).toEqual({ error: { code: "usage", message: "unknown option --stat. Did you mean --state?", retryable: false } });
    const unknown = await cli(["frobnicate", "--json"]);
    expect([unknown.code, JSON.parse(unknown.err).error.code]).toEqual([2, "usage"]);
  });

  it("asks nothing in a terminal, and a planned command answers with an error object", async () => {
    const { env } = await loggedIn();
    await cli(["new", "one"], { env });
    expect(await cli(["status", "--json"], { env, answers: [] })).toMatchObject({ code: 2, err: expect.stringMatching(/^\{"error":\{"code":"usage","message":"missing <env>/) });
    expect(await cli(["delete", "one", "--json"], { env, answers: [] })).toMatchObject({ code: 2, err: expect.stringContaining("pass --yes when there is no terminal") });
    const planned = await cli(["logs", "one", "--json"], { env });
    expect([planned.code, planned.out, JSON.parse(planned.err)]).toEqual([1, "", { error: { code: "not_available", message: "islet logs is not available yet (phase 2b: bootstrap and runtime logs)", retryable: false } }]);
  });
});

describe("next steps, names and suggestions", () => {
  it("names islet shell as the next step, refuses a bad name, and names the next step for a taken one", async () => {
    const { env } = await loggedIn();
    expect((await cli(["new", "plain"], { env })).out).toBe("plain is ready on docker (2 CPUs, 4gb memory)\nnext: islet shell plain\n");
    expect((await cli(["new", "web", "--runtime", "t3-server"], { env })).out).toMatch(/next: islet shell web\n$/);
    expect(await cli(["new", "Bad_Name"], { env })).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: Bad_Name is not a name: a name is 1 to 39 lowercase letters/) });
    expect(await cli(["new", "plain"], { env })).toMatchObject({ code: 1, err: "error conflict: you already have an environment named plain (at name)\nnext: another name, or islet status plain to see the one you have\n" });
    // rename asks for what is missing at a terminal.
    const renamed = await cli(["rename"], { env, answers: ["plain", "plainer"] });
    expect(renamed.out).toBe("plain is now plainer\nnext: islet status plainer\n");
    expect(renamed.err).toContain("New name for plain: plainer\n");
  });

  it("suggests the verb meant for rm, the inside commands outside, and the option meant", async () => {
    expect((await cli(["token", "rm"])).err).toMatch(/^error usage: islet token has no verb rm\. Did you mean "islet token revoke"\?/);
    expect((await cli(["instance", "rm"])).err).toMatch(/Did you mean "islet instance remove"\?/);
    expect((await cli(["pkg"])).err).toBe('error usage: unknown command pkg. Did you mean "islet package"?\n');
    expect((await cli(["list", "--stat", "ready"])).err).toMatch(/^error usage: unknown option --stat\. Did you mean --state\?\n/);
    expect((await cli(["new", "--template"])).err).toMatch(/^error usage: --template needs a value\n/);
    const group = await cli(["environment"]);
    expect(group.err).toBe("usage: islet environment <verb> [options]\n\nThe environment's own commands.\n\nIslet runs these itself: the entrypoint and a test runtime.\n");
  });

  it("maps zone errors to the CLI's exit codes", async () => {
    let status = 404;
    const server = await serve((_req, res) => sendError(res, status, status === 404 ? "not_found" : status === 403 ? "forbidden" : "backend_unavailable", `zone answer ${status}`));
    closers.push(server.close);
    const access = join(tempDir(), "access.json");
    writeFileSync(access, JSON.stringify({ url: server.url, token: "t" }));
    // The zone verbs read the process's own environment, as they do inside an environment.
    const before = process.env.ISLET_ACCESS_FILE;
    process.env.ISLET_ACCESS_FILE = access;
    try {
      for (const [code, exit] of [[404, 3], [403, 4], [503, 5]] as const) {
        status = code;
        expect(await cli(["zone", "get", "z-1"])).toMatchObject({ code: exit, err: expect.stringContaining(`zone answer ${code}`) });
      }
      expect(await cli(["zone", "get"])).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: get needs a zone id\nusage: islet zone get <zone>\n/) });
      expect((await cli(["zone", "list", "--bogus"])).code).toBe(2);
      process.env.ISLET_ACCESS_FILE = join(tempDir(), "none.json");
      expect(await cli(["zone", "list"])).toMatchObject({ code: 4, err: expect.stringMatching(/^error unauthorized: no broker credential at .*zones are not available in this environment\n$/) });
    } finally {
      if (before === undefined) delete process.env.ISLET_ACCESS_FILE;
      else process.env.ISLET_ACCESS_FILE = before;
    }
  });
});

describe("account and project", () => {
  it("creates, lists and revokes API tokens; the value goes to stdout once", async () => {
    const { env } = await loggedIn();
    const created = await cli(["token", "create", "ci", "--expires", "7d"], { env });
    expect(created.out).toBe("islt_secret_value\n");
    expect(created.err).toMatch(/^token tok_1 created, works until 2026-01-08T00:00:00Z; it is not shown again\n/);
    expect(await cli(["token", "create", "ci", "--expires", "soon"], { env })).toMatchObject({ code: 2 });
    expect((await cli(["token", "list"], { env })).out).toMatch(/^ID\s+NAME\s+SCOPES\s+LIMITS\s+LAST USED\s+EXPIRES\ntok_1\s+ci\s+admin\s+-\s+never\s+2026-01-08\n$/);
    expect(await cli(["token", "revoke", "tok_1"], { env })).toMatchObject({ code: 2, err: expect.stringContaining("pass --yes when there is no terminal") });
    expect((await cli(["token", "revoke", "tok_1", "--yes"], { env })).out).toBe("token tok_1 revoked\nnext: islet token list\n");
    expect((await cli(["token", "revoke", "tok_9", "-y"], { env })).code).toBe(3);
  });

  it("manages overrides and credentials", async () => {
    const { broker, env } = await loggedIn();
    const file = join(tempDir(), "overrides.jsonc");
    writeFileSync(file, `{ "remoteEnv": { "EDITOR": "vim" }, // mine\n }`);
    expect((await cli(["override", "set", "--file", file], { env })).out).toBe("overrides saved; environments created from now on get them\n");
    expect(broker.overrides).toEqual({ remoteEnv: { EDITOR: "vim" } });
    expect(JSON.parse((await cli(["override", "show"], { env })).out)).toEqual({ remoteEnv: { EDITOR: "vim" } });
    expect((await cli(["override", "clear", "--yes"], { env })).out).toBe("overrides cleared\n");
    expect(broker.overrides).toEqual({});

    expect((await cli(["credential", "set", "gitlab-token", "--value-stdin"], { env, stdin: "s3cret\n" })).out).toBe("credential gitlab-token saved; environments created from now on get it\n");
    expect(broker.credentials.get("gitlab-token")).toBe("s3cret");
    expect((await cli(["credential", "list"], { env })).out).toMatch(/NAME\s+UPDATED\ngitlab-token\s+2026-01-01T00:00:00Z/);
    expect((await cli(["credential", "delete", "gitlab-token"], { env, answers: ["gitlab-token"] })).out).toBe("credential gitlab-token deleted\nnext: islet credential set gitlab-token, to set it again\n");
    expect(broker.credentials.size).toBe(0);
  });

  it("lists, shows and publishes templates", async () => {
    const { broker, env } = await loggedIn();
    expect((await cli(["template", "list"], { env })).out).toMatch(/^NAME\s+IMAGE\s+DESCRIPTION\ndefault\s+alpine:3\.20\s+Base image\nalice\/go\s+golang:1\.23\n/);
    expect((await cli(["template", "show", "default"], { env })).out).toBe('// base\n{ "image": "alpine:3.20" }\n');
    const file = join(tempDir(), "rust.jsonc");
    writeFileSync(file, `{ "image": "rust:1" } // mine`);
    expect((await cli(["template", "publish", file, "--description", "Rust"], { env })).out).toBe("template alice/rust saved\nnext: islet new <name> --template alice/rust\n");
    expect(broker.requests.find((r) => r.method === "POST" && r.path === "/v1/templates")?.body).toEqual({ name: "rust", source: `{ "image": "rust:1" } // mine`, description: "Rust", visibility: "private" });
  });

  it("spec shows which providers can run it, and why not the others", async () => {
    const { env } = await loggedIn();
    const spec = await cli(["spec", "--template", "default"], { env });
    expect(spec.code).toBe(0);
    expect(spec.out).toBe(
      "the spec resolves and policy allows it\n\nPROVIDER  RUNS IT  WHY NOT\ndocker    yes\nboat      no       image: boat runs its own image only\n                   arch: amd64 only\nnext: islet new <name> --template default\n",
    );
    expect(await cli(["spec", "--template", "locked"], { env })).toMatchObject({ code: 1, out: "the spec does not resolve: locked_field: customizations.islet.network is locked by template locked (at customizations.islet.network)\n" });
    expect(JSON.parse((await cli(["spec", "--json"], { env })).out).providers).toHaveLength(2);
  });

  it("init writes .islet/devcontainer.json, asking at a terminal", async () => {
    const dir = tempDir();
    const asked = await cli(["init"], { cwd: dir, answers: ["", "me"] });
    expect(asked.err).toBe("Image [mcr.microsoft.com/devcontainers/base:bookworm]: \nUser commands run as [dev]: me\n");
    expect(JSON.parse(readFileSync(join(dir, ".islet", "devcontainer.json"), "utf8"))).toMatchObject({ image: "mcr.microsoft.com/devcontainers/base:bookworm", remoteUser: "me" });
    expect(await cli(["init"], { cwd: dir })).toMatchObject({ code: 1, err: expect.stringContaining("exists already") });
  });
});

async function fakeOidc(options: { refreshOk?: boolean } = {}) {
  let polls = 0;
  const issued: string[] = [];
  const server = await serve((req, res) => {
    const base = `http://${req.headers.host}`;
    if (req.path === "/.well-known/openid-configuration") {
      return sendJson(res, 200, { issuer: base, device_authorization_endpoint: `${base}/device`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` });
    }
    const form = req.body as Record<string, string>;
    if (req.path === "/device") {
      expect(form.client_id).toBe("islet-cli");
      return sendJson(res, 200, { device_code: "dc-1", user_code: "ABCD-EFGH", verification_uri: `${base}/activate`, verification_uri_complete: `${base}/activate?code=ABCD-EFGH`, expires_in: 60, interval: 0 });
    }
    if (req.path === "/token" && form.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
      if (++polls < 3) return sendJson(res, 400, { error: "authorization_pending" });
      const token = fakeJwt({ sub: "alice", exp: Math.floor(Date.now() / 1000) + 3600, n: 1 });
      issued.push(token);
      return sendJson(res, 200, { access_token: "opaque-access", id_token: token, refresh_token: "rt-1", expires_in: 3600, token_type: "Bearer" });
    }
    if (req.path === "/token" && form.grant_type === "refresh_token") {
      if (options.refreshOk === false || form.refresh_token !== "rt-1") return sendJson(res, 400, { error: "invalid_grant", error_description: "refresh token revoked" });
      const token = fakeJwt({ sub: "alice", exp: Math.floor(Date.now() / 1000) + 3600, n: 2 });
      issued.push(token);
      return sendJson(res, 200, { access_token: "opaque-access-2", id_token: token, expires_in: 3600 });
    }
    return sendJson(res, 404, {});
  });
  closers.push(server.close);
  return { ...server, issued, polls: () => polls };
}

describe("OIDC", () => {
  it("signs in with the device authorization grant", async () => {
    const oidc = await fakeOidc();
    const broker = await fakeBroker({ auth: { kind: "oidc", issuer: oidc.url, clientId: "islet-cli" }, tokens: [] });
    const realAdd = broker.tokens.add.bind(broker.tokens);
    // the broker accepts whatever the issuer minted
    const originalPush = oidc.issued.push.bind(oidc.issued);
    oidc.issued.push = (...tokens: string[]) => {
      tokens.forEach(realAdd);
      return originalPush(...tokens);
    };
    const env = { ISLET_CONFIG: join(tempDir(), "config.json") };
    const login = await cli(["login", broker.url], { env });
    expect(login.err).toBe(`To sign in, open ${oidc.url}/activate and enter the code ABCD-EFGH\n(or open ${oidc.url}/activate?code=ABCD-EFGH)\nwaiting for you to approve it in the browser…\n`);
    expect(login.code).toBe(0);
    expect(oidc.polls()).toBe(3);
    const entry = Object.values(loadConfig(env.ISLET_CONFIG).instances)[0]!;
    expect(entry).toMatchObject({ url: broker.url, token: oidc.issued[0], refreshToken: "rt-1", issuer: oidc.url, clientId: "islet-cli" });
    expect(Date.parse(entry.expiresAt!)).toBeGreaterThan(Date.now() + 3500_000);
  });

  it("refreshes an expired token before calling, and after a 401", async () => {
    const oidc = await fakeOidc();
    const broker = await fakeBroker({ tokens: [] });
    oidc.issued.push = (...tokens: string[]) => {
      tokens.forEach((t) => broker.tokens.add(t));
      return 0;
    };
    const env = { ISLET_CONFIG: join(tempDir(), "config.json") };
    saveConfig(env.ISLET_CONFIG, {
      current: "b",
      instances: { b: { url: broker.url, token: "stale", refreshToken: "rt-1", expiresAt: new Date(Date.now() - 1000).toISOString(), issuer: oidc.url, clientId: "islet-cli" } },
    });
    expect((await cli(["whoami", "--json"], { env })).code).toBe(0);
    const refreshed = loadConfig(env.ISLET_CONFIG).instances.b!;
    expect(refreshed.token).not.toBe("stale");
    expect(refreshed.refreshToken).toBe("rt-1");
    expect(broker.requests.filter((r) => r.path === "/v1/me").map((r) => r.headers.authorization)).toEqual([`Bearer ${refreshed.token}`]);

    // token not yet expired by the clock, but rejected: refresh once and retry
    broker.tokens.clear();
    saveConfig(env.ISLET_CONFIG, { current: "b", instances: { b: { ...refreshed, expiresAt: new Date(Date.now() + 3600_000).toISOString() } } });
    expect((await cli(["list"], { env })).code).toBe(0);
    expect(loadConfig(env.ISLET_CONFIG).instances.b!.token).not.toBe(refreshed.token);
  });

  it("reports a revoked refresh token", async () => {
    const oidc = await fakeOidc({ refreshOk: false });
    const broker = await fakeBroker({ auth: { kind: "oidc", issuer: oidc.url, clientId: "islet-cli" }, tokens: [] });
    const env = { ISLET_CONFIG: join(tempDir(), "config.json") };
    // no issuer stored: the CLI rediscovers it from the broker's well-known document
    saveConfig(env.ISLET_CONFIG, { current: "b", instances: { b: { url: broker.url, token: "stale", refreshToken: "rt-x", expiresAt: "2000-01-01T00:00:00Z" } } });
    const whoami = await cli(["whoami"], { env });
    expect(whoami.code).toBe(4);
    expect(whoami.err).toBe("error unauthorized: invalid_grant: refresh token revoked; run islet login again\n");
  });
});
