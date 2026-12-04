import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { fillSetup, ProviderKindList, type Environment, type ProviderTestResult, type ProviderView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { AWS_PERMISSIONS, TAG } from "@hangar/provider-aws";
import { startFakeAws, type FakeAws } from "@hangar/provider-aws/testing";
import { testBroker, TOKENS } from "../testkit.ts";
import { awsKind, type AwsKindOptions } from "./aws-kind.ts";

/** The `aws` kind through the broker's API, on the fake AWS: the wizard's form, the ExternalId, the test and an environment. */

let fake: FakeAws;
beforeAll(async () => {
  fake = await startFakeAws();
});
afterAll(async () => fake?.close());

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const tuning = { pollMs: 10, bootTimeoutMs: 20_000, commandTimeoutMs: 20_000, detachTimeoutMs: 5_000, livePricing: false as const };
async function setup(options: AwsKindOptions = {}) {
  const t = await testBroker({
    config: { userProviders: { enabled: true } },
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    providerKinds: [awsKind({ endpoints: fake.endpoints, allowPrivate: ["127.0.0.1/32"], tuning, ...options })],
  });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const bob = t.as(TOKENS.bob);
  const view = async (as: typeof alice) => ProviderKindList.parse((await as("GET", "/v1/provider-kinds")).body).items.find((k) => k.kind === "aws")!;
  return { ...t, alice, bob, view };
}

const inputFor = (externalId: string, extra: Record<string, unknown> = {}) => ({
  name: "cloud",
  kind: "aws",
  roleArn: fake.roleArn,
  externalId,
  region: fake.region,
  auth: { method: "accessKey", ...fake.credentials },
  ...extra,
});

describe("the aws provider kind", () => {
  it("gives each user their own ExternalId in the form and the setup steps, with every permission listed", async () => {
    const t = await setup();
    const forAlice = await t.view(t.alice);
    const forBob = await t.view(t.bob);
    const aliceId = forAlice.fields.find((f) => f.key === "externalId")!.default as string;
    const bobId = forBob.fields.find((f) => f.key === "externalId")!.default as string;
    expect(aliceId).toMatch(/^hangar-[0-9a-f]{32}$/);
    expect(bobId).not.toBe(aliceId);
    // Stable: the same user is given the same one again.
    expect((await t.view(t.alice)).fields.find((f) => f.key === "externalId")!.default).toBe(aliceId);
    expect(forAlice.permissions.map((p) => p.name)).toEqual(AWS_PERMISSIONS.map((p) => p.name));
    const steps = forAlice.setup!.steps.map((s) => fillSetup(`${s.text}\n${s.code ?? ""}`, {}, forAlice.setup!.defaults)).join("\n");
    expect(steps).toContain(aliceId);
    expect(steps).not.toContain("{{");
    expect(forAlice.setup!.note).toContain("Describe, Pricing and Cost Explorer");
  });

  it("refuses an ExternalId that is not the user's, broker sign-in without a broker identity, and a bucket to make with no name", async () => {
    const t = await setup({ brokerCredentials: () => undefined });
    const aliceId = (await t.view(t.alice)).fields.find((f) => f.key === "externalId")!.default as string;
    const bobId = (await t.view(t.bob)).fields.find((f) => f.key === "externalId")!.default as string;
    const stolen = await t.alice("POST", "/v1/providers", inputFor(bobId));
    expect([stolen.status, stolen.body.error?.code, stolen.body.error?.path]).toEqual([400, "invalid_spec", "externalId"]);
    const broker = await t.alice("POST", "/v1/providers", inputFor(aliceId, { auth: { method: "broker" } }));
    expect([broker.status, broker.body.error?.path]).toEqual([400, "auth.method"]);
    const bucket = await t.alice("POST", "/v1/providers", inputFor(aliceId, { createBucket: true }));
    expect([bucket.status, bucket.body.error?.path]).toEqual([400, "snapshotBucket"]);
  });

  it("tests the connection through the outbound guard, which refuses the fake's loopback address unless allowed", async () => {
    const t = await setup();
    const aliceId = (await t.view(t.alice)).fields.find((f) => f.key === "externalId")!.default as string;
    fake.externalId = aliceId;
    const ok = await t.alice<ProviderTestResult>("POST", "/v1/providers:test", inputFor(aliceId));
    expect(ok.body.checks.filter((c) => !c.ok && !c.warning)).toEqual([]);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.checks.map((c) => c.name)).toContain("assumes the role");

    const guarded = await setup({ allowPrivate: [] });
    fake.externalId = (await guarded.view(guarded.alice)).fields.find((f) => f.key === "externalId")!.default as string;
    const refused = await guarded.alice<ProviderTestResult>("POST", "/v1/providers:test", inputFor(fake.externalId));
    expect(refused.body.ok).toBe(false);
    expect(refused.body.checks[0]).toMatchObject({ name: "signs in", ok: false });
    // Nothing the user typed as a credential comes back.
    expect(JSON.stringify([ok.body, refused.body])).not.toContain(fake.credentials.secretAccessKey);
  });

  it("creates a provider, runs an environment on it tagged with opaque ids, and deletes both without leaks", async () => {
    const t = await setup();
    const aliceId = (await t.view(t.alice)).fields.find((f) => f.key === "externalId")!.default as string;
    fake.externalId = aliceId;
    const created = await t.alice<ProviderView>("POST", "/v1/providers", inputFor(aliceId));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "cloud", kind: "aws", authMethod: "accessKey", region: fake.region });
    expect(JSON.stringify(created.body)).not.toContain(fake.credentials.secretAccessKey);

    const env = await t.alice<Environment>("POST", "/v1/environments", { provider: "cloud" });
    expect(env.status).toBe(202);
    const envId = env.body.envId;
    let state = "";
    for (let i = 0; i < 300 && state !== "ready"; i++) {
      state = (await t.alice<Environment>("GET", `/v1/environments/${envId}`)).body.state;
      if (state !== "ready") await Bun.sleep(100);
    }
    expect(state).toBe("ready");
    const instance = [...fake.instances.values()].find((i) => i.tags[TAG.env] === envId && i.state !== "terminated")!;
    expect(instance.tags[TAG.managed]).toBe("true");
    // The owner tag is opaque: never the user's id or name.
    expect(instance.tags[TAG.owner]).toBeDefined();
    expect(instance.tags[TAG.owner]).not.toContain("alice");
    // The provider's own prefix in the account comes from the broker's key, not the user's or provider's name.
    expect(instance.tags[TAG.provider]).toMatch(/^h[0-9a-f]{12}$/);

    expect((await t.alice<Environment>("DELETE", `/v1/environments/${envId}`)).body.state).toBe("deleted");
    for (let i = 0; i < 200 && [...fake.volumes.values()].some((v) => v.tags[TAG.env] === envId && v.state !== "deleted"); i++) await Bun.sleep(100);
    expect([...fake.instances.values()].filter((i) => i.tags[TAG.env] === envId && i.state !== "terminated")).toEqual([]);
    expect([...fake.volumes.values()].filter((v) => v.tags[TAG.env] === envId && v.state !== "deleted")).toEqual([]);
    expect((await t.alice("DELETE", "/v1/providers/cloud")).status).toBe(200);
  }, 60_000);
});
