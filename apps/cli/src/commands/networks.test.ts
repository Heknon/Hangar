import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Policy, type Environment } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { testBroker, testPolicy, TOKENS } from "../../../broker/src/testkit.ts";
import { cli, tempDir } from "../test-helpers.ts";

/** islet network, move and fork --provider against a real broker; network hosts and identity token inside. */

let t: Awaited<ReturnType<typeof testBroker>>;
const as = (token: string) => ({ env: { ISLET_URL: t.url, ISLET_TOKEN: token } });
const alice = () => as(TOKENS.alice);
const credentials: Record<string, string> = {};

beforeAll(async () => {
  t = await testBroker({
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })), far: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    // A move and a fork onto another provider carry a light snapshot.
    policy: Policy.parse({ ...testPolicy({ running: 20, total: 20 }), snapshots: { enabled: true } }),
  });
  for (const name of ["api", "db"]) {
    const env = (await t.as(TOKENS.alice)<Environment>("POST", "/v1/environments", { template: "default", name, provider: "local" })).body;
    // Paused, with a snapshot uploaded with its credential as init does: a move or a light fork starts from it.
    credentials[name] = `islv_${name.padEnd(43, "c")}`;
    await t.broker.store.setEnvToken(env.envId, new Bun.CryptoHasher("sha256").update(credentials[name]!).digest("hex"));
    const upload = await fetch(`${t.url}/v1/environment/snapshot?reason=manual`, { method: "PUT", headers: { authorization: `Bearer ${credentials[name]}`, "content-type": "application/gzip" }, body: "archive" });
    expect(upload.status).toBe(201);
    expect((await t.as(TOKENS.alice)("POST", `/v1/environments/${name}:pause`, {})).status).toBe(202);
  }
}, 30_000);
afterAll(() => t.close());

describe("islet network", () => {
  it("makes a network, adds members, exposes a port, shows status and takes it all down", async () => {
    expect(await cli(["network", "create", "staging"], alice())).toMatchObject({ code: 0, out: "made network staging\nnext: islet network add staging <env>\n" });
    expect((await cli(["network", "create", "staging"], alice())).code).toBe(1);
    const added = await cli(["network", "add", "staging", "api"], alice());
    expect(added).toMatchObject({ code: 0, out: "api is in network staging as api.staging.islet\nnext: islet network expose api <port>, so its peers can reach a port\nnext: islet network status staging\n" });
    expect(JSON.parse((await cli(["network", "add", "staging", "db", "--json"], alice())).out).members.map((m: { name: string }) => m.name).sort()).toEqual(["api", "db"]);
    expect(await cli(["network", "expose", "db", "5432"], alice())).toMatchObject({ code: 0, out: "db exposes port 5432 to network staging; exposed: staging: 5432\n" });
    expect(JSON.parse((await cli(["network", "expose", "db", "6379", "--json"], alice())).out)).toMatchObject({ env: "db", ports: [5432, 6379], networks: [{ name: "staging", ports: [5432, 6379] }] });
    expect(JSON.parse((await cli(["network", "unexpose", "db", "6379", "--json"], alice())).out)).toMatchObject({ env: "db", ports: [5432] });
    // In a second network, a port says which network it is for; the first network's members do not get it.
    expect((await cli(["network", "create", "ops"], alice())).code).toBe(0);
    expect((await cli(["network", "add", "ops", "db"], alice())).code).toBe(0);
    const which = await cli(["network", "expose", "db", "9100"], alice());
    expect([which.code, which.err]).toEqual([1, expect.stringContaining("db is in networks ops, staging: say which one the port is for (--network)")]);
    expect(await cli(["network", "expose", "db", "9100", "--network", "ops"], alice())).toMatchObject({ code: 0, out: "db exposes port 9100 to network ops; exposed: ops: 9100; staging: 5432\n" });
    expect(await cli(["network", "unexpose", "db", "9100", "--network", "ops"], alice())).toMatchObject({ code: 0, out: "db no longer exposes port 9100 to network ops; exposed: staging: 5432\n" });
    expect((await cli(["network", "delete", "ops", "-y"], alice())).code).toBe(0);
    expect((await cli(["network", "expose", "db", "99999"], alice())).code).toBe(2);
    // Someone without the admin role on them may not.
    expect((await cli(["network", "expose", "alice/db", "80"], as(TOKENS.bob))).code).not.toBe(0);

    const status = await cli(["network", "status", "staging"], alice());
    expect(status.code).toBe(0);
    expect(status.out).toContain("network  staging");
    expect(status.out).toMatch(/MEMBER +NAME INSIDE +PORTS +PROVIDER +JOINED +NAMES IN\n/);
    expect(status.out).toMatch(/db +db\.staging\.islet +5432 +local +not yet +-/);
    expect(JSON.parse((await cli(["network", "status", "staging", "--json"], alice())).out).name).toBe("staging");

    const list = await cli(["network", "list"], alice());
    expect(list.out).toMatch(/^NETWORK +OWNER +MEMBERS +SINCE\nstaging +\S+ +2 /);
    expect(JSON.parse((await cli(["network", "list", "--json"], alice())).out).items).toHaveLength(1);
    expect(await cli(["network", "list"], as(TOKENS.bob))).toMatchObject({ code: 0, err: "no networks yet\nnext: islet network create <name>\n" });

    expect((await cli(["network", "remove", "staging", "api"], alice())).code).toBe(2);
    expect(JSON.parse((await cli(["network", "remove", "staging", "api", "--yes", "--json"], alice())).out)).toEqual({ network: "staging", env: "api", removed: true });
    expect(await cli(["network", "delete", "staging", "--yes"], alice())).toMatchObject({ code: 0, out: "deleted network staging\n" });
    expect(JSON.parse((await cli(["network", "list", "--json"], alice())).out).items).toEqual([]);
    expect((await cli(["network", "delete", "staging", "--yes", "--json"], alice())).code).toBe(3);
  });
});

describe("islet move", () => {
  it("says what a move carries, then moves keeping the envId", async () => {
    const before = await t.as(TOKENS.alice)<Environment>("GET", "/v1/environments/api");
    expect((await cli(["move", "api"], alice())).code).toBe(2);
    // It waits for the move; there is no --no-wait, and the help says what a move does, no more.
    const help = await cli(["move", "--help"], alice());
    expect(help.out + help.err).toContain("Move an environment to another provider: it keeps its envId");
    expect(help.out + help.err).not.toMatch(/or region|no-wait/);
    expect((await cli(["move", "api", "--provider", "far", "--no-wait", "--yes"], alice())).code).toBe(2);
    const dry = await cli(["move", "api", "--provider", "far", "--dry-run"], alice());
    expect(dry.err).toBe("");
    expect(dry.code).toBe(0);
    // What it carries is what this one has: no repository, so a warning that the rest of /workspace stays behind.
    expect(dry.out).toStartWith("would move api from local to far: it carries what its runtimes keep\n");
    expect(dry.out).toContain("It has no repository, so nothing else in /workspace is carried: files written there stay behind, and are deleted with the old copy once the move is done. Copy out what you need first.");
    expect(dry.out).toEndWith("next: islet move api --provider far\n");
    expect(JSON.parse((await cli(["move", "api", "--provider", "far", "--dry-run", "--json"], alice())).out)).toMatchObject({ envId: before.body.envId, from: "local", to: "far", dryRun: true });
    // Without a terminal it asks for --yes.
    expect((await cli(["move", "api", "--provider", "far"], alice())).code).toBe(2);
    expect((await cli(["move", "api", "--provider", "local", "--yes"], alice())).code).toBe(1);
    const moved = await cli(["move", "api", "--provider", "far", "--yes", "--json"], alice());
    expect(moved.code).toBe(0);
    expect(JSON.parse(moved.out)).toMatchObject({ envId: before.body.envId, from: "local", to: "far", environment: { envId: before.body.envId, state: "ready", provider: "far" } });
  }, 30_000);
});

describe("islet fork --provider", () => {
  it("forks onto another provider, lightly, and says why", async () => {
    const forked = await cli(["fork", "db", "db-far", "--provider", "far"], alice());
    expect(forked.code).toBe(0);
    expect(forked.err).toContain("A fork onto another provider (far) is light: a disk cannot cross providers.");
    expect(forked.err).toContain("fork copies what its runtimes keep (fork from a light snapshot)");
    expect(forked.err).toContain("It has no repository, so nothing else in /workspace is carried: files written there stay behind, in db.");
    expect(forked.out).toStartWith("db-far is ready, forked from db with what its runtimes keep\n");
    expect((await t.as(TOKENS.alice)<Environment>("GET", "/v1/environments/db-far")).body.provider).toBe("far");
  }, 30_000);
});

describe("inside an environment", () => {
  const dir = tempDir();
  const inside = (extra: Record<string, string> = {}) => ({ env: { ISLET_ENV_ID: "env-x", ISLET_RUN_DIR: dir, ISLET_PEERS: join(dir, "hosts"), ISLET_IDENTITY_TOKEN_FILE: join(dir, "token"), ISLET_ACCESS_FILE: join(dir, "access.json"), ...extra } });

  it("network hosts prints the peers' names, or says there are none", async () => {
    expect((await cli(["network", "hosts"], inside())).code).toBe(3);
    writeFileSync(join(dir, "hosts"), "127.77.0.2\tdb.staging.islet\n127.77.0.3\tcache.staging.islet\n");
    expect(await cli(["network", "hosts"], inside())).toMatchObject({ code: 0, out: "127.77.0.2\tdb.staging.islet\n127.77.0.3\tcache.staging.islet\n" });
    expect(JSON.parse((await cli(["network", "hosts", "--json"], inside())).out)).toEqual([
      { address: "127.77.0.2", names: ["db.staging.islet"] },
      { address: "127.77.0.3", names: ["cache.staging.islet"] },
    ]);
    writeFileSync(join(dir, "hosts"), "");
    expect(await cli(["network", "hosts"], inside())).toMatchObject({ code: 0, out: "", err: "this environment's networks have no other members yet\n" });
  });

  it("identity token prints the kept token, or one for another audience from the broker", async () => {
    mkdirSync(dir, { recursive: true });
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = (exp: number) => `${b64({ alg: "RS256" })}.${b64({ sub: "env:alice/env-x", aud: "islet", exp: Math.floor(exp / 1000) })}.sig`;
    const fresh = jwt(Date.now() + 10 * 60_000);
    writeFileSync(join(dir, "token"), `${fresh}\n`);
    expect(await cli(["identity", "token"], inside())).toMatchObject({ code: 0, out: `${fresh}\n` });
    // A kept token that expired (its runtime stopped refreshing it) is not printed: the broker is asked, and without
    // a credential it says so.
    writeFileSync(join(dir, "token"), `${jwt(Date.now() - 60 * 60_000)}\n`);
    expect((await cli(["identity", "token"], inside())).code).toBe(4);
    expect((await cli(["identity", "token", "--audience", "has space"], inside())).code).toBe(2);
    // For another audience it asks the broker with the environment's own credential.
    expect((await cli(["identity", "token", "--audience", "sts.amazonaws.com"], inside())).code).toBe(4);
    const env = (await t.as(TOKENS.alice)<Environment>("GET", "/v1/environments/db")).body;
    writeFileSync(join(dir, "access.json"), JSON.stringify({ url: t.url, token: credentials.db }));
    // With one, the expired kept token gives way to a fresh one from the broker.
    const renewed = (await cli(["identity", "token"], inside())).out.trim();
    expect(JSON.parse(Buffer.from(renewed.split(".")[1]!, "base64url").toString())).toMatchObject({ aud: "islet", sub: `env:alice/${env.envId}` });
    expect(JSON.parse(Buffer.from(renewed.split(".")[1]!, "base64url").toString()).exp * 1000).toBeGreaterThan(Date.now());
    const minted = await cli(["identity", "token", "--audience", "sts.amazonaws.com", "--json"], inside());
    expect(minted.code).toBe(0);
    const { token, audience, expiresAt } = JSON.parse(minted.out) as { token: string; audience: string; expiresAt: string };
    expect(audience).toBe("sts.amazonaws.com");
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ aud: "sts.amazonaws.com", sub: `env:alice/${env.envId}`, env_id: env.envId, env_name: "db", owner: "alice" });
  });
});
