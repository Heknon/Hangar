import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { awsClient, fetchTransport, isAwsError, type Transport } from "@hangar/aws";
import { startTestIssuer, type TestIssuer } from "@hangar/aws/testing";
import { WEB_IDENTITY_AUDIENCE, webIdentityCredentials, webIdentitySubject } from "./api.ts";
import { webIdentityTrust } from "./setup.ts";
import { checkBucket, createBucket } from "./bucket.ts";
import { bundledSheet } from "@hangar/pricing";
import { configFromArgs, detached, main, openWorkerLog, workerLogPath } from "./main.ts";
import { unsupportedPartition } from "./config.ts";
import { allActions, AWS_PERMISSIONS, MANAGED_TAG, rolePolicy, simulationPlan, UNSCOPED_NOTE } from "./permissions.ts";
import { notPublic, testConnection } from "./connection.ts";
import { awsLivePricing, onDemandPrice } from "./pricing.ts";
import { helpersScript, userData } from "./scripts.ts";
import { openAnswer, sealAnswer, sealRequest } from "./seal.ts";
import { startFakeAws, type FakeAws } from "./fake-aws.ts";
import { helperWord } from "./ssm-runner.ts";

describe("the sealed SSM channel", () => {
  let dir: string;
  let pem: string;
  const exec = (...args: string[]) => {
    const done = spawnSync("python3", [join(dir, "bin", "hangar-ssm-exec"), ...args], { env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, HANGAR_STATE: join(dir, "state") }, encoding: "utf8" });
    return done.stdout.trim();
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hangar-aws-seal-"));
    mkdirSync(join(dir, "bin"));
    const done = spawnSync("sh", ["-c", helpersScript()], { env: { ...process.env, HANGAR_BIN: join(dir, "bin"), HANGAR_STATE: join(dir, "state") }, encoding: "utf8" });
    expect(done.status).toBe(0);
    // hangar-disk stands in for a helper that echoes its input.
    writeFileSync(join(dir, "bin", "hangar-disk"), "#!/bin/sh\necho \"args:$*\"\ncat\n", { mode: 0o755 });
    pem = Buffer.from(exec("--pubkey").replace(/^HANGAR1 KEY /, ""), "base64").toString();
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a request sealed here opens on the instance, and only its answer opens here", () => {
    const sealed = sealRequest(pem, { id: "req-1", argv: ["hangar-disk", "write-env", "env-1"], stdin: "secret stdin" });
    expect(Buffer.from(sealed.blob, "base64").toString("latin1")).not.toContain("secret stdin");
    const line = exec(sealed.blob);
    expect(line).toMatch(/^HANGAR1 1 /);
    expect(line).not.toContain("secret stdin");
    const answer = openAnswer(sealed.reply, Buffer.from(line.split(" ")[2]!, "base64"));
    expect(answer).toEqual({ code: 0, stdout: "args:write-env env-1\nsecret stdin", stderr: "" });
    // Another request's key cannot open it.
    const other = sealRequest(pem, { id: "req-2", argv: ["hangar-disk"] });
    expect(() => openAnswer(other.reply, Buffer.from(line.split(" ")[2]!, "base64"))).toThrow("not sealed with this request's key");
  });

  it("the instance refuses a tampered request, one sealed to another key, and any program but its helpers", () => {
    const sealed = Buffer.from(sealRequest(pem, { id: "req-3", argv: ["hangar-disk"] }).blob, "base64");
    sealed[sealed.length - 40]! ^= 1;
    expect(exec(sealed.toString("base64"))).toBe("HANGAR1 ERR ValueError");
    const { publicKey } = generateKeyPairSync("x25519");
    expect(exec(sealRequest(publicKey.export({ type: "spki", format: "pem" }).toString(), { id: "req-4", argv: ["hangar-disk"] }).blob)).toBe("HANGAR1 ERR ValueError");
    expect(exec(sealRequest(pem, { id: "req-5", argv: ["sh", "-c", "id"] }).blob)).toBe("HANGAR1 ERR refused");
  });

  it("runs each request once: a replayed request (a repeated SendCommand, a copied blob) and a stale one are refused", () => {
    const sealed = sealRequest(pem, { id: "req-replay", argv: ["hangar-disk", "write-env", "env-1"], stdin: "once" });
    expect(exec(sealed.blob)).toMatch(/^HANGAR1 1 /);
    expect(exec(sealed.blob)).toBe("HANGAR1 ERR replayed");
    // The same id sealed again is the same request: refused too.
    expect(exec(sealRequest(pem, { id: "req-replay", argv: ["hangar-disk"] }).blob)).toBe("HANGAR1 ERR replayed");
    expect(exec(sealRequest(pem, { id: "req-stale", argv: ["hangar-disk"], at: Date.now() - 20 * 60_000 }).blob)).toBe("HANGAR1 ERR stale");
    expect(exec(sealRequest(pem, { id: "req-future", argv: ["hangar-disk"], at: Date.now() + 20 * 60_000 }).blob)).toBe("HANGAR1 ERR stale");
  });

  it("a large request is staged in parts and a large answer is read in chunks", () => {
    const big = "x".repeat(70_000);
    const sealed = sealRequest(pem, { id: "req-6", argv: ["hangar-disk"], stdin: big });
    const parts = sealed.blob.match(/.{1,12000}/g)!;
    parts.forEach((part, i) => expect(exec("--stage", "req-6", String(i), part)).toBe("HANGAR1 STAGED"));
    const [, count, first] = exec("--run", "req-6").split(" ");
    let text = first!;
    for (let i = 1; i < Number(count); i++) text += exec("--chunk", "req-6", String(i)).replace(/^HANGAR1 PART /, "");
    expect(openAnswer(sealed.reply, Buffer.from(text, "base64")).stdout).toContain(big);
  });

  it("the node side opens what the instance side seals", () => {
    const reply = Buffer.alloc(32, 7);
    expect(openAnswer(reply, sealAnswer(reply, { code: 3, stdout: "out", stderr: "err" }))).toEqual({ code: 3, stdout: "out", stderr: "err" });
  });

  it("relays only the helper's one-word refusals, never other text the instance writes", () => {
    expect(["usage", "refused", "ValueError"].map(helperWord)).toEqual(["usage", "refused", "ValueError"]);
    expect(helperWord("cannot run for someone@example.org with a-secret")).toBe("unreadable");
  });
});

describe("user data", () => {
  it("installs the engine and the helpers only, well under EC2's 16 KB", () => {
    const script = userData();
    expect(Buffer.byteLength(script)).toBeLessThan(16 * 1024);
    expect(script).toContain("podman");
    expect(script).not.toMatch(/secret|token|password|AKIA/i);
  });
});

describe("the permission list", () => {
  it("names every action once, scoped by tag except what AWS cannot scope", () => {
    const actions = allActions();
    expect(actions).toEqual([...new Set(actions)]);
    for (const p of AWS_PERMISSIONS) {
      expect(p.actions.length).toBeGreaterThan(0);
      for (const action of p.actions) expect(action).toMatch(/^[a-z0-9-]+:[A-Za-z0-9]+$/);
    }
    expect(UNSCOPED_NOTE).toContain("Describe, Pricing and Cost Explorer");
  });

  it("the policy grants each listed action, and every change is conditioned on the managed tag", () => {
    const policy = rolePolicy({ partition: "aws", account: "123456789012", bucket: "hangar-snapshots" });
    const granted = new Set(policy.Statement.flatMap((s) => s.Action));
    expect(allActions().filter((a) => !granted.has(a))).toEqual([]);
    const changes = /^ec2:(Run|Start|Stop|Terminate|Create|Delete|Attach|Detach)/;
    for (const statement of policy.Statement) {
      // Tagging is limited to the create calls; a launch names an image, subnet and security group, none of them ours.
      if (statement.Sid === "TagOnCreate") continue;
      // An image is Amazon's or Canonical's (ec2:Owner), or tagged; subnets and groups are tagged, or listed in the setup.
      if (statement.Sid === "LaunchFromImages") {
        expect(statement.Action).toEqual(["ec2:RunInstances"]);
        expect(statement.Condition).toEqual({ StringEquals: { "ec2:Owner": ["amazon", "099720109477"] } });
        continue;
      }
      expect(statement.Sid).not.toBe("LaunchIntoListed");
      for (const action of statement.Action.filter((a) => changes.test(a))) {
        expect({ action, sid: statement.Sid, condition: JSON.stringify(statement.Condition ?? {}) }).toMatchObject({ condition: expect.stringContaining(MANAGED_TAG) });
      }
    }
    expect(rolePolicy({ partition: "aws", account: "1" }).Statement.some((s) => s.Action.some((a) => a.startsWith("s3:")))).toBe(false);
  });
});

describe("live pricing on the fake Price List API", () => {
  let fake: FakeAws;
  beforeAll(async () => {
    fake = await startFakeAws({ region: "eu-central-1" });
  });
  afterAll(async () => fake.close());

  it("prices on-demand from GetProducts and spot from the price history, and keeps the sheet a day", async () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const live = awsLivePricing({ credentials: () => fake.credentials, endpoints: fake.endpoints, types: ["t3.medium", "c7g.large"], now: () => clock });
    const sheet = await live.sheet("aws", "eu-central-1");
    const bundled = bundledSheet("aws", "eu-central-1")!;
    expect(sheet.compute["t3.medium"]!.onDemand).toBeCloseTo(bundled.compute["t3.medium"]!.onDemand * 1.01, 6);
    expect(sheet.compute["t3.medium"]!.spot).toBeLessThan(sheet.compute["t3.medium"]!.onDemand);
    expect(sheet.diskGbMonthly).toBe(bundled.diskGbMonthly);
    expect(sheet.snapshotGbMonthly).toBe(bundled.snapshotGbMonthly ?? 0.05);
    const calls = fake.calls.length;
    await live.sheet("aws", "eu-central-1");
    expect(fake.calls.length).toBe(calls);
    clock += 25 * 3600_000;
    await live.sheet("aws", "eu-central-1");
    expect(fake.calls.length).toBeGreaterThan(calls);
    await expect(live.sheet("gcp", "europe-west1")).rejects.toThrow("no live prices for gcp");
  });

  it("asks ap-south-1 when us-east-1 does not answer", async () => {
    const regions: string[] = [];
    const transport: Transport = async (url, request) => {
      const region = /Credential=[^/]+\/\d+\/([^/]+)\/pricing\//.exec(request.headers.authorization ?? request.headers.Authorization ?? "")?.[1];
      if (region) regions.push(region);
      if (region === "us-east-1") return { status: 503, body: JSON.stringify({ __type: "ServiceUnavailableException" }) };
      return fetchTransport(url, request);
    };
    const live = awsLivePricing({ credentials: () => fake.credentials, endpoints: fake.endpoints, transport, types: ["t3.medium"] });
    expect((await live.sheet("aws", "eu-central-1")).compute["t3.medium"]).toBeDefined();
    expect(regions).toContain("us-east-1");
    expect(regions).toContain("ap-south-1");
  });

  it("asks a few at a time, gives up after its deadline, and remembers a failure for a minute", async () => {
    let inFlight = 0;
    let most = 0;
    const counting: Transport = async (url, request) => {
      inFlight++;
      most = Math.max(most, inFlight);
      try {
        return await fetchTransport(url, request);
      } finally {
        inFlight--;
      }
    };
    const types = ["t3.medium", "t3.large", "t3.xlarge", "c7g.large", "c7g.xlarge", "m7i.large", "m7i.xlarge", "r7i.large"];
    await awsLivePricing({ credentials: () => fake.credentials, endpoints: fake.endpoints, transport: counting, types, concurrency: 3 }).sheet("aws", "eu-central-1");
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(3);

    // A Price List API that never answers: the sheet fails at the deadline, not after each request's timeout.
    let clock = Date.parse("2026-12-01T00:00:00Z");
    let asked = 0;
    const hanging: Transport = (url, request) => (/pricing/.test(request.headers.authorization ?? request.headers.Authorization ?? "") ? (asked++, new Promise(() => undefined)) : fetchTransport(url, request));
    const live = awsLivePricing({ credentials: () => fake.credentials, endpoints: fake.endpoints, transport: hanging, types: ["t3.medium"], deadlineMs: 300, now: () => clock });
    const started = Date.now();
    const [a, b] = await Promise.allSettled([live.sheet("aws", "eu-central-1"), live.sheet("aws", "eu-central-1")]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(a.status).toBe("rejected");
    expect(String((a as PromiseRejectedResult).reason)).toContain("did not answer within 300 ms");
    expect(b.status).toBe("rejected");
    const askedOnce = asked;
    // The three questions of one fetch, shared by both callers.
    expect(askedOnce).toBeLessThanOrEqual(3);
    // Within the minute: fails at once, asking nothing. After it: asks again.
    await expect(live.sheet("aws", "eu-central-1")).rejects.toThrow("did not answer");
    expect(asked).toBe(askedOnce);
    clock += 61_000;
    await expect(live.sheet("aws", "eu-central-1")).rejects.toThrow("did not answer");
    expect(asked).toBeGreaterThan(askedOnce);
  });

  it("reads the on-demand price of a Price List product", () => {
    expect(onDemandPrice({ terms: { OnDemand: { a: { priceDimensions: { b: { pricePerUnit: { USD: "0.0416000000" } } } } } } })).toBe(0.0416);
    expect(onDemandPrice({ terms: { OnDemand: { a: { priceDimensions: { b: { pricePerUnit: { USD: "0.0000000000" } } } } } } })).toBeUndefined();
  });
});

describe("the snapshot bucket", () => {
  let fake: FakeAws;
  beforeAll(async () => {
    fake = await startFakeAws({ region: "eu-central-1" });
  });
  afterAll(async () => fake.close());
  const options = (bucket: string) => ({ client: awsClient({ region: fake.region, credentials: () => fake.credentials, endpoints: fake.endpoints }), region: fake.region, bucket, pathStyle: true });

  it("makes one with public access blocked, encryption, a TLS-only policy and a rule that never expires a current object", async () => {
    expect(await createBucket(options("hangar-snaps"))).toEqual({ ok: true });
    const made = fake.buckets.get("hangar-snaps")!;
    expect(made.config.publicAccessBlock).toContain("<RestrictPublicBuckets>true</RestrictPublicBuckets>");
    expect(made.config.encryption).toContain("<SSEAlgorithm>AES256</SSEAlgorithm>");
    expect(JSON.parse(made.config.policy!)).toMatchObject({ Statement: [{ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } }] });
    expect(made.config.lifecycle).not.toContain("<Expiration>");
    // The check's test object is gone.
    expect(made.objects.size).toBe(0);
    // Made again (a second provider on the same bucket): configured the same, no error.
    expect(await createBucket(options("hangar-snaps"))).toEqual({ ok: true });
  });

  it("tags what it makes, and leaves a bucket the account owns alone unless it is tagged hangar-managed (S7)", async () => {
    expect(fake.buckets.get("hangar-snaps")!.config.tagging).toContain("<Key>hangar-managed</Key><Value>true</Value>");
    // The user's own bucket, with objects and a policy: refused, nothing changed.
    fake.buckets.set("their-data", { objects: new Map([["report.csv", Buffer.from("a,b")]]), config: { policy: "theirs" } });
    const theirs = await createBucket(options("their-data"));
    expect(theirs).toMatchObject({ ok: false, step: "create", reason: expect.stringContaining("with objects in it and not tagged hangar-managed=true") });
    expect(fake.buckets.get("their-data")!.config).toEqual({ policy: "theirs" });
    // An empty one: refused, saying how to hand it over; tagged, it is configured.
    fake.buckets.set("their-empty", { objects: new Map(), config: {} });
    expect(await createBucket(options("their-empty"))).toMatchObject({ ok: false, reason: expect.stringContaining("tag it hangar-managed=true and test again") });
    expect(fake.buckets.get("their-empty")!.config).toEqual({});
    fake.buckets.get("their-empty")!.config.tagging = "<Tagging><TagSet><Tag><Key>hangar-managed</Key><Value>true</Value></Tag></TagSet></Tagging>";
    expect(await createBucket(options("their-empty"))).toEqual({ ok: true });
    expect(fake.buckets.get("their-empty")!.config.encryption).toContain("AES256");
  });

  it("checks an existing one by writing, reading and deleting, and says which step failed", async () => {
    expect(await checkBucket(options("hangar-snaps"))).toEqual({ ok: true });
    expect(await checkBucket(options("not-there"))).toEqual({ ok: false, step: "write", reason: "S3 answered NoSuchBucket" });
  });
});

describe("the connection test", () => {
  let fake: FakeAws;
  beforeAll(async () => {
    fake = await startFakeAws({ region: "eu-central-1" });
  });
  afterAll(async () => fake.close());
  const run = (extra: Partial<Parameters<typeof testConnection>[0]> = {}) =>
    testConnection({ region: fake.region, roleArn: fake.roleArn, externalId: fake.externalId, credentials: () => fake.credentials, client: { endpoints: fake.endpoints }, ...extra });

  it("signs in, assumes the role, finds every permission and checks the bucket", async () => {
    const checks = await run({ snapshotBucket: "hangar-test-snaps", createBucket: true });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(["signs in", "assumes the role", "permissions", "what cannot be scoped", "network", "snapshot bucket"]);
    expect(checks.find((c) => c.name === "what cannot be scoped")!.message).toContain("Describe, Pricing and Cost Explorer");
  });

  it("names the missing permissions, failing only for required ones", async () => {
    fake.denied.add("ec2:TerminateInstances");
    fake.denied.add("ce:GetCostAndUsage");
    try {
      const checks = await run();
      expect(checks.find((c) => c.name === "permissions")).toMatchObject({ ok: false, message: expect.stringContaining("start, stop and remove its own instances and volumes (ec2:TerminateInstances)") });
      expect(checks.find((c) => c.name === "optional permissions")).toMatchObject({ ok: false, warning: true, message: expect.stringContaining("billed cost (ce:GetCostAndUsage)") });
    } finally {
      fake.denied.clear();
    }
  });

  it("fails when the role may not launch into the subnets and security groups it would use, the default VPC's included", async () => {
    const network = async (extra: Partial<Parameters<typeof testConnection>[0]> = {}) => (await run(extra)).find((c) => c.name === "network")!;
    try {
      // Untagged but allowed (listed in the setup): fine.
      expect(await network()).toMatchObject({ ok: true, message: expect.stringContaining("the default VPC's") });
      // The default VPC's subnets, untagged and not listed: every launch would be refused, so the test fails.
      fake.deniedResources.add(":subnet/");
      const refused = await network();
      expect(refused).toMatchObject({ ok: false });
      expect(refused.warning).toBeUndefined();
      expect(refused.message).toContain("subnet-0fake000000000000");
      expect(refused.message).toContain("the default VPC's");
      expect(refused.message).toContain("SubnetIds");
      // Tagged hangar-managed=true: not asked of the simulator at all.
      for (const id of ["subnet-0fake000000000000", "subnet-0fake000000000001", "subnet-0fake000000000002"]) fake.networkTags.set(id, { "hangar-managed": "true" });
      expect(await network()).toMatchObject({ ok: true });
      // Named ones that are not refused, and a group that is.
      fake.deniedResources.clear();
      fake.deniedResources.add(":security-group/sg-0theirs");
      const named = await network({ subnetIds: ["subnet-0fake000000000001"], securityGroupIds: ["sg-0theirs000000000"] });
      expect(named.ok).toBe(false);
      expect(named.message).toContain("sg-0theirs000000000");
      expect(named.message).not.toContain("default VPC");
      expect(await network({ subnetIds: ["subnet-0nosuch0000000000"] })).toMatchObject({ ok: false, message: "none of the subnets set was found in this region" });
    } finally {
      fake.deniedResources.clear();
      fake.networkTags.clear();
    }
  });

  it("with spot capacity, says when the account lacks EC2 Spot's service-linked role, and how to make it", async () => {
    expect((await run()).some((c) => c.name === "spot role")).toBe(false);
    expect((await run({ spot: true })).find((c) => c.name === "spot role")).toMatchObject({ ok: true });
    fake.spotRole = false;
    try {
      const missing = (await run({ spot: true })).find((c) => c.name === "spot role")!;
      expect(missing).toMatchObject({ ok: false, warning: true });
      expect(missing.message).toContain("AWSServiceRoleForEC2Spot");
      expect(missing.message).toContain("create_spot_role");
      fake.denied.add("iam:GetRole");
      const unknown = (await run({ spot: true })).find((c) => c.name === "spot role")!;
      expect(unknown).toMatchObject({ ok: false, warning: true, message: expect.stringContaining("could not check") });
    } finally {
      fake.spotRole = true;
      fake.denied.clear();
    }
  });

  it("stops at the first step that fails: a wrong ExternalId, or credentials AWS refuses", async () => {
    const wrongId = await run({ externalId: "not-the-external-id-0000" });
    expect(wrongId.map((c) => [c.name, c.ok])).toEqual([["signs in", true], ["assumes the role", false]]);
    expect(wrongId[1]!.message).toContain("ExternalId");
    const wrongKey = await run({ credentials: () => ({ accessKeyId: "AKIAWRONGWRONGWRONG0", secretAccessKey: "wrong-secret-wrong-secret" }) });
    expect(wrongKey).toEqual([{ name: "signs in", ok: false, message: "AWS refused the credentials (SignatureDoesNotMatch)" }]);
    // No message carries the account id or a key.
    expect(JSON.stringify([...wrongId, ...wrongKey])).not.toMatch(/123456789012|AKIA/);
  });

  it("asks the simulator about every listed action, each on a resource shaped like the provider's", () => {
    const plan = simulationPlan({ partition: "aws", account: "123456789012", region: "eu-central-1", roleArn: "arn:aws:iam::123456789012:role/hangar", bucket: "b", createBucket: true });
    expect([...new Set(plan.flatMap((q) => q.actions))].sort()).toEqual(allActions());
    expect(plan.find((q) => q.actions.includes("iam:PassRole"))!.resource).toBe("arn:aws:iam::123456789012:role/hangar-instance");
    expect(simulationPlan({ partition: "aws", account: "1", region: "eu-central-1", roleArn: "r" }).some((q) => q.actions.some((a) => a.startsWith("s3:")))).toBe(false);
  });
});

describe("keyless sign-in (AssumeRoleWithWebIdentity) on the fake AWS", () => {
  let fake: FakeAws;
  let issuer: TestIssuer;
  let foreign: TestIssuer;
  beforeAll(async () => {
    fake = await startFakeAws({ region: "eu-central-1" });
    issuer = await startTestIssuer();
    foreign = await startTestIssuer();
    // What the generated template makes: the issuer as an IAM OIDC provider, the role trusting it for this user's subject.
    fake.webIdentity = {
      providers: [{ url: issuer.host, clientIds: [WEB_IDENTITY_AUDIENCE] }],
      trust: webIdentityTrust({ federated: `arn:aws:iam::123456789012:oidc-provider/${issuer.host}`, host: issuer.host, externalId: fake.externalId }),
      allowHttp: true,
    };
  });
  afterAll(async () => {
    await Promise.all([fake.close(), issuer.close(), foreign.close()]);
  });
  const mine = () => ({ sub: webIdentitySubject(fake.externalId), aud: WEB_IDENTITY_AUDIENCE });
  /** The role's account as the credentials from a token see it, or the STS error code. */
  const signIn = async (token: () => Promise<string>) => {
    const credentials = webIdentityCredentials({ token, region: fake.region, roleArn: fake.roleArn, client: { endpoints: fake.endpoints, backoffMs: [] } });
    const client = awsClient({ region: fake.region, endpoints: fake.endpoints, credentials, backoffMs: [] });
    try {
      const answer = await client.query("sts", "GetCallerIdentity");
      return JSON.stringify(answer).includes("123456789012") ? "ok" : "no account";
    } catch (error) {
      return isAwsError(error) ? error.code : String(error);
    }
  };

  it("assumes the role with the user's token, and STS rejects a wrong audience, another user's subject, an expired token and a foreign issuer", async () => {
    expect(await signIn(() => issuer.token(mine()))).toBe("ok");
    expect(await signIn(() => issuer.token({ ...mine(), aud: "hangar" }))).toBe("InvalidIdentityToken");
    expect(await signIn(() => issuer.token({ ...mine(), sub: webIdentitySubject("hangar-another-users-external") }))).toBe("AccessDenied");
    expect(await signIn(() => issuer.token({ ...mine(), sub: `env:user-1/env-1` }))).toBe("AccessDenied");
    expect(await signIn(() => issuer.token({ ...mine(), expiresInSeconds: -120 }))).toBe("ExpiredTokenException");
    // An issuer the account has no OIDC provider for, and one claiming to be ours but signed with its own key.
    expect(await signIn(() => foreign.token(mine()))).toBe("InvalidIdentityToken");
    expect(await signIn(() => foreign.token({ ...mine(), iss: issuer.url }))).toBe("InvalidIdentityToken");
    expect(fake.webIdentityCalls.map((c) => c.result)).toEqual(["ok", "InvalidIdentityToken", "AccessDenied", "AccessDenied", "ExpiredTokenException", "InvalidIdentityToken", "InvalidIdentityToken"]);
  });

  it("the connection test signs in keyless, says the issuer must be public https, and names the subject the trust policy must pin", async () => {
    const run = (token: () => Promise<string>) => testConnection({ region: fake.region, roleArn: fake.roleArn, externalId: fake.externalId, webIdentity: { issuer: issuer.url, token }, client: { endpoints: fake.endpoints } });
    const checks = await run(() => issuer.token(mine()));
    expect(checks.filter((c) => !c.ok && !c.warning)).toEqual([]);
    expect(checks.map((c) => c.name).slice(0, 3)).toEqual(["identity issuer", "signs in", "assumes the role"]);
    expect(checks[0]).toMatchObject({ warning: true, message: expect.stringContaining("must be public https; it is served over http") });
    const refused = await run(() => issuer.token({ ...mine(), sub: webIdentitySubject("hangar-another-users-external") }));
    expect(refused.at(-1)).toMatchObject({ name: "assumes the role", ok: false, message: expect.stringContaining(`the subject ${webIdentitySubject(fake.externalId)}`) });
    const unsigned = await run(() => Promise.reject(new Error("no key")));
    expect(unsigned.at(-1)).toEqual({ name: "signs in", ok: false, message: "Hangar's identity issuer could not sign a token" });
    // No check carries a token.
    expect(JSON.stringify([...checks, ...refused, ...unsigned])).not.toContain("eyJ");
  });

  it("tells a public https issuer from one AWS cannot reach", () => {
    expect(notPublic("https://hangar.example.com")).toBeUndefined();
    expect(notPublic("https://hangar.example.com/identity")).toBeUndefined();
    expect(notPublic("http://hangar.example.com")).toContain("http");
    for (const url of ["https://localhost:8080", "https://broker", "https://hangar.internal", "https://hangar.test", "https://10.0.0.4", "https://192.168.1.2", "https://172.20.0.1", "https://[::1]", "https://[fd00::1]"]) expect(notPublic(url)).toBeDefined();
  });
});

describe("hangar provider serve aws", () => {
  it("reads its options from flags, then HANGAR_AWS_* variables, and its credentials only from the environment", async () => {
    const { config, positionals, serve } = configFromArgs(["--region", "eu-west-1", "--subnets", "subnet-a, subnet-b", "--serve", "9000", "status"], { HANGAR_AWS_ROLE_ARN: "arn:aws:iam::1:role/hangar", HANGAR_AWS_BUNDLE_IMAGE: "ghcr.io/x/bundle:1", HANGAR_AWS_TOKEN: "t" });
    expect(config).toMatchObject({ region: "eu-west-1", roleArn: "arn:aws:iam::1:role/hangar", subnetIds: ["subnet-a", "subnet-b"], bundleImage: "ghcr.io/x/bundle:1", instanceProfile: "hangar-instance" });
    expect(positionals).toEqual(["status"]);
    expect(serve).toEqual({ port: 9000, host: "127.0.0.1", token: "t" });
    await expect(main(["--region", "eu-west-1", "--bundle-image", "b", "capabilities"], { env: {} })).rejects.toThrow("set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  });

  it("refuses to start without a tag key (the owner tag would be an unkeyed hash), and gives each provider its own prefix", async () => {
    const keys = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "example" };
    await expect(main(["--region", "eu-west-1", "--bundle-image", "b", "capabilities"], { env: keys })).rejects.toThrow("set HANGAR_AWS_TAG_KEY");
    await expect(main(["--region", "eu-west-1", "--bundle-image", "b", "capabilities"], { env: { ...keys, HANGAR_AWS_TAG_KEY: "short" } })).rejects.toThrow("too short");
    const a = configFromArgs(["--region", "eu-west-1", "--role-arn", "arn:aws:iam::1:role/a"], {}).config.namePrefix;
    const b = configFromArgs(["--region", "eu-west-1", "--role-arn", "arn:aws:iam::1:role/b"], {}).config.namePrefix;
    expect(a).toMatch(/^h[0-9a-f]{12}$/);
    expect(b).not.toBe(a);
    expect(configFromArgs(["--region", "eu-west-1", "--role-arn", "arn:aws:iam::1:role/a"], {}).config.namePrefix).toBe(a!);
    expect(configFromArgs(["--name-prefix", "shared"], {}).config.namePrefix).toBe("shared");
  });

  it("refuses a region outside the aws partition, saying why", async () => {
    const env = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "example", HANGAR_AWS_TAG_KEY: "a-tag-key-of-sixteen-or-more" };
    await expect(main(["--region", "cn-north-1", "--bundle-image", "b", "capabilities"], { env })).rejects.toThrow("AWS China");
    await expect(main(["--region", "us-gov-west-1", "--bundle-image", "b", "capabilities"], { env })).rejects.toThrow("AWS GovCloud");
    expect(unsupportedPartition("us-iso-east-1")).toContain("isolated");
    expect(unsupportedPartition("eu-central-1")).toBeUndefined();
    expect(unsupportedPartition("us-east-1")).toBeUndefined();
  });

  it("answers a lasting verb from a detached worker as soon as it answers, and leaves the worker running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-aws-worker-"));
    try {
      const marker = join(dir, "finished");
      // A worker that reads its request, answers, then keeps working (as a create's provisioning does).
      const script = `const input = await new Response(Bun.stdin.stream()).text(); console.log(JSON.stringify({ result: { echoed: JSON.parse(input).envId, worker: process.env.HANGAR_AWS_WORKER } })); await Bun.sleep(1500); require("node:fs").writeFileSync(${JSON.stringify(marker)}, "done");`;
      const started = Date.now();
      const line = await detached([process.execPath, "-e", script], JSON.stringify({ envId: "env-1" }), { ...process.env, HANGAR_AWS_WORKER: "1" }, join(dir, "worker.log"));
      expect(Date.now() - started).toBeLessThan(1500);
      expect(JSON.parse(line)).toEqual({ result: { echoed: "env-1", worker: "1" } });
      expect(existsSync(marker)).toBe(false);
      for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(50);
      expect(readFileSync(marker, "utf8")).toBe("done");
      await expect(detached([process.execPath, "-e", "process.exit(3)"], "", process.env, join(dir, "worker.log"))).rejects.toThrow("exited 3 without answering");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs its workers in the user's own state directory, never through a planted link", () => {
    expect(workerLogPath({ HOME: "/home/someone" })).toBe("/home/someone/.local/state/hangar/provider-aws.log");
    expect(workerLogPath({ XDG_STATE_HOME: "/var/state/me", HOME: "/home/someone" })).toBe("/var/state/me/hangar/provider-aws.log");
    const dir = mkdtempSync(join(tmpdir(), "hangar-aws-log-"));
    try {
      const path = join(dir, "hangar", "provider-aws.log");
      closeSync(openWorkerLog(path));
      expect(statSync(join(dir, "hangar")).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      // A symlink where the log goes (someone else's file, or /etc/passwd) is refused, and its target untouched.
      const target = join(dir, "target");
      writeFileSync(target, "theirs");
      rmSync(path);
      symlinkSync(target, path);
      expect(() => openWorkerLog(path)).toThrow();
      expect(readFileSync(target, "utf8")).toBe("theirs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
