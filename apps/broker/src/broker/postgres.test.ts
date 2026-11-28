import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Environment } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker } from "../server.ts";
import { api, startPostgresContainer, tempDir, testConfig, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { postgresDb } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";
import { secretBox } from "./secretbox.ts";
import { Store } from "./store.ts";

const NAME = `hangar-test-broker-pg-${process.pid}`;
const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const dockerOk = docker("info").status === 0;
if (!dockerOk) console.warn("postgres.test.ts: Docker is unavailable, skipping the real Postgres test (the rest of the suite uses PGlite)");

let url = "";

describe.skipIf(!dockerOk)("against a real Postgres server", () => {
  beforeAll(async () => {
    url = await startPostgresContainer(NAME);
  }, 120_000);

  afterAll(() => {
    docker("rm", "-f", NAME);
  });

  it("migrates once from concurrent replicas, refuses a wrong key, and runs the broker", async () => {
    const key = randomBytes(32);
    const replicas = [postgresDb(url), postgresDb(url), postgresDb(url)];
    const stores = await Promise.all(replicas.map((db) => Store.open(db, secretBox(key))));
    const { rows } = await replicas[0]!.query<{ version: number }>("select version from schema_migrations order by version");
    expect(rows.map((r) => r.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    await stores[0]!.setCredential("alice", "gitlab", "glpat-1");
    expect(await stores[1]!.getCredential("alice", "gitlab")).toBe("glpat-1");
    const raw = await replicas[0]!.query<{ value: string }>("select value from credentials");
    expect(raw.rows[0]!.value).not.toContain("glpat");
    const keys = await Promise.all(stores.map((s) => s.signingKey(async () => JSON.stringify({ kid: randomBytes(4).toString("hex") }))));
    expect(new Set(keys).size).toBe(1);
    await replicas[0]!.query("delete from signing_keys");
    await Promise.all(stores.map((s) => s.close()));
    await expect(Store.open(postgresDb(url, { max: 1 }), secretBox(randomBytes(32)))).rejects.toThrow(/encryption key does not match/);

    const config = testConfig(tempDir(), { database: { url }, encryptionKey: key.toString("base64") });
    // One provider behind both replicas, as a real backend would be.
    const options = { providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: testPolicy(), templates: testTemplates(), reaper: false };
    const [one, two] = [await startBroker(config, options), await startBroker(config, options)];
    try {
      const { body: env, status } = await api(one.url, TOKENS.alice)<Environment>("POST", "/v1/environments", { requestId: "pg-1", labels: { a: "b" } });
      expect(status).toBe(202);
      const seen = await api(two.url, TOKENS.alice)<{ items: Environment[] }>("GET", "/v1/environments");
      expect(seen.body.items.map((e) => e.envId)).toContain(env.envId);
      expect((await one.broker.store.getEnv(env.envId))!.labels).toEqual({ a: "b" });
      expect(one.broker.signer.jwks).toEqual(two.broker.signer.jwks);
    } finally {
      await one.close();
      await two.close();
    }
  });
});
