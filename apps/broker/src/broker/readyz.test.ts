import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { Policy, type Readiness } from "@islet/protocol";
import { capturingLogger, LEAK_SECRETS } from "@islet/telemetry/testing";
import { testBroker, testDb, testPolicy } from "../testkit.ts";
import type { Db } from "./db.ts";
import { filesystemStore, type SnapshotStore } from "./snapshot-store.ts";

const withSnapshots = () => Policy.parse({ ...testPolicy(), snapshots: { enabled: true } });
const METRICS_TOKEN = "metrics-token-0123456789";

/** A database whose readiness query can be made to fail or hang after the broker has started. */
function flakyDb(): Db & { mode: "ok" | "down" | "hang"; probes: number } {
  const inner = testDb();
  const db = {
    mode: "ok" as "ok" | "down" | "hang",
    probes: 0,
    query: inner.query,
    transaction: inner.transaction,
    close: inner.close,
    probe: (text: string) => {
      db.probes++;
      if (text !== "select 1") return inner.query(text);
      if (db.mode === "down") return Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9:5432"));
      if (db.mode === "hang") return new Promise<never>(() => {});
      return inner.query(text);
    },
  };
  return db as Db & { mode: "ok" | "down" | "hang"; probes: number };
}

async function readyz(url: string, token?: string) {
  const response = await fetch(`${url}/readyz`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  return { status: response.status, text: await response.clone().text(), body: (await response.json()) as Readiness };
}

const failingStore = (): SnapshotStore => ({
  kind: "s3",
  put: async () => undefined,
  get: async () => undefined,
  delete: async () => undefined,
  prepare: async () => undefined,
  check: async () => {
    throw new Error(`S3 GET failed: 403 SignatureDoesNotMatch for AWS_SECRET_ACCESS_KEY=${LEAK_SECRETS.awsSecretAccessKey} with ${LEAK_SECRETS.awsAccessKeyId}`);
  },
});

describe("GET /readyz", () => {
  it("is ready when Postgres answers and the key matches, and skips the snapshot store when snapshots are off", async () => {
    const t = await testBroker();
    try {
      const { status, body } = await readyz(t.url);
      expect(status).toBe(200);
      expect(body).toEqual({ ready: true, checks: { postgres: "ok", encryptionKey: "ok", snapshotStore: "skipped" }, ticks: { state: "in-process" } });
    } finally {
      await t.close();
    }
  });

  it("is not ready when Postgres fails or does not answer within a second, and reuses one answer for five seconds", async () => {
    let now = Date.parse("2026-11-28T10:00:00Z");
    const db = flakyDb();
    const t = await testBroker({ db, now: () => now, env: { ISLET_METRICS_TOKEN: METRICS_TOKEN }, config: { telemetry: { metrics: { tokenEnv: "ISLET_METRICS_TOKEN" } } } });
    try {
      db.mode = "down";
      const down = await readyz(t.url, METRICS_TOKEN);
      expect(down.status).toBe(503);
      expect(down.body.checks).toEqual({ postgres: "failed", encryptionKey: "ok", snapshotStore: "skipped" });
      expect(down.body.details?.postgres?.error).toContain("ECONNREFUSED");
      db.mode = "ok";
      const probes = db.probes;
      await Promise.all([readyz(t.url), readyz(t.url), readyz(t.url)]);
      expect(db.probes).toBe(probes);
      now += 6000;
      db.mode = "hang";
      const started = performance.now();
      const hung = await readyz(t.url, METRICS_TOKEN);
      expect(performance.now() - started).toBeLessThan(2000);
      expect(hung.body.details?.postgres?.error).toBe("no answer within 1000 ms");
      now += 6000;
      db.mode = "ok";
      expect((await readyz(t.url)).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it("is not ready when this replica's encryption key no longer matches the database", async () => {
    const t = await testBroker();
    try {
      await t.broker.store.db.query("update meta set value = $1 where key = 'key_check'", [Buffer.alloc(40, 7).toString("base64")]);
      const { status, body } = await readyz(t.url);
      expect(status).toBe(503);
      expect(body.checks.encryptionKey).toBe("failed");
    } finally {
      await t.close();
    }
  });

  it("reports a failing snapshot store and stays ready, unless readiness.snapshotStore is require; errors only with the token, never with secrets", async () => {
    for (const mode of ["report", "require"] as const) {
      const t = await testBroker({ policy: withSnapshots(), snapshotStore: failingStore(), env: { ISLET_METRICS_TOKEN: METRICS_TOKEN }, config: { readiness: { snapshotStore: mode }, telemetry: { metrics: { tokenEnv: "ISLET_METRICS_TOKEN" } } } });
      try {
        const anonymous = await readyz(t.url);
        expect(anonymous.status).toBe(mode === "report" ? 200 : 503);
        expect(anonymous.body).toEqual({ ready: mode === "report", checks: { postgres: "ok", encryptionKey: "ok", snapshotStore: "failed" }, ticks: { state: "in-process" } });
        const detailed = await readyz(t.url, METRICS_TOKEN);
        expect(detailed.body.details?.snapshotStore?.error).toContain("403 SignatureDoesNotMatch");
        expect(detailed.text).not.toContain(LEAK_SECRETS.awsSecretAccessKey);
        expect(detailed.text).not.toContain(LEAK_SECRETS.awsAccessKeyId);
      } finally {
        await t.close();
      }
    }
  });

  it("recovers when the snapshot store was down at startup: the probe is written again, and the failure logged", async () => {
    let now = Date.parse("2026-11-28T10:00:00Z");
    let down = true;
    let written = false;
    const store: SnapshotStore = {
      ...failingStore(),
      prepare: async () => {
        if (down) throw new Error("connect ECONNREFUSED 10.0.0.7:9000");
        written = true;
      },
      check: async () => {
        if (!written) throw new Error("S3 GET of the readiness probe failed: 404 NoSuchKey");
      },
    };
    const logger = capturingLogger();
    const t = await testBroker({ policy: withSnapshots(), snapshotStore: store, now: () => now, logger });
    try {
      expect((await readyz(t.url)).body.checks.snapshotStore).toBe("failed");
      expect(logger.text()).toContain("Writing the snapshot store's readiness probe failed");
      down = false;
      now += 31_000;
      expect((await readyz(t.url)).body.checks.snapshotStore).toBe("ok");
      // An emptied bucket: the probe is gone, the next check writes it again.
      written = false;
      now += 31_000;
      expect((await readyz(t.url)).body.checks.snapshotStore).toBe("failed");
      now += 31_000;
      expect((await readyz(t.url)).body.checks.snapshotStore).toBe("ok");
    } finally {
      await t.close();
    }
  });

  it("checks a filesystem store without writing to it", async () => {
    const t = await testBroker({ policy: withSnapshots() });
    try {
      const dir = join(t.dataDir, "not-a-dir");
      writeFileSync(dir, "");
      await expect(filesystemStore(join(dir, "inside")).check(1000)).rejects.toThrow();
      const store = filesystemStore(join(t.dataDir, "fresh"));
      await store.prepare();
      await expect(store.check(1000)).resolves.toBeUndefined();
      expect((await readyz(t.url)).body.checks.snapshotStore).toBe("ok");
    } finally {
      await t.close();
    }
  });

  it("refuses to start when telemetry.metrics.tokenEnv names an empty variable", async () => {
    await expect(testBroker({ env: {}, config: { telemetry: { metrics: { tokenEnv: "ISLET_METRICS_TOKEN" } } } })).rejects.toThrow("ISLET_METRICS_TOKEN is empty");
  });
});
