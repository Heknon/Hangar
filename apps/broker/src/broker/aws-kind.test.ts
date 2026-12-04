import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { fillSetup, ProviderKindList, type Environment, type ProviderTestResult, type ProviderView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { decodeProtectedHeader, decodeJwt } from "jose";
import { AWS_PERMISSIONS, TAG, WEB_IDENTITY_AUDIENCE, webIdentitySubject } from "@hangar/provider-aws";
import { startFakeAws, type FakeAws } from "@hangar/provider-aws/testing";
import { webIdentityTrust } from "@hangar/provider-aws/setup";
import { startFakeKms } from "@hangar/aws/testing";
import { kmsKid } from "./identity-kms.ts";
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
async function setup(options: AwsKindOptions = {}, broker: { config?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {}) {
  const t = await testBroker({
    config: { userProviders: { enabled: true }, ...broker.config },
    ...(broker.env ? { env: broker.env } : {}),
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

  it("offers keyless sign-in first, recommended, with setup that trusts the issuer and says it must be public https", async () => {
    const t = await setup();
    const forAlice = await t.view(t.alice);
    const method = forAlice.fields.find((f) => f.key === "auth.method")!;
    expect(method.default).toBe("identity");
    expect(method.options!.map((o) => o.value)).toEqual(["identity", "accessKey", "broker"]);
    expect(method.options![0]!.label).toContain("recommended");
    const aliceId = forAlice.fields.find((f) => f.key === "externalId")!.default as string;
    const steps = forAlice.setup!.steps.map((s) => fillSetup(`${s.text}\n${s.code ?? ""}`, {}, forAlice.setup!.defaults)).join("\n");
    expect(steps).toContain(`oidc_issuer     = "${t.broker.identity.issuer}"`);
    expect(steps).toContain(`subject provider:${aliceId}`);
    expect(steps).toContain("trusted_principal_arn");
    // The test broker's issuer is https://hangar.test, a name that never resolves: AWS could not fetch its keys, and the setup says so.
    expect(forAlice.setup!.note).toContain("public https");
    expect(forAlice.setup!.note).toContain("its host is not a public name");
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

  it("refuses the China, GovCloud and isolated partitions, saying why", async () => {
    const t = await setup();
    const aliceId = (await t.view(t.alice)).fields.find((f) => f.key === "externalId")!.default as string;
    for (const [region, name] of [["cn-north-1", "AWS China"], ["us-gov-west-1", "AWS GovCloud"], ["us-iso-east-1", "an isolated AWS partition"]] as const) {
      const refused = await t.alice("POST", "/v1/providers", inputFor(aliceId, { region }));
      expect([refused.status, refused.body.error?.code, refused.body.error?.path]).toEqual([400, "invalid_spec", "region"]);
      expect(refused.body.error?.message).toContain(name);
      expect(refused.body.error?.message).toContain("Use a commercial region");
    }
  });

  it("opens CloudFormation's Quick-Create in the region the form names", async () => {
    const t = await setup({}, { config: { userProviders: { enabled: true, aws: { templateUrl: "https://example.com/hangar-aws.json" } } } });
    const setupView = (await t.view(t.alice)).setup!;
    const quick = setupView.steps.find((s) => s.text.startsWith("Quickest"))!;
    expect(fillSetup(quick.code!, {}, setupView.defaults)).toStartWith("https://eu-central-1.console.aws.amazon.com/cloudformation/home?region=eu-central-1#");
    expect(fillSetup(quick.code!, { region: "ap-south-1" }, setupView.defaults)).toStartWith("https://ap-south-1.console.aws.amazon.com/cloudformation/home?region=ap-south-1#");
    expect(fillSetup(quick.text, { region: "ap-south-1" }, setupView.defaults)).toContain("in ap-south-1");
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

  it("keyless, with the issuer's key in KMS: creates a provider with no AWS secret, runs an environment, deletes both; another user's token is refused", async () => {
    const kms = await startFakeKms();
    closers.push(kms.close);
    const keyless = await startFakeAws();
    closers.push(keyless.close);
    const t = await setup(
      { endpoints: keyless.endpoints },
      {
        config: { identitySigning: { kms: { keyArn: kms.keyArn, endpoint: kms.url, allowPrivate: ["127.0.0.1/32"], accessKeyIdEnv: "W7_TEST_KMS_ID", secretAccessKeyEnv: "W7_TEST_KMS_SECRET" } } },
        env: { ...process.env, W7_TEST_KMS_ID: kms.credentials.accessKeyId, W7_TEST_KMS_SECRET: kms.credentials.secretAccessKey },
      },
    );
    const aliceId = (await t.view(t.alice)).fields.find((f) => f.key === "externalId")!.default as string;
    const bobId = (await t.view(t.bob)).fields.find((f) => f.key === "externalId")!.default as string;
    // What alice's stack made: the broker's issuer as an OIDC provider, her role pinning her subject.
    const issuer = t.broker.identity.issuer;
    const host = issuer.replace(/^https?:\/\//, "");
    keyless.webIdentity = {
      providers: [{ url: host, clientIds: [WEB_IDENTITY_AUDIENCE] }],
      trust: webIdentityTrust({ federated: `arn:aws:iam::123456789012:oidc-provider/${host}`, host, externalId: aliceId }),
      allowHttp: true,
      // STS fetches the broker's discovery and keys, served by the test broker at its own address.
      fetch: (url) => fetch(url.replace(issuer, t.url)),
    };
    const input = { name: "cloud", kind: "aws", roleArn: keyless.roleArn, externalId: aliceId, region: keyless.region, auth: { method: "identity" } };

    const tested = await t.alice<ProviderTestResult>("POST", "/v1/providers:test", input);
    expect(tested.body.checks.filter((c) => !c.ok && !c.warning)).toEqual([]);
    expect(tested.body.checks.find((c) => c.name === "identity issuer")).toMatchObject({ warning: true });
    expect(tested.body.checks.find((c) => c.name === "assumes the role")!.message).toBe("Assumed the role with Hangar's identity token");

    const created = await t.alice<ProviderView>("POST", "/v1/providers", input);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "cloud", kind: "aws", authMethod: "identity" });
    const env = await t.alice<Environment>("POST", "/v1/environments", { provider: "cloud" });
    expect(env.status).toBe(202);
    const envId = env.body.envId;
    let state = "";
    for (let i = 0; i < 300 && state !== "ready"; i++) {
      state = (await t.alice<Environment>("GET", `/v1/environments/${envId}`)).body.state;
      if (state !== "ready") await Bun.sleep(100);
    }
    expect(state).toBe("ready");
    expect((await t.alice<Environment>("DELETE", `/v1/environments/${envId}`)).body.state).toBe("deleted");
    for (let i = 0; i < 200 && [...keyless.volumes.values()].some((v) => v.tags[TAG.env] === envId && v.state !== "deleted"); i++) await Bun.sleep(100);
    expect([...keyless.instances.values()].filter((i) => i.tags[TAG.env] === envId && i.state !== "terminated")).toEqual([]);
    expect([...keyless.volumes.values()].filter((v) => v.tags[TAG.env] === envId && v.state !== "deleted")).toEqual([]);
    expect((await t.alice("DELETE", "/v1/providers/cloud")).status).toBe(200);

    // Every sign-in was a token: ES256 from the KMS key, for AWS, with alice's subject; never AssumeRole with keys.
    expect(keyless.calls).not.toContain("sts:AssumeRole");
    expect(keyless.webIdentityCalls.length).toBeGreaterThan(0);
    for (const call of keyless.webIdentityCalls) {
      expect(call.result).toBe("ok");
      expect(decodeProtectedHeader(call.token)).toMatchObject({ alg: "ES256", kid: kmsKid(kms.keyArn) });
      expect(decodeJwt(call.token)).toMatchObject({ iss: issuer, aud: WEB_IDENTITY_AUDIENCE, sub: webIdentitySubject(aliceId) });
    }
    expect(kms.calls).toContain("kms:Sign ok");

    // Bob's provider on alice's role: his token's subject is his own, and her trust policy refuses it.
    const stolen = await t.bob<ProviderTestResult>("POST", "/v1/providers:test", { ...input, externalId: bobId });
    expect(stolen.body.ok).toBe(false);
    expect(stolen.body.checks.at(-1)).toMatchObject({ name: "assumes the role", ok: false, message: expect.stringContaining(`the subject ${webIdentitySubject(bobId)}`) });
    expect(keyless.webIdentityCalls.at(-1)!.result).toBe("AccessDenied");
    // No answer carries a token.
    expect(JSON.stringify([tested.body, created.body, stolen.body])).not.toContain("eyJ");
  }, 90_000);
});
