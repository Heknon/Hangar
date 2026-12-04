import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { ProviderKindList, type Environment, type ProviderTestResult, type ProviderView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { LABEL } from "@hangar/provider-hetzner";
import { startFakeHcloud, type FakeHcloud } from "@hangar/provider-hetzner/testing";
import { testBroker, TOKENS } from "../testkit.ts";
import { HETZNER_PERMISSIONS, hetznerKind, type HetznerKindOptions } from "./hetzner-kind.ts";

/** The `hetzner` kind through the broker's API, on the fake Hetzner Cloud: the form, the test and an environment. */

const TOKEN = `HzTok${"0123456789abcdef".repeat(4)}`;
let fake: FakeHcloud;
beforeAll(async () => {
  fake = await startFakeHcloud({ token: TOKEN });
});
afterAll(async () => fake?.close());

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup(options: HetznerKindOptions = {}) {
  const tuning = { pollMs: 10, bootTimeoutMs: 20_000, commandTimeoutMs: 20_000, detachTimeoutMs: 5_000, listCacheMs: 0, sshBin: fake.sshBin, stateDir: join(fake.root, `kind-${closers.length}`), livePricing: false as const };
  const t = await testBroker({
    config: { userProviders: { enabled: true } },
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    providerKinds: [hetznerKind({ endpoint: fake.url, allowPrivate: ["127.0.0.1/32"], tuning, ...options })],
  });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const view = async () => ProviderKindList.parse((await alice("GET", "/v1/provider-kinds")).body).items.find((k) => k.kind === "hetzner")!;
  return { ...t, alice, view };
}

const S3_SECRET = "s3-secret-key-0123456789abcdef";
const inputFor = (extra: Record<string, unknown> = {}) => ({ name: "hz", kind: "hetzner", allowFrom: ["127.0.0.1/32"], auth: { token: TOKEN }, ...extra });

describe("the hetzner provider kind", () => {
  it("asks for a token, the addresses to allow and a region, and says to use a project of Hangar's own", async () => {
    const t = await setup();
    const view = await t.view();
    expect(view.fields.map((f) => f.key)).toEqual(expect.arrayContaining(["auth.token", "networkZone", "locations", "allowFrom", "address", "snapshotBucket", "auth.s3AccessKeyId", "auth.s3SecretAccessKey"]));
    expect(view.fields.find((f) => f.key === "auth.token")!.type).toBe("secret");
    expect(view.permissions.map((p) => p.name)).toEqual(HETZNER_PERMISSIONS.map((p) => p.name));
    expect(view.setup!.steps.map((s) => s.text).join("\n")).toContain("for Hangar alone");
  });

  it("refuses a location outside the region, a bucket without S3 keys, a bucket to make with no name, and private addresses", async () => {
    const t = await setup();
    const outside = await t.alice("POST", "/v1/providers", inputFor({ locations: ["ash"] }));
    expect([outside.status, outside.body.error?.path]).toEqual([400, "locations"]);
    const keyless = await t.alice("POST", "/v1/providers", inputFor({ snapshotBucket: "my-bucket" }));
    expect([keyless.status, keyless.body.error?.path]).toEqual([400, "auth.s3AccessKeyId"]);
    const unnamed = await t.alice("POST", "/v1/providers", inputFor({ createBucket: true }));
    expect([unnamed.status, unnamed.body.error?.path]).toEqual([400, "snapshotBucket"]);
    const noAllow = await t.alice("POST", "/v1/providers", inputFor({ allowFrom: [] }));
    expect(noAllow.status).toBe(400);
    // Private addresses: the broker would dial inside a project the person controls, past the outbound guard.
    const inside = await t.alice("POST", "/v1/providers", inputFor({ address: "private" }));
    expect([inside.status, inside.body.error?.path]).toEqual([400, "address"]);
    expect((await t.view()).fields.find((f) => f.key === "address")!.options!.map((o) => o.value)).toEqual(["ipv4", "ipv6"]);
  });

  it("tests the connection through the outbound guard, which refuses the fake's loopback address unless allowed", async () => {
    const t = await setup();
    const ok = await t.alice<ProviderTestResult>("POST", "/v1/providers:test", inputFor());
    expect(ok.body.checks.filter((c) => !c.ok && !c.warning)).toEqual([]);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.checks.map((c) => c.name)).toEqual(["reads", "writes", "locations", "project"]);
    const guarded = await setup({ allowPrivate: [] });
    const refused = await guarded.alice<ProviderTestResult>("POST", "/v1/providers:test", inputFor());
    expect(refused.body.ok).toBe(false);
    expect(refused.body.checks[0]).toMatchObject({ name: "reads", ok: false });
    expect(JSON.stringify([ok.body, refused.body])).not.toContain(TOKEN);
  });

  it("creates a provider, runs an environment on it labelled with opaque ids, and deletes both without leaks", async () => {
    const t = await setup();
    const created = await t.alice<ProviderView>("POST", "/v1/providers", inputFor({ auth: { token: TOKEN, s3AccessKeyId: "HZS3ACCESSKEY0000001", s3SecretAccessKey: S3_SECRET }, snapshotBucket: "hz-snaps" }));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "hz", kind: "hetzner" });
    expect(JSON.stringify(created.body)).not.toContain(TOKEN);
    expect(JSON.stringify(created.body)).not.toContain(S3_SECRET);

    const env = await t.alice<Environment>("POST", "/v1/environments", { provider: "hz" });
    expect(env.status).toBe(202);
    const envId = env.body.envId;
    let state = "";
    for (let i = 0; i < 300 && state !== "ready"; i++) {
      state = (await t.alice<Environment>("GET", `/v1/environments/${envId}`)).body.state;
      if (state !== "ready") await Bun.sleep(100);
    }
    expect(state).toBe("ready");
    const server = [...fake.servers.values()].find((s) => s.server.labels[LABEL.env] === envId)!;
    expect(server.server.labels[LABEL.managed]).toBe("true");
    expect(server.server.labels[LABEL.owner]).toMatch(/^o-[0-9a-f]{20}$/);
    expect(JSON.stringify(server.server.labels)).not.toContain("alice");
    // The provider's own prefix in the project comes from the broker's key, not the user's or provider's name.
    expect(server.server.labels[LABEL.provider]).toMatch(/^h[0-9a-f]{12}$/);
    expect(server.userData).not.toContain(TOKEN);

    expect((await t.alice<Environment>("DELETE", `/v1/environments/${envId}`)).body.state).toBe("deleted");
    for (let i = 0; i < 200 && [...fake.volumes.values()].some((v) => v.labels[LABEL.env] === envId); i++) await Bun.sleep(100);
    expect([...fake.servers.values()].filter((s) => s.server.labels[LABEL.env] === envId && s.server.status !== "deleting")).toEqual([]);
    expect([...fake.volumes.values()].filter((v) => v.labels[LABEL.env] === envId)).toEqual([]);
    expect((await t.alice("DELETE", "/v1/providers/hz")).status).toBe(200);
  }, 60_000);
});
