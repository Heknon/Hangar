import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fetchTransport, type Transport } from "@hangar/aws";
import { buildBundle } from "@hangar/bundle";
import { resolveSpec, specHash } from "@hangar/core";
import { dockerProvider } from "@hangar/provider-docker";
import { inProcessClient, insideByExec, runConformance, runContractConformance, runCrossProviderConformance, waitForState } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { awsProvider, metaName, TAG, tombstoneName, type AwsProviderOptions } from "./index.ts";
import { startFakeAws, type FakeAws } from "./fake-aws.ts";
import { startTestIssuer } from "@hangar/aws/testing";
import { WEB_IDENTITY_AUDIENCE, webIdentitySubject } from "./api.ts";
import { webIdentityTrust } from "./setup.ts";
import type { AwsConfigInput } from "./config.ts";

const { spec } = resolveSpec({ defaults: { image: "alpine:3.20" } });
const runtimes = [{ name: "echo" }];

let fake: FakeAws;
beforeAll(async () => {
  fake = await startFakeAws();
});
afterAll(async () => {
  await fake?.close();
});

const configFor = (f: FakeAws, extra: Partial<AwsConfigInput> = {}): AwsConfigInput => ({
  region: f.region,
  roleArn: f.roleArn,
  externalId: f.externalId,
  instanceProfile: "hangar-instance",
  endpoints: f.endpoints,
  bundleImage: "hangar-bundle:test",
  pollMs: 10,
  bootTimeoutMs: 20_000,
  commandTimeoutMs: 20_000,
  detachTimeoutMs: 5_000,
  ...extra,
});
const providerFor = (f: FakeAws, extra: Partial<AwsConfigInput> = {}, options: Partial<AwsProviderOptions> = {}) =>
  awsProvider(configFor(f, extra), { credentials: () => f.credentials, livePricing: false, tagKey: "test-key", logger: silentLogger, ...options });

/** What the provider left in the account once its deletes and the reaper have finished (they run in the background). */
async function leftovers(f: FakeAws, provider: { reap(): Promise<number> }, timeoutMs = 20_000) {
  const now = () => ({
    instances: [...f.instances.values()].filter((i) => i.state !== "terminated").map((i) => `${i.instanceId} ${i.state} ${i.tags[TAG.env]}`),
    volumes: [...f.volumes.values()].filter((v) => v.state !== "deleted").map((v) => `${v.volumeId} ${v.state} ${v.tags[TAG.env]}`),
    // A delete's tombstones stay a few hours (the reaper removes them; tested below), so they are not leftovers.
    parameters: [...f.parameters.keys()].filter((k) => k.startsWith("/hangar/") && !k.includes("/deleted/")),
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await provider.reap();
    const left = now();
    if ((!left.instances.length && !left.volumes.length && !left.parameters.length) || Date.now() > deadline) return left;
    await Bun.sleep(100);
  }
}

describe("aws provider on the fake AWS", () => {
  it("passes provider-kit conformance", async () => {
    const provider = providerFor(fake);
    const results = await runConformance(inProcessClient(provider), { spec, runtimes, timeoutMs: 60_000, log: (l) => process.env.HANGAR_TEST_LOG && console.log(l) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(fake, provider)).toEqual({ instances: [], volumes: [], parameters: [] });
  }, 120_000);
});

const SECRET = "s3cr3t-value-9f2c1a7e";
const createRequest = (extra: Record<string, unknown> = {}, hangar: Record<string, unknown> = {}) => {
  const { spec: resolved } = resolveSpec({ defaults: { image: "alpine:3.20", customizations: { hangar: { secrets: ["API_TOKEN"], ...hangar } } } as never });
  // The broker records which template an environment came from (a user's, so its tag must be opaque).
  const asked = { ...resolved, customizations: { ...resolved.customizations, hangar: { ...resolved.customizations?.hangar, template: "user-1/web" } } };
  return { requestId: randomUUID(), owner: "user-1", spec: asked, specHash: specHash(asked), labels: { team: "a" }, runtimes, secrets: { API_TOKEN: SECRET }, ...extra } as never;
};
const instanceOf = (f: FakeAws, envId: string) => [...f.instances.values()].filter((i) => i.tags[TAG.env] === envId && i.state !== "terminated");
const volumeOf = (f: FakeAws, envId: string) => [...f.volumes.values()].filter((v) => v.tags[TAG.env] === envId && v.state !== "deleted");
const wait = (client: ReturnType<typeof inProcessClient>, envId: string, state: string) => waitForState(client, envId, [state], { timeoutMs: 30_000, intervalMs: 50 });
const clean = { instances: [], volumes: [], parameters: [] };

describe("aws provider lifecycle on the fake AWS", () => {
  it("tags what it makes, keeps secrets off user data, SSM history and tags, and pauses by stop and by hibernate", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [instance] = instanceOf(fake, envId);
    const [volume] = volumeOf(fake, envId);
    expect(volume!.encrypted).toBe(true);
    for (const tags of [instance!.tags, volume!.tags]) {
      expect(tags).toMatchObject({ [TAG.managed]: "true", [TAG.env]: envId });
      // Owner and template values are opaque ids, never the owner's name.
      expect(tags[TAG.owner]).toMatch(/^o-[0-9a-f]{16,}$/);
      expect(tags[TAG.template]).toMatch(/^t-[0-9a-f]{16,}$/);
      expect(JSON.stringify(tags)).not.toContain("user-1");
    }
    // The secret reached the container's inputs, sealed through SSM; nothing else ever carried it in the clear.
    expect(fake.inputsOf(instance!.instanceId).join("\n")).toContain(SECRET);
    const userData = Buffer.from(instance!.userData, "base64").toString();
    expect(userData).not.toContain(SECRET);
    expect(userData.length).toBeLessThan(16 * 1024);
    expect(fake.commands.join("\n")).not.toContain(SECRET);
    expect(fake.calls.join("\n")).not.toContain(SECRET);
    expect([...fake.parameters.values()].join("\n")).not.toContain(SECRET);

    // A file on the data volume survives a stop.
    writeFileSync(join(fake.root, "volumes", volume!.volumeId, "workspace", "kept.txt"), "still here");
    await client.call("pause", { envId, level: "stop" });
    await wait(client, envId, "paused");
    expect(instanceOf(fake, envId)[0]!.state).toBe("stopped");
    await client.call("resume", { envId, secrets: { API_TOKEN: SECRET } });
    await wait(client, envId, "ready");
    expect(readFileSync(join(fake.root, "volumes", volume!.volumeId, "workspace", "kept.txt"), "utf8")).toBe("still here");

    // Hibernate: the instance was launched with hibernation (an on-demand size that supports it).
    expect(instanceOf(fake, envId)[0]!.hibernation).toBe(true);
    await client.call("pause", { envId, level: "suspend" });
    await wait(client, envId, "paused");
    expect(instanceOf(fake, envId)[0]!.stateReason).toBe("Client.UserInitiatedHibernate");
    await client.call("resume", { envId });
    await wait(client, envId, "ready");

    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("falls back to on-demand when spot has no capacity, and fails spot-only as insufficient_resources", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    fake.spotCapacity = false;
    try {
      const fallback = await client.call("create", createRequest({}, { capacity: "spot-with-fallback" }));
      await wait(client, fallback.envId, "ready");
      expect(instanceOf(fake, fallback.envId)[0]!.spot).toBe(false);
      const only = await client.call("create", createRequest({}, { capacity: "spot" }));
      const failed = await wait(client, only.envId, "failed");
      expect(failed.problem?.code).toBe("insufficient_resources");
      await client.call("delete", { envId: fallback.envId });
      await client.call("delete", { envId: only.envId });
    } finally {
      fake.spotCapacity = true;
    }
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("reports a spot interruption as evicted, and a resume recovers it on the same volume in its zone", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest({}, { capacity: "spot" }));
    await wait(client, envId, "ready");
    const [first] = instanceOf(fake, envId);
    const [volume] = volumeOf(fake, envId);
    expect(first!.spot).toBe(true);
    writeFileSync(join(fake.root, "volumes", volume!.volumeId, "workspace", "work.txt"), "unsaved");
    fake.interrupt(first!.instanceId);
    const evicted = await wait(client, envId, "failed");
    expect(evicted.problem?.code).toBe("evicted");
    await client.call("resume", { envId, secrets: { API_TOKEN: SECRET } });
    await wait(client, envId, "ready");
    const [second] = instanceOf(fake, envId);
    expect(second!.instanceId).not.toBe(first!.instanceId);
    expect(second!.az).toBe(volume!.az);
    expect(volumeOf(fake, envId).map((v) => v.volumeId)).toEqual([volume!.volumeId]);
    expect(readFileSync(join(fake.root, "volumes", volume!.volumeId, "workspace", "work.txt"), "utf8")).toBe("unsaved");
    // A spot environment cannot hibernate; its stop ends the instance and keeps the volume.
    await expect(client.call("pause", { envId, level: "suspend" })).rejects.toMatchObject({ code: "unsupported_field" });
    await client.call("pause", { envId });
    await wait(client, envId, "paused");
    expect(instanceOf(fake, envId)).toEqual([]);
    expect(volumeOf(fake, envId).map((v) => v.volumeId)).toEqual([volume!.volumeId]);
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("forks from an environment and from a snapshot, restores a snapshot, and deletes only what it owns", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [volume] = volumeOf(fake, envId);
    const file = (v: string) => join(fake.root, "volumes", v, "workspace", "fork.txt");
    writeFileSync(file(volume!.volumeId), "v1");

    const fork = await client.call("create", createRequest({ source: { method: "volume-snapshot", envId } }));
    await wait(client, fork.envId, "ready");
    const [forked] = volumeOf(fake, fork.envId);
    expect(forked!.volumeId).not.toBe(volume!.volumeId);
    expect(readFileSync(file(forked!.volumeId), "utf8")).toBe("v1");
    // The fork's temporary snapshot is gone once the fork is made.
    await provider.reap();
    expect([...fake.snapshots.values()].filter((s) => s.tags[TAG.temp] === "true" && s.state !== "deleted")).toEqual([]);

    const { handle } = await client.call("snapshotCreate", { envId, snapshotId: "snap-abcdef12" });
    for (;;) {
      const status = await client.call("snapshotStatus", { handle });
      if (status.state === "ready") break;
      await Bun.sleep(20);
    }
    expect(fake.snapshots.get(handle)!.tags).toMatchObject({ [TAG.managed]: "true", [TAG.env]: envId });
    const fromSnapshot = await client.call("create", createRequest({ source: { method: "volume-snapshot", handle } }));
    await wait(client, fromSnapshot.envId, "ready");
    expect(readFileSync(file(volumeOf(fake, fromSnapshot.envId)[0]!.volumeId), "utf8")).toBe("v1");

    // Restore: the paused environment's disk becomes the snapshot's.
    writeFileSync(file(volume!.volumeId), "v2");
    await client.call("pause", { envId });
    await wait(client, envId, "paused");
    await client.call("snapshotRestore", { envId, handle });
    await client.call("resume", { envId, secrets: { API_TOKEN: SECRET } });
    await wait(client, envId, "ready");
    const [restored] = volumeOf(fake, envId);
    expect(restored!.volumeId).not.toBe(volume!.volumeId);
    expect(readFileSync(file(restored!.volumeId), "utf8")).toBe("v1");

    // Not ours: an unknown handle is not found.
    await expect(client.call("snapshotStatus", { handle: "snap-0000000000000000" })).rejects.toMatchObject({ code: "not_found" });
    await client.call("snapshotDelete", { handle });
    expect(fake.snapshots.get(handle)?.state ?? "deleted").toBe("deleted");
    for (const id of [envId, fork.envId, fromSnapshot.envId]) await client.call("delete", { envId: id });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("keeps the disk on a delete that asks, and a create with the same envId comes back on it", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [volume] = volumeOf(fake, envId);
    writeFileSync(join(fake.root, "volumes", volume!.volumeId, "workspace", "moved.txt"), "moved");
    await client.call("delete", { envId, keepDisk: true });
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    const kept = await leftovers(fake, provider, 2_000);
    expect(kept.instances).toEqual([]);
    expect(kept.volumes).toEqual([`${volume!.volumeId} available ${envId}`]);
    await client.call("create", createRequest({ envId }));
    await wait(client, envId, "ready");
    expect(volumeOf(fake, envId).map((v) => v.volumeId)).toEqual([volume!.volumeId]);
    expect(readFileSync(join(fake.root, "volumes", volume!.volumeId, "workspace", "moved.txt"), "utf8")).toBe("moved");
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("keyless: creates, readies and deletes with only a token from the identity issuer, no AWS key", async () => {
    const issuer = await startTestIssuer();
    const keyless = await startFakeAws();
    try {
      keyless.webIdentity = {
        providers: [{ url: issuer.host, clientIds: [WEB_IDENTITY_AUDIENCE] }],
        trust: webIdentityTrust({ federated: `arn:aws:iam::123456789012:oidc-provider/${issuer.host}`, host: issuer.host, externalId: keyless.externalId }),
        allowHttp: true,
      };
      const provider = providerFor(keyless, {}, { credentials: undefined, webIdentity: () => issuer.token({ sub: webIdentitySubject(keyless.externalId), aud: WEB_IDENTITY_AUDIENCE }) });
      const client = inProcessClient(provider);
      const { envId } = await client.call("create", createRequest());
      await wait(client, envId, "ready");
      expect(instanceOf(keyless, envId)).toHaveLength(1);
      await client.call("delete", { envId });
      expect(await leftovers(keyless, provider)).toEqual(clean);
      // It signed in by token alone: no AssumeRole with keys, and every token was accepted.
      expect(keyless.calls).not.toContain("sts:AssumeRole");
      expect(keyless.webIdentityCalls.length).toBeGreaterThan(0);
      expect(keyless.webIdentityCalls.every((c) => c.result === "ok")).toBe(true);
    } finally {
      await keyless.close();
      await issuer.close();
    }
  }, 120_000);

  it("the reaper removes what a broker that died mid-delete left, and leaves another provider's resources alone", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    // Another provider (another prefix) in the same account.
    const other = providerFor(fake, { namePrefix: "other" });
    const otherClient = inProcessClient(other);
    const theirs = await otherClient.call("create", createRequest());
    await wait(otherClient, theirs.envId, "ready");
    // The definition goes (as if a delete's write landed and the broker died before terminating anything).
    fake.parameters.delete(metaName("hangar", envId));
    expect(await provider.reap()).toBeGreaterThan(0);
    const left = await leftovers(fake, provider, 3_000);
    expect(left.instances).toEqual([expect.stringContaining(theirs.envId)]);
    expect(instanceOf(fake, envId)).toEqual([]);
    await otherClient.call("delete", { envId: theirs.envId });
    expect(await leftovers(fake, other)).toEqual(clean);
  }, 120_000);
});

/** A transport that holds one EC2 action for `ms`: an AWS call in flight when something else happens. */
const slow = (action: string, ms: number, onStart?: () => void): Transport => async (url, request) => {
  const query = typeof request.body === "string" && request.body.includes(`Action=${action}&`);
  if (query || request.headers?.["x-amz-target"]?.endsWith(`.${action}`)) {
    onStart?.();
    await Bun.sleep(ms);
  }
  return fetchTransport(url, request);
};
/** What is left of one environment: its instances and volumes not ended, and its definition's phase. */
const remains = (f: FakeAws, envId: string, prefix = "hangar") => {
  const meta = f.parameters.get(metaName(prefix, envId));
  return { instances: instanceOf(f, envId).map((i) => i.instanceId), volumes: volumeOf(f, envId).map((v) => v.volumeId), meta: meta ? (JSON.parse(meta) as { phase: string }).phase : undefined };
};
/** Reaps until the environment has nothing left, or the time is up. */
async function settle(f: FakeAws, provider: { reap(): Promise<number>; settled(): Promise<void> }, envId: string, timeoutMs = 15_000) {
  await provider.settled();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await provider.reap();
    const left = remains(f, envId);
    if ((!left.instances.length && !left.volumes.length && !left.meta) || Date.now() > deadline) return left;
    await Bun.sleep(100);
  }
}
const gone = { instances: [], volumes: [], meta: undefined };

describe("a delete is final, and races with it leave nothing (review X1-X9)", () => {
  it("X1: a delete while RunInstances is in flight leaves no instance, no volume, and the environment unlisted", async () => {
    let started = false;
    const provider = providerFor(fake, {}, { transport: slow("RunInstances", 400, () => (started = true)) });
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    while (!started) await Bun.sleep(5);
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
    expect((await client.call("list", {})).items.map((s) => s.envId)).not.toContain(envId);
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    // Its tombstone stays, so nothing for that request comes back.
    expect([...fake.parameters.keys()].filter((k) => k.includes(`/deleted/${envId}/`))).toHaveLength(1);
  }, 60_000);

  it("X5: a delete from another process (the CLI transport) during a create is not undone by the create", async () => {
    let launched = false;
    const creator = providerFor(fake, {}, { transport: slow("RunInstances", 400, () => (launched = true)) });
    const deleter = providerFor(fake);
    const { envId } = await inProcessClient(creator).call("create", createRequest());
    while (!launched) await Bun.sleep(5);
    await inProcessClient(deleter).call("delete", { envId });
    // The creator stops at its next write (or its heartbeat sees the tombstone) and undoes what it made.
    expect(await settle(fake, creator, envId)).toEqual(gone);
    await expect(inProcessClient(deleter).call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    expect((await inProcessClient(deleter).call("list", {})).items.map((s) => s.envId)).not.toContain(envId);
  }, 60_000);

  it("X5b: the same during the wait for the instance's agent (no write for a while): the heartbeat notices", async () => {
    let online = false;
    const creator = providerFor(fake, {}, { transport: slow("DescribeInstanceInformation", 50, () => (online = true)) });
    const deleter = providerFor(fake);
    const { envId } = await inProcessClient(creator).call("create", createRequest());
    while (!online) await Bun.sleep(5);
    await inProcessClient(deleter).call("delete", { envId });
    expect(await settle(fake, creator, envId)).toEqual(gone);
  }, 60_000);

  it("X6: a delete while a pause is in flight leaves nothing behind", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    await client.call("pause", { envId });
    await Bun.sleep(20);
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
    expect((await client.call("list", {})).items.map((s) => s.envId)).not.toContain(envId);
  }, 60_000);

  it("X2: the same envId is created again after a full delete (a move back, a restore from archive)", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const envId = "env-rvsame01";
    await client.call("create", createRequest({ envId }));
    await wait(client, envId, "ready");
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
    // Before: the volume's ClientToken was `${envId}-volume-0` again, so EC2 answered the deleted volume.
    await client.call("create", createRequest({ envId }));
    await wait(client, envId, "ready");
    expect(volumeOf(fake, envId)).toHaveLength(1);
    // The deleted request itself does not come back.
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
  }, 90_000);

  it("X3: a reaper pass during a disk restore leaves the new volume alone, and the resume seats it", async () => {
    let offset = 0;
    const provider = providerFor(fake, {}, { now: () => Date.now() + offset });
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [first] = volumeOf(fake, envId);
    const file = (v: string) => join(fake.root, "volumes", v, "workspace", "restore.txt");
    writeFileSync(file(first!.volumeId), "v1");
    const { handle } = await client.call("snapshotCreate", { envId, snapshotId: "snap-rv000001" });
    while ((await client.call("snapshotStatus", { handle })).state !== "ready") await Bun.sleep(20);
    writeFileSync(file(first!.volumeId), "v2");
    await client.call("pause", { envId });
    await wait(client, envId, "paused");
    offset = 2 * 3600_000; // the environment is two hours old: a volume not its definition's is a stray
    const before = new Set(fake.volumes.keys());
    const restoring = client.call("snapshotRestore", { envId, handle }).then(
      () => "ok",
      (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`,
    );
    while (![...fake.volumes.values()].some((v) => !before.has(v.volumeId) && v.state === "available")) await Bun.sleep(1);
    await provider.reap();
    expect(await restoring).toBe("ok");
    await client.call("resume", { envId, secrets: { API_TOKEN: SECRET } });
    await wait(client, envId, "ready");
    const [now] = volumeOf(fake, envId);
    expect(volumeOf(fake, envId)).toHaveLength(1);
    expect(now!.volumeId).not.toBe(first!.volumeId);
    expect(now!.attachedTo).toBe(instanceOf(fake, envId)[0]!.instanceId);
    expect(readFileSync(file(now!.volumeId), "utf8")).toBe("v1");
    offset = 0;
    await client.call("delete", { envId });
    await client.call("snapshotDelete", { handle });
    expect(await settle(fake, provider, envId)).toEqual(gone);
  }, 90_000);

  it("X4: without a tag key the provider does not start (an unkeyed owner tag is guessed offline)", () => {
    expect(() => providerFor(fake, {}, { tagKey: undefined })).toThrow("needs a tag key");
    expect(() => providerFor(fake, {}, { tagKey: "" })).toThrow("needs a tag key");
  });

  it("X7: a fork's create answers at once and its environment is provisioning (snapshot) meanwhile, in any process", async () => {
    const slowEbs = await startFakeAws({ stepMs: 600 });
    try {
      const provider = providerFor(slowEbs, { pollMs: 20 });
      const client = inProcessClient(provider);
      const { envId } = await client.call("create", createRequest());
      await waitForState(client, envId, ["ready"], { timeoutMs: 60_000, intervalMs: 50 });
      const started = Date.now();
      const fork = await client.call("create", createRequest({ envId: "env-rvfork01", source: { method: "volume-snapshot", envId } }));
      expect(Date.now() - started).toBeLessThan(500);
      expect(await client.call("status", { envId: fork.envId })).toMatchObject({ state: "provisioning", phase: "snapshot" });
      // Another process (a CLI verb) reads the same from the definition's heartbeat, not "interrupted".
      const elsewhere = inProcessClient(providerFor(slowEbs, { pollMs: 20 }));
      expect(await elsewhere.call("status", { envId: fork.envId })).toMatchObject({ state: "provisioning", phase: "snapshot" });
      await expect(elsewhere.call("pause", { envId: fork.envId })).rejects.toMatchObject({ code: "conflict" });
      // A bad source is still refused at once.
      await expect(client.call("create", createRequest({ source: { method: "volume-snapshot", envId: "env-nosuch01" } }))).rejects.toMatchObject({ code: "not_found" });
      await waitForState(client, fork.envId, ["ready"], { timeoutMs: 60_000, intervalMs: 50 });
      for (const id of [fork.envId, envId]) await client.call("delete", { envId: id });
      expect(await leftovers(slowEbs, provider)).toEqual(clean);
    } finally {
      await slowEbs.close();
    }
  }, 120_000);

  it("X8: a reaper in another process leaves a working fork's snapshot alone, and removes one left behind after an hour", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId: source } = await client.call("create", createRequest());
    await wait(client, source, "ready");
    // The fork's CreateVolume from its finished snapshot is slow to go out (a slow network, a busy event loop).
    let holding = false;
    const forker = providerFor(fake, {}, { transport: async (url, request) => {
      if (typeof request.body === "string" && request.body.includes("Action=CreateVolume&") && request.body.includes("SnapshotId=")) {
        holding = true;
        await Bun.sleep(800);
      }
      return fetchTransport(url, request);
    } });
    const forkClient = inProcessClient(forker);
    const { envId: fork } = await forkClient.call("create", createRequest({ envId: "env-x8fork01", source: { method: "volume-snapshot", envId: source } }));
    while (!holding) await Bun.sleep(5);
    // Another process's reaper pass meanwhile (a second broker, a CLI verb).
    await providerFor(fake).reap();
    expect((await waitForState(forkClient, fork, ["ready", "failed"], { timeoutMs: 30_000, intervalMs: 50 })).state).toBe("ready");
    // A temp snapshot nothing works on: left while it is new, removed once it is an hour old.
    const clock = { at: Date.now() };
    const later = providerFor(fake, {}, { now: () => clock.at });
    const made = "snap-x8left000000001";
    fake.snapshots.set(made, { snapshotId: made, startTime: new Date(clock.at).toISOString(), state: "completed", volumeId: volumeOf(fake, source)[0]!.volumeId, size: 1, tags: { [TAG.managed]: "true", [TAG.provider]: "hangar", [TAG.env]: source, [TAG.temp]: "true" } });
    await later.reap();
    expect(fake.snapshots.has(made)).toBe(true);
    clock.at += 2 * 3600_000;
    await later.reap();
    expect(fake.snapshots.has(made)).toBe(false);
    for (const id of [fork, source]) await client.call("delete", { envId: id });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 90_000);

  it("X9: an instance a dead process launched for a deleted create is not the re-created environment's, and is reaped", async () => {
    // Process A creates; its RunInstances answer comes back, then the process dies (every later call hangs).
    let dead = false;
    let launched = false;
    const dying: Transport = async (url, request) => {
      if (dead) await new Promise(() => undefined);
      const isRun = typeof request.body === "string" && request.body.includes("Action=RunInstances&");
      if (isRun) await Bun.sleep(400);
      const answer = await fetchTransport(url, request);
      if (isRun) {
        launched = true;
        dead = true;
      }
      return answer;
    };
    const envId = "env-x9crash01";
    await inProcessClient(providerFor(fake, {}, { transport: dying })).call("create", createRequest({ envId }));
    // Process B deletes while A's launch is in flight, then creates the envId again (a move back, a restore).
    const b = providerFor(fake);
    const bc = inProcessClient(b);
    await Bun.sleep(100);
    await bc.call("delete", { envId });
    while (!launched) await Bun.sleep(5);
    await b.settled();
    await bc.call("create", createRequest({ envId }));
    await wait(bc, envId, "ready");
    const mine = (await bc.call("status", { envId })) as { state: string };
    expect(mine.state).toBe("ready");
    for (let i = 0; i < 3; i++) {
      await b.reap();
      await Bun.sleep(100);
    }
    expect(instanceOf(fake, envId)).toHaveLength(1);
    // The one left is the re-created environment's: connect reaches it, and status is still ready.
    expect((await bc.call("status", { envId })).state).toBe("ready");
    await bc.call("delete", { envId });
    expect(await settle(fake, b, envId)).toEqual(gone);
  }, 90_000);

  it("tries the next zone when a zone has no capacity, and a failed create terminates its instance and drops its empty volume", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    fake.noCapacityIn.add(`${fake.region}a`);
    try {
      const { envId } = await client.call("create", createRequest());
      await wait(client, envId, "ready");
      expect(instanceOf(fake, envId)[0]!.az).toBe(`${fake.region}b`);
      expect(volumeOf(fake, envId).map((v) => v.az)).toEqual([`${fake.region}b`]);
      await client.call("delete", { envId });
      // Everywhere full: the create fails as insufficient_resources, with nothing left running or empty.
      for (const z of ["b", "c"]) fake.noCapacityIn.add(`${fake.region}${z}`);
      const failed = await client.call("create", createRequest());
      const status = await waitForState(client, failed.envId, ["failed"], { timeoutMs: 60_000, intervalMs: 50 });
      expect(status.problem?.code).toBe("insufficient_resources");
      expect(remains(fake, failed.envId)).toMatchObject({ instances: [], volumes: [] });
      await client.call("delete", { envId: failed.envId });
    } finally {
      fake.noCapacityIn.clear();
    }
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("a create that fails after its launch terminates the instance", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    fake.instanceRefuses = "nope";
    try {
      const { envId } = await client.call("create", createRequest());
      await waitForState(client, envId, ["failed"], { timeoutMs: 60_000, intervalMs: 50 });
      // Failed once its instance is ending and its empty volume gone.
      expect(instanceOf(fake, envId).filter((i) => i.state !== "shutting-down")).toEqual([]);
      expect(volumeOf(fake, envId)).toEqual([]);
      expect(fake.calls).toContain("ec2:TerminateInstances");
      await client.call("delete", { envId });
    } finally {
      delete fake.instanceRefuses;
    }
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("the reaper removes tombstones once they are old, and a definition a crashed create wrote back is deleted", async () => {
    let offset = 0;
    const provider = providerFor(fake, {}, { now: () => Date.now() + offset });
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const meta = fake.parameters.get(metaName("hangar", envId))!;
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
    // A create that died between writing its definition back and seeing the delete: the reaper finishes the delete.
    fake.parameters.set(metaName("hangar", envId), meta);
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    expect(await settle(fake, provider, envId)).toEqual(gone);
    const { requestId } = JSON.parse(meta) as { requestId: string };
    expect(fake.parameters.has(tombstoneName("hangar", envId, requestId))).toBe(true);
    offset = 7 * 3600_000;
    await provider.reap();
    expect(fake.parameters.has(tombstoneName("hangar", envId, requestId))).toBe(false);
  }, 60_000);

  it("a retried snapshotCreate answers the snapshot already made, and the reaper keeps one of a request's duplicates", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const first = await client.call("snapshotCreate", { envId, snapshotId: "snap-dup00001" });
    const again = await client.call("snapshotCreate", { envId, snapshotId: "snap-dup00001" });
    expect(again.handle).toBe(first.handle);
    // A duplicate (a CreateSnapshot whose answer was lost, made again by hand here): the oldest stays.
    const [volume] = volumeOf(fake, envId);
    const extra = await provider.api.createSnapshot(volume!.volumeId, { ...fake.snapshots.get(first.handle)!.tags });
    while ([first.handle, extra.snapshotId].some((id) => fake.snapshots.get(id)!.state === "pending")) await Bun.sleep(20);
    await provider.reap();
    expect(fake.snapshots.get(first.handle)!.state).toBe("completed");
    expect(fake.snapshots.get(extra.snapshotId)?.state ?? "deleted").toBe("deleted");
    await client.call("snapshotDelete", { handle: first.handle });
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 60_000);
});

describe("aws provider and the other providers", () => {
  it("passes cross-provider conformance paired with memory: labels kept, and an envId moves between them", async () => {
    const provider = providerFor(fake);
    const results = await runCrossProviderConformance(inProcessClient(provider), inProcessClient(memoryProvider({ readyAfterMs: 0 })), { spec, timeoutMs: 60_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("an envId deleted on one provider starts on the other (a move)");
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("passes the environment contract's checks from outside (the fake's engine runs no container to look inside)", async () => {
    const provider = providerFor(fake);
    const results = await runContractConformance(inProcessClient(provider), { spec, timeoutMs: 60_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("probes sizes, hibernation, spot and quotas", async () => {
    const client = inProcessClient(providerFor(fake));
    const probe = await client.call("probe", { scope: {} });
    expect(probe.results["instance-types"]).toMatchObject({ available: true });
    expect(probe.results["pause.suspend"]).toMatchObject({ available: true });
    expect(probe.results["capacity.spot"]).toMatchObject({ available: true });
    expect(probe.results["quota.on-demand"]).toMatchObject({ available: true, vcpus: 64 });
    expect(probe.results["snapshots.disk"]).toMatchObject({ available: true });
    const zoned = await client.call("probe", { scope: { zone: `${fake.region}b` } });
    expect(zoned.scope).toEqual({ region: fake.region, zone: `${fake.region}b` });
  });

  it("estimates in its own region whatever portable name the spec used, with stop and hibernate priced", async () => {
    const client = inProcessClient(providerFor(fake));
    const { spec: portable } = resolveSpec({ defaults: { image: "alpine:3.20", hostRequirements: { cpus: 2, memory: "8gb" }, customizations: { hangar: { region: "eu-de" } } } as never });
    const estimate = await client.call("estimate", { spec: portable, sources: ["bundled"] });
    expect(estimate.pricingSource).toBe("bundled");
    expect(JSON.stringify(estimate)).toContain("suspend");
    const capabilities = await client.call("capabilities", {});
    expect(capabilities.placement.regions).toEqual(["eu-de", "eu-central-1"]);
  });
});

/**
 * The same provider with the fake's instances running real containers on this machine's Docker (their commands
 * still go through SSM, sealed): conformance with containers, the contract from inside, and the cross-provider
 * suite paired with the docker provider. Needs a Docker daemon; skipped without one.
 */
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping the aws provider's docker-backed tests: `docker info` failed (no docker daemon)");

describe.skipIf(!dockerOk)("aws provider on the fake AWS, with real containers", () => {
  const prefix = `w7-aws-${process.pid}`;
  let bundleOut = "";
  let real: FakeAws;
  beforeAll(async () => {
    bundleOut = mkdtempSync(join(tmpdir(), "w7-aws-bundle-"));
    real = await startFakeAws({ docker: "real" });
    await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: bundleOut });
  }, 300_000);
  afterAll(async () => {
    await real?.close();
    const ids = spawnSync("docker", ["ps", "-aq", "--filter", `name=${prefix}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (ids.length) spawnSync("docker", ["rm", "-fv", ...ids], { stdio: "ignore" });
    if (bundleOut) rmSync(bundleOut, { recursive: true, force: true });
  });
  const bundleDir = () => join(bundleOut, "opt", "hangar");
  const exec = (namePrefix: string) => async (envId: string, argv: string[]) => {
    const r = spawnSync("docker", ["exec", `${namePrefix}-${envId}`, ...argv], { encoding: "utf8" });
    return { code: r.status ?? 1, stdout: r.stdout };
  };
  const { spec: contractSpec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", remoteUser: "dev", containerEnv: { APP_MODE: "test" }, hostRequirements: { cpus: 1, memory: "512mb" } } });

  it("passes conformance and the contract from inside", async () => {
    const provider = providerFor(real, { namePrefix: `${prefix}-a`, bundleImage: undefined, bundleDir: bundleDir() });
    const client = inProcessClient(provider);
    expect((await runConformance(client, { spec: contractSpec, timeoutMs: 300_000 })).filter((r) => !r.ok)).toEqual([]);
    const contract = await runContractConformance(client, { spec: contractSpec, exec: exec(`${prefix}-a`), timeoutMs: 300_000 });
    expect(contract.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(real, provider, 60_000)).toEqual(clean);
  }, 600_000);

  it("is the same environment as on the docker provider, and moves between them", async () => {
    const aws = providerFor(real, { namePrefix: `${prefix}-b`, bundleImage: undefined, bundleDir: bundleDir() });
    const docker = dockerProvider({ bundleDir: bundleDir(), namePrefix: `${prefix}-c` }, { logger: silentLogger });
    const results = await runCrossProviderConformance(inProcessClient(aws), inProcessClient(docker), {
      spec: contractSpec,
      inside: { a: insideByExec(exec(`${prefix}-b`)), b: insideByExec(exec(`${prefix}-c`)) },
      timeoutMs: 300_000,
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(real, aws, 60_000)).toEqual(clean);
  }, 600_000);
});
