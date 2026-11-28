import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Policy, type Readiness } from "@hangar/protocol";
import { LEAK_SECRETS } from "@hangar/telemetry/testing";
import { testBroker, testDb, testPolicy } from "../testkit.ts";
import type { Db } from "./db.ts";
import { filesystemStore, type SnapshotStore } from "./snapshot-store.ts";

const withSnapshots = () => Policy.parse({ ...testPolicy(), snapshots: { enabled: true } });

/** A database whose `select 1` can be made to fail or hang after the broker has started. */
function flakyDb(): Db & { mode: "ok" | "down" | "hang" } {
  const inner = testDb();
  const db = {
    mode: "ok" as "ok" | "down" | "hang",
    query: (text: string, params?: unknown[]) => {
      if (text === "select 1" && db.mode === "down") return Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9:5432"));
      if (text === "select 1" && db.mode === "hang") return new Promise<never>(() => {});
      return inner.query(text, params);
    },
    transaction: inner.transaction,
    close: inner.close,
  };
  return db as Db & { mode: "ok" | "down" | "hang" };
}

const readyz = async (url: string) => {
  const response = await fetch(`${url}/readyz`);
  return { status: response.status, body: (await response.json()) as Readiness };
};

describe("GET /readyz", () => {
  it("is ready when Postgres answers and the key matches, and skips the snapshot store when snapshots are off", async () => {
    const t = await testBroker();
    try {
      const { status, body } = await readyz(t.url);
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true, checks: { postgres: { ok: true }, encryptionKey: { ok: true }, snapshotStore: { ok: true, skipped: true } } });
    } finally {
      await t.close();
    }
  });

  it("is not ready when Postgres fails or does not answer in time", async () => {
    const db = flakyDb();
    const t = await testBroker({ db });
    try {
      db.mode = "down";
      const down = await readyz(t.url);
      expect(down.status).toBe(503);
      expect(down.body.checks.postgres).toMatchObject({ ok: false, error: expect.stringContaining("ECONNREFUSED") });
      expect(down.body.checks.encryptionKey.ok).toBe(true);
      db.mode = "hang";
      const hung = await t.broker.readiness(50);
      expect(hung.checks.postgres).toMatchObject({ ok: false, error: "no answer within 50 ms" });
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
      expect(body.checks.encryptionKey).toMatchObject({ ok: false, error: expect.stringContaining("encryption key does not match") });
    } finally {
      await t.close();
    }
  });

  it("is not ready when the snapshot store cannot be written, and never echoes a secret from the store's error", async () => {
    const failing: SnapshotStore = {
      kind: "s3",
      put: async () => undefined,
      get: async () => undefined,
      delete: async () => undefined,
      check: async () => {
        throw new Error(`S3 PUT failed: 403 SignatureDoesNotMatch for AWS_SECRET_ACCESS_KEY=${LEAK_SECRETS.awsSecretAccessKey} with ${LEAK_SECRETS.awsAccessKeyId}`);
      },
    };
    const t = await testBroker({ policy: withSnapshots(), snapshotStore: failing });
    try {
      const response = await fetch(`${t.url}/readyz`);
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(JSON.parse(text).checks.snapshotStore).toMatchObject({ ok: false, error: expect.stringContaining("403 SignatureDoesNotMatch") });
      expect(text).not.toContain(LEAK_SECRETS.awsSecretAccessKey);
      expect(text).not.toContain(LEAK_SECRETS.awsAccessKeyId);
    } finally {
      await t.close();
    }
  });

  it("checks a filesystem store by writing to it", async () => {
    const t = await testBroker({ policy: withSnapshots() });
    try {
      // The store's directory is a file now, so nothing can be written under it.
      const dir = join(t.dataDir, "not-a-dir");
      writeFileSync(dir, "");
      await expect(filesystemStore(dir).check()).rejects.toThrow();
      await expect(filesystemStore(join(t.dataDir, "snapshots")).check()).resolves.toBeUndefined();
      expect((await readyz(t.url)).body.checks.snapshotStore).toMatchObject({ ok: true });
    } finally {
      await t.close();
    }
  });
});
