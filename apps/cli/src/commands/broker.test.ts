import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "bun:test";
import type { Environment } from "@hangar/protocol";
import { loadConfig, saveConfig } from "../config.ts";
import { cli, environment, sendError, sendJson, serve, tempDir, type RecordedRequest } from "../test-helpers.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

let jti = 0;
const fakeJwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ ...claims, jti: ++jti })).toString("base64url")}.sig`;

interface FakeBrokerOptions {
  tokens?: string[];
  auth?: { kind: "token" | "oidc"; issuer?: string; clientId?: string };
  /** States the events stream walks through after create/start/stop. */
  script?: (env: Environment) => Partial<Environment>[];
  /** Close the SSE stream after this many events (forces the CLI to poll and reconnect). */
  closeAfter?: number;
}

async function fakeBroker(options: FakeBrokerOptions = {}) {
  const tokens = new Set(options.tokens ?? ["good-token"]);
  const envs = new Map<string, Environment>();
  const deleted = new Map<string, Environment>();
  const pending = new Map<string, Partial<Environment>[]>();
  let overrides: unknown = {};
  const credentials = new Map<string, string>();
  let counter = 0;
  const script =
    options.script ??
    ((env: Environment) =>
      env.state === "pausing" ? [{ state: "paused" }] : [{ state: "provisioning", phase: "image" }, { state: "bootstrapping", phase: "runtimes" }, { state: "ready" }]);

  const sse = async (req: RecordedRequest, res: ServerResponse, envId: string) => {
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
    if (req.path === "/.well-known/hangar") {
      return sendJson(res, 200, { name: "hangar", instanceName: "test broker", protocols: ["hangar/1"], apiBase: "/v1", auth: options.auth ?? { kind: "token" } });
    }
    if (req.path === "/v1/auth/login" && req.method === "POST") {
      const { username, password } = req.body as { username: string; password: string };
      if (username !== "alice" || password !== "s3cret") return sendError(res, 401, "unauthorized", "invalid username or password");
      tokens.add("hgs_session");
      return sendJson(res, 200, { token: "hgs_session", expiresAt: "2099-01-01T00:00:00.000Z", user: { id: "alice", admin: false, via: "session" } });
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !tokens.has(token)) return sendError(res, 401, "unauthorized", "invalid token");
    if (req.path === "/v1/hello" && req.method === "POST") {
      return sendJson(res, 200, {
        protocol: "hangar/1",
        user: { id: "alice", name: "Alice" },
        quotas: { running: 4, total: 20, used: { running: 1, total: 2 } },
        runtimes: [{ name: "t3-server", version: "0.0.40", kind: "ws" }, { name: "sshd", version: "0.1.0", kind: "ssh" }],
      });
    }
    if (req.path === "/v1/templates") return sendJson(res, 200, { items: [{ name: "default", description: "Base image", scope: "shared", ref: "default", tags: [], uses: 0, source: '// base\n{ "image": "alpine:3.20" }' }, { name: "go", scope: "user", ref: "alice/go", tags: [], uses: 0, source: '{ "image": "golang:1.23" }' }] });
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
    if (req.path === "/v1/environments" && req.method === "POST") {
      const body = req.body as { name?: string; template?: string; labels: Record<string, string>; runtimes: (string | { name: string })[]; spec?: { image?: string } };
      if (body.spec?.image === "evil:1") return sendError(res, 403, "policy_denied", "image evil:1 is not allowed by policy", "image");
      const env = environment(`env-${++counter}`, { labels: body.labels, runtimes: body.runtimes.map((r) => (typeof r === "string" ? { name: r } : r)), template: body.template ?? "default", ...(body.name ? { name: body.name } : {}) });
      envs.set(env.envId, env);
      pending.set(env.envId, script(env));
      return sendJson(res, 201, env);
    }
    if (req.path === "/v1/environments") {
      if (req.query.get("deleted") === "1") return sendJson(res, 200, { items: [...deleted.values()] });
      const all = [...envs.values()].filter((e) => !req.query.get("state") || req.query.get("state")!.split(",").includes(e.state));
      const start = Number(req.query.get("cursor") ?? 0);
      const limit = Number(req.query.get("limit") ?? 50);
      const end = start + limit;
      return sendJson(res, 200, { items: all.slice(start, end), ...(end < all.length ? { nextCursor: String(end) } : {}) });
    }
    const recreate = /^\/v1\/environments\/([^/:]+):recreate$/.exec(req.path);
    if (recreate && req.method === "POST") {
      const gone = deleted.get(recreate[1]!);
      if (!gone) return sendError(res, 404, "not_found", `no recently deleted environment ${recreate[1]}`);
      const env = environment(`env-${++counter}`, { labels: gone.labels, runtimes: gone.runtimes, template: gone.template ?? "default" });
      envs.set(env.envId, env);
      pending.set(env.envId, script(env));
      return sendJson(res, 202, env);
    }
    const match = /^\/v1\/environments\/([^/:]+)(?::(\w+))?(\/events)?$/.exec(req.path);
    // An {id} is an envId or a name, as on the broker.
    const env = match ? (envs.get(match[1]!) ?? [...envs.values()].find((e) => e.name === decodeURIComponent(match[1]!))) : undefined;
    if (!match || !env) return sendError(res, 404, "not_found", `environment ${match?.[1]} not found`);
    const [, , action, events] = match as unknown as [string, string, string | undefined, string | undefined];
    const envId = env.envId;
    if (events) return sse(req, res, envId);
    if (action === "resume" || action === "pause") {
      const next = { ...env, state: action === "resume" ? "pending" : "pausing", phase: undefined } as Environment;
      envs.set(envId, next);
      pending.set(envId, script(next));
      return sendJson(res, 200, next);
    }
    if (action === "connect") {
      return sendJson(res, 200, {
        endpoints: [
          { runtime: "t3-server", kind: "ws", url: `wss://gw.example/e/${envId}/t3-server/`, token: "gw-token", expiresAt: "2026-01-01T00:15:00Z" },
          {
            runtime: "sshd",
            kind: "ssh",
            host: "10.0.0.5",
            port: 2222,
            user: "dev",
            jump: "bastion.example",
            hostKey: "ssh-ed25519 AAAAhostkey",
            credential: { type: "cert", value: "ssh-ed25519-cert-v01@openssh.com AAAAcert", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----" },
          },
        ],
      });
    }
    if (req.method === "DELETE") {
      envs.delete(envId);
      const gone = { ...env, state: "deleted" as const, deletedAt: new Date().toISOString(), deletedBy: "alice", deletedReason: "user" as const };
      deleted.set(envId, gone);
      return sendJson(res, 200, gone);
    }
    return sendJson(res, 200, env);
  });
  closers.push(server.close);
  return { ...server, envs, credentials, tokens, get overrides() {
    return overrides;
  } };
}

async function loggedIn(options: FakeBrokerOptions = {}) {
  const broker = await fakeBroker(options);
  const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
  const login = await cli(["login", broker.url, "--token", "good-token"], { env });
  expect(login).toMatchObject({ code: 0, err: "" });
  return { broker, env };
}

describe("hangar against a broker", () => {
  it("logs in with a token, stores it 0600 and says hello", async () => {
    const { broker, env } = await loggedIn();
    const host = new URL(broker.url).host;
    expect(loadConfig(env.HANGAR_CONFIG)).toEqual({ current: host, servers: { [host]: { url: broker.url, token: "good-token" } } });
    expect(statSync(env.HANGAR_CONFIG).mode & 0o777).toBe(0o600);

    const hello = await cli(["hello"], { env });
    expect(hello.out).toContain("user      Alice (alice)");
    expect(hello.out).toContain("running   1/4");
    expect(hello.out).toMatch(/RUNTIME\s+VERSION\s+KIND\nt3-server\s+0\.0\.40\s+ws/);
    expect(JSON.parse((await cli(["hello", "--json"], { env })).out).protocol).toBe("hangar/1");
    expect(broker.requests.find((r) => r.path === "/v1/hello")?.body).toMatchObject({ protocols: ["hangar/1"], client: { name: "hangar-cli" } });

    const templates = await cli(["templates"], { env });
    expect(templates.out).toMatch(/NAME\s+IMAGE\s+DESCRIPTION\ndefault\s+alpine:3\.20\s+Base image\nalice\/go\s+golang:1\.23/);
  });

  it("reads the token from stdin and refuses a bad one without saving", async () => {
    const broker = await fakeBroker();
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    const bad = await cli(["login", broker.url], { env, stdin: "wrong\n" });
    expect(bad.code).toBe(1);
    expect(bad.err).toBe("error unauthorized: invalid token\nhint: run hangar login <url> to sign in again\n");
    expect(existsSync(env.HANGAR_CONFIG)).toBe(false);
    expect((await cli(["login", broker.url, "--name", "dev"], { env, stdin: "good-token\n" })).out).toBe("logged in to test broker as Alice (alice) (server dev)\n");
    expect(loadConfig(env.HANGAR_CONFIG).current).toBe("dev");
  });

  it("logs in with a username and password and stores the session", async () => {
    const broker = await fakeBroker();
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    const bad = await cli(["login", broker.url, "--username", "alice", "--password-stdin"], { env, stdin: "nope\n" });
    expect(bad.err).toBe("error unauthorized: invalid username or password\nhint: run hangar login <url> to sign in again\n");
    const ok = await cli(["login", broker.url, "--username", "alice", "--password-stdin"], { env, stdin: "s3cret\n" });
    expect(ok).toMatchObject({ code: 0, out: "logged in to test broker as Alice (alice) (server " + new URL(broker.url).host + ")\n" });
    expect(broker.requests.filter((r) => r.path === "/v1/auth/login").at(-1)?.body).toEqual({ username: "alice", password: "s3cret" });
    const host = new URL(broker.url).host;
    expect(loadConfig(env.HANGAR_CONFIG).servers[host]).toEqual({ url: broker.url, token: "hgs_session", expiresAt: "2099-01-01T00:00:00.000Z" });
    expect((await cli(["hello"], { env })).code).toBe(0);
  });

  it("creates with --wait, following SSE to ready with a live status line", async () => {
    const { broker, env } = await loggedIn();
    const spec = join(tempDir(), "devcontainer.json");
    writeFileSync(spec, `// comment\n{ "image": "python:3.12", "postCreateCommand": "uv sync", }`);
    const created = await cli(
      ["create", "--template", "python", "--repo", "https://git.example/a.git", "--ref", "main", "--no-repo-config", "-f", spec, "--runtime", "t3-server@>=0.0.40", "--label", "team=core", "--provider", "docker", "--wait", "--json"],
      { env },
    );
    expect(created.code).toBe(0);
    expect(JSON.parse(created.out)).toMatchObject({ envId: "env-1", state: "ready", labels: { team: "core" } });
    expect(created.err).toBe("env-1  pending\nenv-1  provisioning (image)\nenv-1  bootstrapping (runtimes)\nenv-1  ready\n");
    const body = broker.requests.find((r) => r.method === "POST" && r.path === "/v1/environments")!.body;
    expect(body).toMatchObject({
      template: "python",
      spec: { image: "python:3.12", postCreateCommand: "uv sync" },
      repo: { url: "https://git.example/a.git", ref: "main" },
      useRepoConfig: false,
      runtimes: [{ name: "t3-server", version: ">=0.0.40" }],
      labels: { team: "core" },
      provider: "docker",
    });
    expect((body as { requestId: string }).requestId).toMatch(/^[0-9a-f-]{36}$/);

    const tty = await cli(["create", "--wait"], { env, tty: true });
    expect(tty.err).toContain("\r\x1b[2Kenv-2  ready\n");
    expect(tty.out).toMatch(/^name\s+env-2\nenvId\s+env-2\nstate\s+ready\n/);
  });

  it("polls and reconnects when the event stream drops", async () => {
    const { env } = await loggedIn({ closeAfter: 2 });
    const created = await cli(["create", "--wait"], { env });
    expect(created.code).toBe(0);
    expect(created.err.trim().split("\n").at(-1)).toBe("env-1  ready");
  });

  it("fails --wait with the environment's message", async () => {
    const { env } = await loggedIn({ script: () => [{ state: "bootstrapping", phase: "runtimes" }, { state: "failed", phase: "runtimes", message: "t3-server health check failed" }] });
    const created = await cli(["create", "--wait"], { env });
    expect(created.code).toBe(1);
    expect(created.err).toMatch(/error internal: environment env-1 failed during runtimes: t3-server health check failed\n$/);
  });

  it("renders broker errors with code and path", async () => {
    const { env } = await loggedIn();
    const denied = await cli(["create", "--image", "evil:1"], { env });
    expect(denied).toMatchObject({ code: 1, out: "" });
    expect(denied.err).toBe("error policy_denied: image evil:1 is not allowed by policy (at image)\n");
    expect((await cli(["status", "env-404"], { env })).err).toBe("error not_found: environment env-404 not found\n");
    const down = await cli(["list"], { env: { HANGAR_URL: "http://127.0.0.1:1", HANGAR_TOKEN: "x" } });
    expect(down.err).toMatch(/^error backend_unavailable: cannot reach broker at http:\/\/127\.0\.0\.1:1/);
  });

  it("lists, shows, streams, stops, starts and deletes", async () => {
    const { broker, env } = await loggedIn();
    await cli(["create", "--runtime", "t3-server"], { env });
    const list = await cli(["list", "--all"], { env });
    expect(list.out).toMatch(/^NAME\s+ENV\s+STATE\s+OWNER\s+PROVIDER\s+TEMPLATE\s+AGE\nenv-1\s+env-1\s+pending\s+alice\s+docker\s+default\s+\d+s\n$/);
    expect(broker.requests.find((r) => r.path === "/v1/environments" && r.method === "GET")?.query.get("all")).toBe("1");
    expect(JSON.parse((await cli(["list", "--json"], { env })).out)).toHaveLength(1);

    const status = await cli(["status", "env-1"], { env });
    expect(status.out).toMatch(/runtimes\s+t3-server/);

    const stopped = await cli(["stop", "env-1", "--wait"], { env });
    expect(stopped.out).toBe("env-1  paused\n");
    const started = await cli(["start", "env-1", "--wait", "--json"], { env });
    expect(JSON.parse(started.out).state).toBe("ready");


    const deleted = await cli(["delete", "env-1", "--keep-disk"], { env });
    expect(deleted.out).toBe("env-1  deleted (disk kept)\n");
    expect(broker.requests.find((r) => r.method === "DELETE")?.query.get("keepDisk")).toBe("1");
  });

  it("deletes by name, and --json gives the envId the broker deleted", async () => {
    const { env } = await loggedIn();
    const created = JSON.parse((await cli(["create", "--name", "my-app", "--json"], { env })).out) as Environment;
    expect([created.name, created.envId]).toEqual(["my-app", expect.stringMatching(/^env-/)]);
    const deleted = await cli(["delete", "my-app", "--json"], { env });
    expect(JSON.parse(deleted.out)).toEqual({ envId: created.envId, name: "my-app", state: "deleted" });
    expect((await cli(["delete", "my-app"], { env })).code).toBe(1);
  });

  it("streams events until deleted", async () => {
    const { broker, env } = await loggedIn({ script: () => [{ state: "ready" }, { state: "deleted" }] });
    await cli(["create"], { env });
    const events = await cli(["events", "env-1"], { env });
    expect(events.code).toBe(0);
    expect(events.out.trim().split("\n").map((line) => line.split("  ").slice(1).join("  "))).toEqual(["env-1  pending", "env-1  ready", "env-1  deleted"]);
    expect(broker.requests.filter((r) => r.path.endsWith("/events"))).toHaveLength(1);
  });

  it("filters and pages the list, lists recently deleted environments and recreates one", async () => {
    const { broker, env } = await loggedIn();
    for (let i = 0; i < 3; i++) await cli(["create"], { env });
    const first = await cli(["list", "--limit", "2", "--state", "pending,ready", "--label", "team=core", "--label", "repo=x", "--search", "env", "--template", "default"], { env });
    expect(first.out.trim().split("\n")).toHaveLength(3);
    expect(first.err).toBe("showing the first 2; --page-all lists every page\n");
    const query = broker.requests.filter((r) => r.path === "/v1/environments" && r.method === "GET").at(-1)!.query;
    expect([query.get("limit"), query.get("state"), query.getAll("label"), query.get("q"), query.get("template")]).toEqual(["2", "pending,ready", ["team=core", "repo=x"], "env", "default"]);
    expect((await cli(["list", "--limit", "2", "--page-all"], { env })).out.trim().split("\n")).toHaveLength(4);
    expect(JSON.parse((await cli(["list", "--limit", "1", "--json"], { env })).out)).toHaveLength(3);
    expect((await cli(["list", "--limit", "500"], { env })).err).toMatch(/--limit must be 1 to 200/);
    expect((await cli(["list", "--label", "nope"], { env })).err).toMatch(/label nope must be key=value/);

    await cli(["delete", "env-2"], { env });
    const gone = await cli(["list", "--deleted"], { env });
    expect(gone.out).toMatch(/^NAME\s+ENV\s+OWNER\s+TEMPLATE\s+DELETED\s+BY\nenv-2\s+env-2\s+alice\s+default\s+\d+s\s+alice\n$/);
    const recreated = await cli(["recreate", "env-2", "--json"], { env });
    expect(JSON.parse(recreated.out)).toMatchObject({ envId: "env-4", template: "default" });
    expect((await cli(["recreate", "env-9"], { env })).err).toBe("error not_found: no recently deleted environment env-9\n");
  });

  it("prints endpoints, opens a browser and execs ssh with the certificate", async () => {
    const { env } = await loggedIn();
    await cli(["create"], { env });
    const table = await cli(["connect", "env-1"], { env });
    expect(table.out).toMatch(/t3-server\s+ws\s+wss:\/\/gw\.example\/e\/env-1\/t3-server\/\s+2026-01-01T00:15:00Z/);
    expect(table.out).toMatch(/sshd\s+ssh\s+dev@10\.0\.0\.5:2222 via bastion\.example/);
    expect(JSON.parse((await cli(["connect", "env-1", "--json", "--runtime", "t3-server"], { env })).out).endpoints).toHaveLength(1);

    const dir = tempDir();
    const record = join(dir, "record.json");
    const script = join(dir, "fake.mjs");
    writeFileSync(
      script,
      `import { readFileSync, statSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const files = {};
for (const flag of ["-i"]) files.key = args[args.indexOf(flag) + 1];
for (const opt of args.filter((a) => a.includes("="))) { const [k, v] = opt.split("="); if (k === "CertificateFile" || k === "UserKnownHostsFile") files[k] = v; }
const read = (p) => ({ text: readFileSync(p, "utf8"), mode: statSync(p).mode & 0o777 });
writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ args, key: read(files.key), cert: read(files.CertificateFile), knownHosts: read(files.UserKnownHostsFile), dirMode: statSync(files.key.replace(/\\/id$/, "")).mode & 0o777 }));
process.exit(3);
`,
    );
    const ssh = await cli(["connect", "env-1", "--ssh", "--", "uptime"], { env: { ...env, HANGAR_SSH: `${process.execPath} ${script}`, FAKE_RECORD: record } });
    expect(ssh.code).toBe(3);
    const seen = JSON.parse(readFileSync(record, "utf8"));
    expect(seen.args.slice(-6)).toEqual(["-p", "2222", "-J", "bastion.example", "dev@10.0.0.5", "uptime"]);
    expect(seen.args).toContain("StrictHostKeyChecking=yes");
    expect(seen.key).toEqual({ text: "-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----\n", mode: 0o600 });
    expect(seen.cert).toEqual({ text: "ssh-ed25519-cert-v01@openssh.com AAAAcert\n", mode: 0o600 });
    expect(seen.knownHosts).toEqual({ text: "[10.0.0.5]:2222 ssh-ed25519 AAAAhostkey\n", mode: 0o600 });
    expect(seen.dirMode).toBe(0o700);
    expect(existsSync(seen.args[seen.args.indexOf("-i") + 1])).toBe(false);

    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(process.env.FAKE_RECORD, process.argv[2]);`);
    const open = await cli(["connect", "env-1", "--open"], { env: { ...env, BROWSER: `${process.execPath} ${script}`, FAKE_RECORD: record } });
    expect(open.out).toBe("https://gw.example/e/env-1/t3-server/?hangar_token=gw-token\n");
    expect(readFileSync(record, "utf8")).toBe("https://gw.example/e/env-1/t3-server/?hangar_token=gw-token");
  });

  it("manages overrides and credentials", async () => {
    const { broker, env } = await loggedIn();
    const file = join(tempDir(), "overrides.jsonc");
    writeFileSync(file, `{ "remoteEnv": { "EDITOR": "vim" }, // mine\n }`);
    expect((await cli(["overrides", "set", "-f", file], { env })).out).toBe("overrides saved\n");
    expect(broker.overrides).toEqual({ remoteEnv: { EDITOR: "vim" } });
    expect(JSON.parse((await cli(["overrides", "get"], { env })).out)).toEqual({ remoteEnv: { EDITOR: "vim" } });
    expect((await cli(["overrides", "clear"], { env })).out).toBe("overrides cleared\n");
    expect(broker.overrides).toEqual({});

    expect((await cli(["credentials", "set", "gitlab-token", "--value-stdin"], { env, stdin: "s3cret\n" })).out).toBe("credential gitlab-token saved\n");
    expect(broker.credentials.get("gitlab-token")).toBe("s3cret");
    expect((await cli(["credentials", "list"], { env })).out).toMatch(/NAME\s+UPDATED\ngitlab-token\s+2026-01-01T00:00:00Z/);
    expect((await cli(["credentials", "delete", "gitlab-token"], { env })).out).toBe("credential gitlab-token deleted\n");
    expect(broker.credentials.size).toBe(0);
    expect((await cli(["credentials", "frob"], { env })).err).toMatch(/^error usage: unknown credentials action frob/);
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
      expect(form.client_id).toBe("hangar-cli");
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
  it("logs in with the device authorization grant", async () => {
    const oidc = await fakeOidc();
    const broker = await fakeBroker({ auth: { kind: "oidc", issuer: oidc.url, clientId: "hangar-cli" }, tokens: [] });
    const realAdd = broker.tokens.add.bind(broker.tokens);
    // the broker accepts whatever the issuer minted
    const originalPush = oidc.issued.push.bind(oidc.issued);
    oidc.issued.push = (...tokens: string[]) => {
      tokens.forEach(realAdd);
      return originalPush(...tokens);
    };
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    const login = await cli(["login", broker.url], { env });
    expect(login.err).toBe(`To sign in, open ${oidc.url}/activate and enter the code ABCD-EFGH\n(or open ${oidc.url}/activate?code=ABCD-EFGH)\nwaiting for approval…\n`);
    expect(login.code).toBe(0);
    expect(oidc.polls()).toBe(3);
    const entry = Object.values(loadConfig(env.HANGAR_CONFIG).servers)[0]!;
    expect(entry).toMatchObject({ url: broker.url, token: oidc.issued[0], refreshToken: "rt-1", issuer: oidc.url, clientId: "hangar-cli" });
    expect(Date.parse(entry.expiresAt!)).toBeGreaterThan(Date.now() + 3500_000);
  });

  it("refreshes an expired token before calling, and after a 401", async () => {
    const oidc = await fakeOidc();
    const broker = await fakeBroker({ tokens: [] });
    oidc.issued.push = (...tokens: string[]) => {
      tokens.forEach((t) => broker.tokens.add(t));
      return 0;
    };
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    saveConfig(env.HANGAR_CONFIG, {
      current: "b",
      servers: { b: { url: broker.url, token: "stale", refreshToken: "rt-1", expiresAt: new Date(Date.now() - 1000).toISOString(), issuer: oidc.url, clientId: "hangar-cli" } },
    });
    expect((await cli(["hello"], { env })).code).toBe(0);
    const refreshed = loadConfig(env.HANGAR_CONFIG).servers.b!;
    expect(refreshed.token).not.toBe("stale");
    expect(refreshed.refreshToken).toBe("rt-1");
    expect(broker.requests.filter((r) => r.path === "/v1/hello").map((r) => r.headers.authorization)).toEqual([`Bearer ${refreshed.token}`]);

    // token not yet expired by the clock, but rejected: refresh once and retry
    broker.tokens.clear();
    saveConfig(env.HANGAR_CONFIG, { current: "b", servers: { b: { ...refreshed, expiresAt: new Date(Date.now() + 3600_000).toISOString() } } });
    expect((await cli(["list"], { env })).code).toBe(0);
    expect(loadConfig(env.HANGAR_CONFIG).servers.b!.token).not.toBe(refreshed.token);
  });

  it("reports a revoked refresh token", async () => {
    const oidc = await fakeOidc({ refreshOk: false });
    const broker = await fakeBroker({ auth: { kind: "oidc", issuer: oidc.url, clientId: "hangar-cli" }, tokens: [] });
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    // no issuer stored: the CLI rediscovers it from the broker's well-known document
    saveConfig(env.HANGAR_CONFIG, { current: "b", servers: { b: { url: broker.url, token: "stale", refreshToken: "rt-x", expiresAt: "2000-01-01T00:00:00Z" } } });
    const hello = await cli(["hello"], { env });
    expect(hello.code).toBe(1);
    expect(hello.err).toBe("error unauthorized: invalid_grant: refresh token revoked; run hangar login again\n");
  });
});
