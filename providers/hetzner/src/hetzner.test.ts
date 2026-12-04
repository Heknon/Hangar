import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fetchTransport, type Transport } from "@hangar/aws";
import { buildBundle } from "@hangar/bundle";
import { resolveSpec, specHash } from "@hangar/core";
import { dockerProvider } from "@hangar/provider-docker";
import { inProcessClient, insideByExec, runConformance, runContractConformance, runCrossProviderConformance, waitForState } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import type { HetznerConfigInput } from "./config.ts";
import { startFakeHcloud, type FakeHcloud } from "./fake-hcloud.ts";
import { hcloudApi, hcloudClient } from "./api.ts";
import { testHetznerConnection } from "./connection.ts";
import { hetznerProvider, LABEL, type HetznerProviderOptions } from "./index.ts";
import { decodeDoc, encodeDoc } from "./keys.ts";
import { configFromArgs } from "./main.ts";

const { spec } = resolveSpec({ defaults: { image: "alpine:3.20" } });
const runtimes = [{ name: "echo" }];
const KEY = "test-key-0123456789abcdef";

let fake: FakeHcloud;
beforeAll(async () => {
  fake = await startFakeHcloud();
});
afterAll(async () => {
  await fake?.close();
});

let prefixes = 0;
export const configFor = (f: FakeHcloud, extra: Partial<HetznerConfigInput> = {}): HetznerConfigInput => ({
  endpoint: f.url,
  allowFrom: ["127.0.0.1/32"],
  bundleImage: "hangar-bundle:test",
  namePrefix: `hzt${++prefixes}`,
  sshBin: f.sshBin,
  stateDir: join(f.root, `state-${prefixes}`),
  pollMs: 10,
  listCacheMs: 0,
  bootTimeoutMs: 20_000,
  commandTimeoutMs: 20_000,
  detachTimeoutMs: 5_000,
  ...extra,
});
const providerFor = (f: FakeHcloud, extra: Partial<HetznerConfigInput> = {}, options: Partial<HetznerProviderOptions> = {}) =>
  hetznerProvider(configFor(f, extra), { token: f.token, key: KEY, livePricing: false, logger: silentLogger, ...options });

/** What the provider left in the project once its deletes and the reaper finished (tombstones are not leftovers). */
async function leftovers(f: FakeHcloud, provider: { reap(): Promise<number>; config: { namePrefix: string } }, timeoutMs = 20_000) {
  const prefix = provider.config.namePrefix;
  const now = () => ({
    servers: [...f.servers.values()].filter((s) => s.server.labels[LABEL.provider] === prefix && s.server.labels[LABEL.role] === "env").map((s) => `${s.server.name} ${s.server.status}`),
    volumes: [...f.volumes.values()].filter((v) => v.labels[LABEL.provider] === prefix).map((v) => `${v.name} ${v.server ?? "-"}`),
    definitions: [...f.sshKeys.values()].filter((k) => k.labels[LABEL.provider] === prefix && k.labels[LABEL.role] === "definition" && !/-(deleted|kept)$/.test(k.name)).map((k) => k.name),
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await provider.reap();
    const left = now();
    if ((!left.servers.length && !left.volumes.length && !left.definitions.length) || Date.now() > deadline) return left;
    await Bun.sleep(100);
  }
}
const clean = { servers: [], volumes: [], definitions: [] };

const SECRET = "s3cr3t-value-9f2c1a7e";
const createRequest = (extra: Record<string, unknown> = {}, hangar: Record<string, unknown> = {}) => {
  const { spec: resolved } = resolveSpec({ defaults: { image: "alpine:3.20", customizations: { hangar: { secrets: ["API_TOKEN"], ...hangar } } } as never });
  const asked = { ...resolved, customizations: { ...resolved.customizations, hangar: { ...resolved.customizations?.hangar, template: "user-1/web" } } };
  return { requestId: randomUUID(), owner: "user-1", spec: asked, specHash: specHash(asked), labels: { team: "a" }, runtimes, secrets: { API_TOKEN: SECRET }, ...extra } as never;
};
const serversOf = (f: FakeHcloud, envId: string) => [...f.servers.values()].filter((s) => s.server.labels[LABEL.env] === envId && s.server.labels[LABEL.role] === "env");
const volumesOf = (f: FakeHcloud, envId: string) => [...f.volumes.values()].filter((v) => v.labels[LABEL.env] === envId);
const wait = (client: ReturnType<typeof inProcessClient>, envId: string, state: string) => waitForState(client, envId, [state], { timeoutMs: 30_000, intervalMs: 50 });

describe("hetzner provider on the fake Hetzner Cloud", () => {
  it("passes provider-kit conformance", async () => {
    const provider = providerFor(fake);
    const results = await runConformance(inProcessClient(provider), { spec, runtimes, timeoutMs: 60_000, log: (l) => process.env.HANGAR_TEST_LOG && console.log(l) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("passes contract conformance", async () => {
    const provider = providerFor(fake);
    const results = await runContractConformance(inProcessClient(provider), { spec, timeoutMs: 60_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);
});

describe("hetzner provider lifecycle on the fake Hetzner Cloud", () => {
  it("labels what it makes, pins the host key, keeps secrets off user data and labels, and parks and powers off", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [server] = serversOf(fake, envId);
    const [volume] = volumesOf(fake, envId);
    for (const labels of [server!.server.labels, volume!.labels]) {
      expect(labels).toMatchObject({ [LABEL.managed]: "true", [LABEL.env]: envId, [LABEL.provider]: provider.config.namePrefix });
      expect(labels[LABEL.owner]).toMatch(/^o-[0-9a-f]{20}$/);
      expect(labels[LABEL.template]).toMatch(/^t-[0-9a-f]{20}$/);
      expect(JSON.stringify(labels)).not.toContain("user-1");
    }
    // The firewall admits only allowFrom.
    const firewall = [...fake.firewalls.values()].find((f) => f.name === provider.config.namePrefix)!;
    expect(firewall.rules.every((r) => JSON.stringify(r.source_ips) === JSON.stringify(["127.0.0.1/32"]))).toBe(true);
    expect(server!.server.public_net.firewalls?.map((f) => f.id)).toEqual([firewall.id]);
    // The definition holds the pinned host key, and the server's key file is the one it proved.
    const def = [...fake.sshKeys.values()].find((k) => k.labels[LABEL.env] === envId && k.labels[LABEL.role] === "definition")!;
    const meta = decodeDoc<{ server: { hostKey: string }; owner: string }>(def.labels, KEY, provider.config.namePrefix)!;
    expect(meta.owner).toBe("user-1");
    // Sealed: whoever lists the project's SSH keys reads neither the owner nor the person's labels.
    const listed = await (await fetch(`${fake.url}/ssh_keys?label_selector=${LABEL.role}%3Ddefinition`, { headers: { authorization: `Bearer ${fake.token}` } })).text();
    const plain = (labels: Record<string, string>) => {
      const text = Object.keys(labels).filter((k) => k.startsWith("hangar-doc-")).sort().map((k) => labels[k]!.slice(1, -1)).join("");
      try {
        return inflateRawSync(Buffer.from(text, "base64url")).toString("latin1");
      } catch {
        return Buffer.from(text, "base64url").toString("latin1");
      }
    };
    for (const shown of [listed, plain(def.labels)]) {
      expect(shown).not.toContain("user-1");
      expect(shown).not.toContain("team");
    }
    expect(meta.server.hostKey).toBe(readFileSync(join(server!.dir, "sshd", "ssh_host_ed25519_key.pub"), "utf8").trim().split(" ").slice(0, 2).join(" "));
    // Root logs in only to the forced command.
    expect(readFileSync(join(server!.dir, "auth"), "utf8")).toMatch(/^restrict,command="[^"]+hangar-ssh-exec" ssh-ed25519 /);
    // The secret reached the container's inputs over SSH, and nothing at Hetzner ever carried it.
    expect(fake.inputsOf(server!.server.id).join("\n")).toContain(SECRET);
    expect(server!.userData).not.toContain(SECRET);
    expect(server!.userData).not.toContain("user-1");
    expect(server!.userData.length).toBeLessThan(32 * 1024);
    expect(JSON.stringify([...fake.sshKeys.values()])).not.toContain(SECRET);

    // A file on the Volume survives a power off and a park (the server deleted, a new one made on the Volume).
    writeFileSync(join(fake.root, "volumes", String(volume!.id), "workspace", "kept.txt"), "still here");
    await client.call("pause", { envId, level: "stop" });
    await wait(client, envId, "paused");
    expect(serversOf(fake, envId)[0]!.server.status).toBe("off");
    await client.call("resume", { envId, secrets: { API_TOKEN: SECRET } });
    await wait(client, envId, "ready");

    await client.call("pause", { envId });
    await wait(client, envId, "paused");
    expect(serversOf(fake, envId)).toEqual([]);
    expect(fake.volumes.get(volume!.id)!.server).toBeNull();
    await client.call("resume", { envId, secrets: { API_TOKEN: SECRET } });
    await wait(client, envId, "ready");
    const [replacement] = serversOf(fake, envId);
    expect(replacement!.server.id).not.toBe(server!.server.id);
    expect(replacement!.server.datacenter.location.name).toBe(volume!.location.name);
    expect(readFileSync(join(fake.root, "volumes", String(volume!.id), "workspace", "kept.txt"), "utf8")).toBe("still here");
    expect(fake.inputsOf(replacement!.server.id).join("\n")).toContain(SECRET);

    await client.call("delete", { envId });
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    expect(await leftovers(fake, provider)).toEqual(clean);
    expect(existsSync(join(fake.root, "volumes", String(volume!.id)))).toBe(false);
  }, 120_000);
});

/** A transport that holds one hcloud call (`POST /servers`) for `ms`: a call in flight when something else happens. */
const slow = (call: string, ms: number, onStart?: () => void): Transport => async (url, request) => {
  if (`${request.method} ${url.pathname.replace(/^\/v1/, "")}`.startsWith(call)) {
    onStart?.();
    await Bun.sleep(ms);
  }
  return fetchTransport(url, request);
};
/** What is left of one environment: its servers and Volumes, and whether a live definition names it. */
const remains = (f: FakeHcloud, envId: string) => ({
  servers: serversOf(f, envId).map((s) => s.server.name),
  volumes: volumesOf(f, envId).map((v) => v.name),
  live: [...f.sshKeys.values()].some((k) => k.labels[LABEL.env] === envId && k.labels[LABEL.role] === "definition" && !/-(deleted|kept)$/.test(k.name)),
});
async function settle(f: FakeHcloud, provider: { reap(): Promise<number>; settled(): Promise<void> }, envId: string, timeoutMs = 15_000) {
  await provider.settled();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await provider.reap();
    const left = remains(f, envId);
    if ((!left.servers.length && !left.volumes.length && !left.live) || Date.now() > deadline) return left;
    await Bun.sleep(100);
  }
}
const gone = { servers: [], volumes: [], live: false };

describe("a delete is final, and races with it leave nothing", () => {
  it("a delete while the server's create is in flight leaves no server, no Volume, and the environment unlisted", async () => {
    let started = false;
    const provider = providerFor(fake, {}, { transport: slow("POST /servers", 400, () => (started = true)) });
    const client = inProcessClient(provider);
    const request = createRequest();
    const { envId } = await client.call("create", request);
    while (!started) await Bun.sleep(5);
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
    expect((await client.call("list", {})).items.map((s) => s.envId)).not.toContain(envId);
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    // Its tombstone stays, so the deleted request does not come back.
    await expect(client.call("create", { ...(request as object), envId } as never)).rejects.toMatchObject({ code: "conflict" });
  }, 60_000);

  it("a delete from another process during a create is not undone by the create", async () => {
    let launched = false;
    const creator = providerFor(fake, {}, { transport: slow("POST /servers", 400, () => (launched = true)) });
    const deleter = hetznerProvider({ ...creator.config }, { token: fake.token, key: KEY, livePricing: false, logger: silentLogger });
    const { envId } = await inProcessClient(creator).call("create", createRequest());
    while (!launched) await Bun.sleep(5);
    await inProcessClient(deleter).call("delete", { envId });
    expect(await settle(fake, creator, envId)).toEqual(gone);
    await expect(inProcessClient(deleter).call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
  }, 60_000);

  it("the same while the server boots (no write for a while): the heartbeat sees the rename", async () => {
    const creator = providerFor(fake);
    const deleter = hetznerProvider({ ...creator.config }, { token: fake.token, key: KEY, livePricing: false, logger: silentLogger });
    const { envId } = await inProcessClient(creator).call("create", createRequest());
    while (!serversOf(fake, envId).length) await Bun.sleep(5);
    await inProcessClient(deleter).call("delete", { envId });
    expect(await settle(fake, creator, envId)).toEqual(gone);
  }, 60_000);

  it("a delete while a park is in flight leaves nothing behind", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    await client.call("pause", { envId });
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
  }, 60_000);

  it("the same envId is created again after a full delete, and a server made for another request is reaped", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const envId = "env-hzagain01";
    await client.call("create", createRequest({ envId }));
    await wait(client, envId, "ready");
    await client.call("delete", { envId });
    await provider.settled();
    await client.call("create", createRequest({ envId }));
    await wait(client, envId, "ready");
    expect(serversOf(fake, envId)).toHaveLength(1);
    // A server labelled for this envId but made for another request (a dead process's): not this environment's.
    const stray = await provider.api.createServer({
      name: `${provider.config.namePrefix}-stray`,
      server_type: "cx22",
      location: "fsn1",
      image: "ubuntu-24.04",
      ssh_keys: [],
      user_data: "#!/bin/sh\n# --- hangar helpers ---\ntrue\n",
      labels: { [LABEL.managed]: "true", [LABEL.provider]: provider.config.namePrefix, [LABEL.env]: envId, [LABEL.role]: "env", [LABEL.made]: "0000000000000000" },
      public_net: { enable_ipv4: true, enable_ipv6: false },
    });
    await provider.reap();
    await Bun.sleep(200);
    expect(serversOf(fake, envId).map((s) => s.server.id)).not.toContain(stray.server.id);
    expect((await client.call("status", { envId })).state).toBe("ready");
    await client.call("delete", { envId });
    expect(await settle(fake, provider, envId)).toEqual(gone);
  }, 90_000);

  it("keeps the Volume on a delete that asks, and a create with the same envId comes back on it", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [volume] = volumesOf(fake, envId);
    writeFileSync(join(fake.root, "volumes", String(volume!.id), "workspace", "moved.txt"), "moved");
    await client.call("delete", { envId, keepDisk: true });
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    const kept = await leftovers(fake, provider, 2_000);
    expect(kept.servers).toEqual([]);
    expect(kept.volumes).toEqual([`${volume!.name} -`]);
    // Someone else's create with the envId does not get the disk.
    await expect(client.call("create", createRequest({ envId, owner: "user-2" }))).rejects.toMatchObject({ code: "conflict" });
    expect(fake.volumes.get(volume!.id)!.server).toBeNull();
    await client.call("create", createRequest({ envId }));
    await wait(client, envId, "ready");
    expect(volumesOf(fake, envId).map((v) => v.id)).toEqual([volume!.id]);
    expect(readFileSync(join(fake.root, "volumes", String(volume!.id), "workspace", "moved.txt"), "utf8")).toBe("moved");
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("the reaper removes what a delete that died left, and leaves another provider's resources alone", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const other = providerFor(fake);
    const otherClient = inProcessClient(other);
    const theirs = await otherClient.call("create", createRequest());
    await wait(otherClient, theirs.envId, "ready");
    // The definition renamed (a delete's first write), and the process died before deleting anything.
    const def = [...fake.sshKeys.values()].find((k) => k.labels[LABEL.env] === envId && k.labels[LABEL.role] === "definition")!;
    def.name = `${def.name}-deleted`;
    expect(await provider.reap()).toBeGreaterThan(0);
    expect(await settle(fake, provider, envId)).toEqual(gone);
    expect(serversOf(fake, theirs.envId)).toHaveLength(1);
    await otherClient.call("delete", { envId: theirs.envId });
    expect(await leftovers(fake, other)).toEqual(clean);
  }, 120_000);

  it("a shared provider's new API token (a rotation) still finds, lists and deletes what the old one made", async () => {
    const base = { HANGAR_HETZNER_ALLOW_FROM: "127.0.0.1/32", HANGAR_HETZNER_BUNDLE_IMAGE: "b", HANGAR_HETZNER_KEY: KEY };
    const before = configFromArgs(["status"], { ...base, HANGAR_HETZNER_API_TOKEN: "a".repeat(64) }).config.namePrefix!;
    const after = configFromArgs(["status"], { ...base, HANGAR_HETZNER_API_TOKEN: "b".repeat(64) }).config.namePrefix!;
    expect(after).toBe(before);
    const old = providerFor(fake, { namePrefix: before, stateDir: join(fake.root, "rotate-a") });
    const rotated = providerFor(fake, { namePrefix: after, stateDir: join(fake.root, "rotate-b") });
    const { envId } = await inProcessClient(old).call("create", createRequest());
    await wait(inProcessClient(old), envId, "ready");
    expect((await inProcessClient(rotated).call("status", { envId })).state).toBe("ready");
    expect((await inProcessClient(rotated).call("list", {})).items.map((s) => s.envId)).toContain(envId);
    await inProcessClient(rotated).call("delete", { envId });
    expect(await leftovers(fake, rotated)).toEqual(clean);
  }, 120_000);

  it("tries the next location when one has no capacity; a create that fails everywhere leaves nothing running or empty", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    fake.noCapacityIn.add("fsn1");
    try {
      const { envId } = await client.call("create", createRequest());
      await wait(client, envId, "ready");
      expect(serversOf(fake, envId)[0]!.server.datacenter.location.name).toBe("nbg1");
      expect(volumesOf(fake, envId).map((v) => v.location.name)).toEqual(["nbg1"]);
      await client.call("delete", { envId });
      for (const l of ["nbg1", "hel1"]) fake.noCapacityIn.add(l);
      const failed = await client.call("create", createRequest());
      const status = await waitForState(client, failed.envId, ["failed"], { timeoutMs: 60_000, intervalMs: 50 });
      expect(status.problem?.code).toBe("insufficient_resources");
      // Hetzner's own words never reach status.
      expect(JSON.stringify(status)).not.toContain("fake hetzner says");
      await provider.settled();
      expect(remains(fake, failed.envId)).toMatchObject({ servers: [], volumes: [] });
      await client.call("delete", { envId: failed.envId });
    } finally {
      fake.noCapacityIn.clear();
    }
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);

  it("refuses a server whose host key is not the one it proved, and removes it", async () => {
    const provider = providerFor(fake);
    const client = inProcessClient(provider);
    fake.swapHostKey = true;
    const { envId } = await client.call("create", createRequest());
    const status = await waitForState(client, envId, ["failed"], { timeoutMs: 60_000, intervalMs: 50 });
    expect(status.message).toContain("could not prove its host key");
    await provider.settled();
    expect(remains(fake, envId)).toMatchObject({ servers: [], volumes: [] });
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 60_000);

  it("does not start without a key: an unkeyed owner label is guessed offline", () => {
    expect(() => hetznerProvider(configFor(fake), { token: fake.token, livePricing: false })).toThrow(/key/);
    expect(() => hetznerProvider(configFor(fake), { token: fake.token, key: "short", livePricing: false })).toThrow(/key/);
  });
});

describe("hetzner provider's rate limit, network and prices", () => {
  it("backs off on 429 (by RateLimit-Reset where that is later) and spaces calls near the limit, concurrent ones too", async () => {
    const waits: number[] = [];
    // A clock the sleeps move, as real time would.
    let t = Date.now();
    const client = hcloudClient({ token: fake.token, endpoint: fake.url, now: () => t, sleep: async (ms) => void (waits.push(ms), (t += ms)) });
    fake.throttle = 3;
    const types = await hcloudApi(client).serverTypes();
    expect(types.length).toBeGreaterThan(10);
    expect(waits).toEqual([1000, 2000, 4000]);
    waits.length = 0;
    fake.remaining = 10;
    await hcloudApi(client).serverTypes();
    await hcloudApi(client).serverTypes();
    expect(waits).toEqual([1000]);
    // A 429 whose RateLimit-Reset says a call comes back every two seconds: the backoff waits that long.
    waits.length = 0;
    t = Date.now();
    fake.remaining = 0;
    fake.resetAfter = 7200;
    fake.throttle = 1;
    await hcloudApi(client).pricing();
    expect(waits[0]).toBeGreaterThanOrEqual(1990);
    fake.resetAfter = undefined;
    // Concurrent calls near the limit queue a second apart, rather than all waking after the same one-second sleep.
    waits.length = 0;
    fake.remaining = 10;
    const fixed = Date.now();
    const queued = hcloudClient({ token: fake.token, endpoint: fake.url, now: () => fixed, sleep: async (ms) => void waits.push(ms) });
    await hcloudApi(queued).pricing();
    await Promise.all(Array.from({ length: 5 }, () => hcloudApi(queued).pricing()));
    expect(waits.map((w) => Math.round(w / 1000))).toEqual([1, 2, 3, 4, 5]);
    fake.remaining = 3600;
    // A list a busy console asks many times is read once per listCacheMs.
    const provider = providerFor(fake, { listCacheMs: 60_000 });
    const before = fake.calls.length;
    for (let i = 0; i < 20; i++) await inProcessClient(provider).call("list", {});
    expect(fake.calls.length - before).toBeLessThanOrEqual(2);
  });

  it("an hour of status polling with 600 environments stays within half of Hetzner's 3600 calls an hour", async () => {
    let t = Date.now();
    const provider = providerFor(fake, { listCacheMs: 10_000 }, { now: () => t });
    const prefix = provider.config.namePrefix;
    // 600 definitions, as 600 parked environments leave (no servers, to keep the fake small).
    let id = 900_000;
    for (let i = 0; i < 600; i++) {
      const envId = `env-rate${i}`;
      const requestId = randomUUID();
      const made = createHash("sha256").update(`${envId}\0${requestId}\0made`).digest("hex").slice(0, 16);
      const meta = { v: 1, envId, owner: "u", requestId, specHash: "x", labels: {}, runtimes: [], createdAt: new Date(t).toISOString(), placement: {}, arch: "amd64", template: "none", serverType: "cx22", location: "fsn1", sizeGb: 10, launches: 0, phase: "paused" };
      fake.sshKeys.set(++id, { id, name: `${prefix}-${made}`, fingerprint: "", public_key: "", created: new Date(t).toISOString(), labels: { [LABEL.managed]: "true", [LABEL.provider]: prefix, [LABEL.role]: "definition", [LABEL.env]: envId, [LABEL.made]: made, ...encodeDoc(meta, KEY, prefix) } });
    }
    try {
      const client = inProcessClient(provider);
      const before = provider.api.client.calls();
      // A console asking one environment's status every second for an hour.
      for (let s = 0; s < 3600; s++, t += 1000) expect((await client.call("status", { envId: "env-rate1" })).state).toBe("paused");
      const used = provider.api.client.calls() - before;
      expect(used).toBeLessThanOrEqual(1800);
    } finally {
      for (const [k, v] of fake.sshKeys) if (v.labels[LABEL.provider] === prefix) fake.sshKeys.delete(k);
    }
  }, 120_000);

  it("ipv6-only servers in a private Network reach IPv4 through a NAT server it makes and reaps, and dial each other directly", async () => {
    const provider = providerFor(fake, { address: "ipv6", natIdleMs: 0 });
    const client = inProcessClient(provider);
    const capabilities = await client.call("capabilities", {});
    expect(capabilities.network?.direct).toEqual([`hetzner-${provider.config.namePrefix}-eu-central`]);
    const { envId } = await client.call("create", createRequest());
    await wait(client, envId, "ready");
    const [server] = serversOf(fake, envId);
    expect(server!.server.public_net.ipv4).toBeNull();
    expect(server!.server.private_net).toHaveLength(1);
    expect(server!.userData).toContain("ip route replace default via 10.88.0.1");
    // Hetzner Firewalls do not filter the Network: the server's own rules take only the gateway and Hangar there.
    expect(server!.userData).toContain("ip saddr { 127.0.0.1/32 } accept");
    const network = [...fake.networks.values()].find((n) => n.name === `${provider.config.namePrefix}-net`)!;
    const nat = [...fake.servers.values()].find((s) => s.server.name === `${provider.config.namePrefix}-nat`)!;
    expect(nat.server.public_net.ipv4).not.toBeNull();
    expect(network.routes).toEqual([{ destination: "0.0.0.0/0", gateway: nat.server.private_net[0]!.ip }]);
    expect(nat.userData).toContain("masquerade");
    const { endpoints } = await client.call("connect", { envId });
    const control = endpoints.find((e) => e.kind === "ws" && e.direct?.length);
    expect(control?.kind === "ws" ? control.direct?.[0] : undefined).toStartWith(`ws://${server!.server.private_net[0]!.ip}:`);
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
    // No environment needs the NAT server now: the reaper marks it idle, then removes it.
    const natLeft = () => [...fake.servers.values()].filter((s) => s.server.name === `${provider.config.namePrefix}-nat` && s.server.status !== "deleting");
    for (let i = 0; i < 3 && natLeft().length; i++) await provider.reap();
    expect(natLeft()).toEqual([]);
  }, 120_000);

  it("does not use a Network of its name that someone else made with a range of their choosing", async () => {
    const namePrefix = `hznet${prefixes++}`;
    const made = await fetch(`${fake.url}/networks`, {
      method: "POST",
      headers: { authorization: `Bearer ${fake.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: `${namePrefix}-net`, ip_range: "192.168.0.0/16", labels: { [LABEL.managed]: "true", [LABEL.provider]: namePrefix }, subnets: [{ type: "cloud", ip_range: "192.168.0.0/16", network_zone: "eu-central" }] }),
    });
    expect(made.status).toBe(201);
    const provider = providerFor(fake, { address: "ipv6", namePrefix });
    const client = inProcessClient(provider);
    const { envId } = await client.call("create", createRequest());
    const status = await waitForState(client, envId, ["failed"], { timeoutMs: 30_000, intervalMs: 50 });
    expect(status.message).toContain(`a Network named ${namePrefix}-net that is not this provider's`);
    expect(serversOf(fake, envId)).toEqual([]);
    await client.call("delete", { envId });
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 60_000);

  it("a reaper elsewhere that read the NAT server as idle and deletes it under a create leaves the create a working NAT server", async () => {
    const extra = { address: "ipv6" as const, natIdleMs: 0, namePrefix: `hznat${prefixes++}` };
    const p = providerFor(fake, { ...extra, stateDir: join(fake.root, `${extra.namePrefix}-p`) });
    const client = inProcessClient(p);
    const first = await client.call("create", createRequest());
    await wait(client, first.envId, "ready");
    await client.call("delete", { envId: first.envId });
    const natOf = () => [...fake.servers.values()].find((s) => s.server.name === `${extra.namePrefix}-nat` && s.server.status !== "deleting");
    // The reaper marks it idle (no environment in the Network).
    for (let i = 0; i < 50 && !natOf()?.server.labels[LABEL.idle]; i++) {
      await p.reap().catch(() => 0);
      await Bun.sleep(100);
    }
    expect(natOf()?.server.labels[LABEL.idle]).toBeDefined();
    // Process R (the reaper): its DELETE of the NAT server is held until process C's create is past its first NAT check.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let natDeleteSeen = false;
    const natId = natOf()!.server.id;
    const holding: Transport = async (url, init) => {
      if (init.method === "DELETE" && url.pathname.endsWith(`/servers/${natId}`)) {
        natDeleteSeen = true;
        await held;
      }
      return fetchTransport(url, init);
    };
    const r = providerFor(fake, { ...extra, stateDir: join(fake.root, `${extra.namePrefix}-r`) }, { transport: holding });
    const c = providerFor(fake, { ...extra, stateDir: join(fake.root, `${extra.namePrefix}-c`) });
    const reaping = r.reap();
    for (let i = 0; i < 200 && !natDeleteSeen; i++) await Bun.sleep(20);
    expect(natDeleteSeen).toBe(true);
    const second = await inProcessClient(c).call("create", createRequest());
    for (let i = 0; i < 500 && !serversOf(fake, second.envId).length; i++) await Bun.sleep(20);
    release();
    await reaping;
    await wait(inProcessClient(c), second.envId, "ready");
    // The old NAT server went; the create made a new one and routes through it.
    const nat = natOf();
    expect(nat?.server.id).not.toBe(natId);
    const network = [...fake.networks.values()].find((nw) => nw.name === `${extra.namePrefix}-net`)!;
    expect(network.routes).toEqual([{ destination: "0.0.0.0/0", gateway: nat!.server.private_net[0]!.ip }]);
    await inProcessClient(c).call("delete", { envId: second.envId });
    expect(await leftovers(fake, c)).toEqual(clean);
  }, 120_000);

  it("estimates billed by the hour up to the monthly cap, with park and power off priced; probes what each location can make", async () => {
    const client = inProcessClient(providerFor(fake));
    const { spec: sized } = resolveSpec({ defaults: { image: "alpine:3.20", hostRequirements: { cpus: 2, memory: "4gb" }, customizations: { hangar: { region: "eu-fi" } } } as never });
    const estimate = await client.call("estimate", { spec: sized, sources: ["bundled"] });
    expect(estimate.size).toMatchObject({ region: "hel1", sku: "cx22" });
    expect(estimate.currency).toBe("EUR");
    expect(estimate.computeMonthlyCap).toBeGreaterThan(0);
    expect(JSON.stringify(estimate)).toContain("park");
    const capabilities = await client.call("capabilities", {});
    expect(capabilities.placement.regions).toEqual(["eu-de", "eu-fi", "fsn1", "nbg1", "hel1"]);
    for (const t of ["cx22", "cpx21", "cax11", "cx32", "cpx31", "cax21"]) fake.unavailableTypes.add(t);
    try {
      const probe = await inProcessClient(providerFor(fake)).call("probe", { scope: { location: "fsn1" } });
      expect(probe.results.locations).toMatchObject({ available: true });
      expect(probe.results["project.usage"]).toMatchObject({ available: true });
      expect(probe.results["snapshots.disk"]).toMatchObject({ available: false });
    } finally {
      fake.unavailableTypes.clear();
    }
  });

  it("the connection test checks reads, writes, locations and the project, and names a read-only token", async () => {
    const ok = await testHetznerConnection({ token: fake.token, endpoint: fake.url, locations: ["fsn1", "hel1"], namePrefix: "hzconn" });
    expect(ok.filter((c) => !c.ok)).toEqual([]);
    expect(ok.find((c) => c.name === "project")?.message).toContain("whole project");
    expect([...fake.sshKeys.values()].filter((k) => k.labels["hangar-role"] === "test")).toEqual([]);
    fake.readOnly = true;
    try {
      const ro = await testHetznerConnection({ token: fake.token, endpoint: fake.url, locations: ["fsn1"], namePrefix: "hzconn" });
      expect(ro.find((c) => c.name === "writes")).toMatchObject({ ok: false, message: expect.stringContaining("read-only") });
    } finally {
      fake.readOnly = false;
    }
    const bad = await testHetznerConnection({ token: "wrong", endpoint: fake.url, locations: ["fsn1"], namePrefix: "hzconn" });
    expect(bad).toEqual([{ name: "reads", ok: false, message: expect.stringContaining("unauthorized") }]);
  });
});

describe("hetzner provider and the other providers", () => {
  it("passes cross-provider conformance paired with memory: labels kept, and an envId moves between them", async () => {
    const provider = providerFor(fake);
    const results = await runCrossProviderConformance(inProcessClient(provider), inProcessClient(memoryProvider({ readyAfterMs: 0 })), { spec, timeoutMs: 60_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("an envId deleted on one provider starts on the other (a move)");
    expect(await leftovers(fake, provider)).toEqual(clean);
  }, 120_000);
});

/**
 * The same provider with the fake's servers running real containers on this machine's Docker (their commands
 * still go over the fake ssh, with the host key pinned): conformance with containers, the contract from inside,
 * and the cross-provider suite paired with the docker provider. Needs a Docker daemon; skipped without one.
 */
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping the hetzner provider's docker-backed tests: `docker info` failed (no docker daemon)");

describe.skipIf(!dockerOk)("hetzner provider on the fake Hetzner Cloud, with real containers", () => {
  const prefix = `w7-hz-${process.pid}`;
  let bundleOut = "";
  let real: FakeHcloud;
  beforeAll(async () => {
    bundleOut = mkdtempSync(join(tmpdir(), "w7-hz-bundle-"));
    real = await startFakeHcloud({ docker: "real" });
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
    const hetzner = providerFor(real, { namePrefix: `${prefix}-b`, bundleImage: undefined, bundleDir: bundleDir() });
    const docker = dockerProvider({ bundleDir: bundleDir(), namePrefix: `${prefix}-c` }, { logger: silentLogger });
    const results = await runCrossProviderConformance(inProcessClient(hetzner), inProcessClient(docker), {
      spec: contractSpec,
      inside: { a: insideByExec(exec(`${prefix}-b`)), b: insideByExec(exec(`${prefix}-c`)) },
      timeoutMs: 300_000,
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(await leftovers(real, hetzner, 60_000)).toEqual(clean);
  }, 600_000);
});
