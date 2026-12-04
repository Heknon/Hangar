import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { awsClient } from "@hangar/aws";
import { startFakeKms, type FakeKms } from "@hangar/aws/testing";
import { IdentityIssuer } from "./identity.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awsCredentialChain, derToJose, guardedTransport, KmsSigner, kmsKid, kmsRegion } from "./identity-kms.ts";
import type { Store } from "./store.ts";

/** The workload identity issuer with its key in AWS KMS (a fake KMS): ES256 tokens that verify against its JWKS. */

let kms: FakeKms;
beforeAll(async () => {
  kms = await startFakeKms();
});
afterAll(async () => kms?.close());

const signer = (allowPrivate = ["127.0.0.1/32"], credentials = () => kms.credentials) =>
  new KmsSigner(kms.keyArn, awsClient({ region: kmsRegion(kms.keyArn), credentials, endpoints: { kms: kms.url }, transport: guardedTransport(allowPrivate), backoffMs: [] }));
// With KMS the store holds no key: the issuer never reads it.
const issuerWith = (s: KmsSigner) => new IdentityIssuer({ store: {} as Store, issuer: "https://hangar.example.com", now: Date.now, kms: s });

describe("the identity issuer's key in KMS", () => {
  it("signs ES256 with the key ARN's hash as kid, and the JWKS from GetPublicKey verifies it", async () => {
    const issuer = issuerWith(signer());
    expect(issuer.discovery().id_token_signing_alg_values_supported).toEqual(["ES256"]);
    const { token } = await issuer.mint({ sub: "provider:hangar-0123", env_id: "e1" }, "sts.amazonaws.com");
    expect(decodeProtectedHeader(token)).toEqual({ alg: "ES256", kid: kmsKid(kms.keyArn), typ: "JWT" });
    const jwks = await issuer.jwks();
    expect(jwks.keys).toEqual([expect.objectContaining({ kty: "EC", crv: "P-256", alg: "ES256", use: "sig", kid: kmsKid(kms.keyArn) })]);
    expect(jwks.keys[0]).not.toHaveProperty("d");
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), { issuer: "https://hangar.example.com", audience: "sts.amazonaws.com" });
    expect(payload).toMatchObject({ sub: "provider:hangar-0123", env_id: "e1" });
    // The kid names no account or key id.
    expect(kmsKid(kms.keyArn)).not.toContain("123456789012");
    expect(kms.calls).toContain("kms:Sign ok");
  });

  it("signs a token longer than KMS's 4096-byte message limit as a digest", async () => {
    const issuer = issuerWith(signer());
    const networks = Array.from({ length: 200 }, (_, i) => `network-with-a-long-name-${i}`);
    const { token } = await issuer.mint({ sub: "env:alice/e1", networks } as never, "sts.amazonaws.com");
    expect(token.split(".").slice(0, 2).join(".").length).toBeGreaterThan(4096);
    await jwtVerify(token, createLocalJWKSet(await issuer.jwks()), { audience: "sts.amazonaws.com" });
  });

  it("reaches KMS only through the outbound guard, and fails to mint when KMS refuses", async () => {
    await expect(issuerWith(signer([])).mint({ sub: "provider:x" }, "sts.amazonaws.com")).rejects.toThrow();
    await expect(issuerWith(signer(undefined, () => ({ accessKeyId: kms.credentials.accessKeyId, secretAccessKey: "wrong-secret-wrong-secret" }))).jwks()).rejects.toThrow();
    kms.denied = true;
    try {
      await expect(issuerWith(signer()).mint({ sub: "provider:x" }, "sts.amazonaws.com")).rejects.toThrow();
    } finally {
      kms.denied = false;
    }
  });

  it("turns a DER signature into JWS's r and s, and refuses a key ARN that is not one", () => {
    const der = Buffer.from("3045022100" + "ff".repeat(32) + "0220" + "01".repeat(32), "hex");
    expect(derToJose(der).toString("hex")).toBe("ff".repeat(32) + "01".repeat(32));
    const short = Buffer.from("3026020101" + "0221" + "00" + "80".repeat(32), "hex");
    expect(derToJose(short).toString("hex")).toBe("00".repeat(31) + "01" + "80".repeat(32));
    expect(() => derToJose(Buffer.from("00", "hex"))).toThrow();
    expect(kmsRegion("arn:aws:kms:eu-central-1:123456789012:key/0f0e")).toBe("eu-central-1");
    expect(() => kmsRegion("arn:aws:kms:eu-central-1:123456789012:alias/hangar")).toThrow();
  });

  it("keeps a rotated-out key in the JWKS, so its tokens still verify; one KMS no longer answers for drops out", async () => {
    const next = await startFakeKms();
    try {
      const old = signer();
      const fresh = new KmsSigner(next.keyArn, awsClient({ region: kmsRegion(next.keyArn), credentials: () => next.credentials, endpoints: { kms: next.url }, transport: guardedTransport(["127.0.0.1/32"]), backoffMs: [] }));
      const before = await issuerWith(old).mint({ sub: "provider:hangar-0123" }, "sts.amazonaws.com");
      const rotated = new IdentityIssuer({ store: {} as Store, issuer: "https://hangar.example.com", now: Date.now, kms: fresh, kmsPrevious: [old] });
      const jwks = await rotated.jwks();
      expect(jwks.keys.map((k) => k.kid)).toEqual([kmsKid(next.keyArn), kmsKid(kms.keyArn)]);
      // A token the old key signed (in flight during the rotation) verifies; new ones are signed by the new key.
      await jwtVerify(before.token, createLocalJWKSet(jwks), { audience: "sts.amazonaws.com" });
      const after = await rotated.mint({ sub: "provider:hangar-0123" }, "sts.amazonaws.com");
      expect(decodeProtectedHeader(after.token).kid).toBe(kmsKid(next.keyArn));
      kms.denied = true;
      try {
        const gone = new IdentityIssuer({ store: {} as Store, issuer: "https://hangar.example.com", now: Date.now, kms: fresh, kmsPrevious: [signer()] });
        expect((await gone.jwks()).keys.map((k) => k.kid)).toEqual([kmsKid(next.keyArn)]);
      } finally {
        kms.denied = false;
      }
    } finally {
      await next.close();
    }
  });
});

describe("the broker's AWS credentials for KMS: AWS's default chain", () => {
  const loopback = guardedTransport(["127.0.0.1/32"]);

  it("reads the environment's keys first, again on every call", async () => {
    const env: NodeJS.ProcessEnv = { AWS_ACCESS_KEY_ID: "AKIAENV000000000001", AWS_SECRET_ACCESS_KEY: "env-secret" };
    const chain = awsCredentialChain({ env, region: "eu-central-1", transport: loopback, imdsTransport: loopback, imdsUrl: "http://127.0.0.1:9" });
    expect(await chain()).toEqual({ accessKeyId: "AKIAENV000000000001", secretAccessKey: "env-secret" });
    env.AWS_SESSION_TOKEN = "session";
    expect(await chain()).toMatchObject({ sessionToken: "session" });
  });

  it("assumes AWS_ROLE_ARN with the web identity token file (EKS IRSA), reading the file again when it refreshes", async () => {
    const seen: string[] = [];
    const sts = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const params = new URLSearchParams(await request.text());
        seen.push(`${params.get("Action")} ${params.get("RoleArn")} ${params.get("WebIdentityToken")} ${request.headers.get("authorization") ? "signed" : "unsigned"}`);
        const n = seen.length;
        return new Response(`<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>ASIAIRSA00000000000${n}</AccessKeyId><SecretAccessKey>irsa-secret-${n}</SecretAccessKey><SessionToken>irsa-session-${n}</SessionToken><Expiration>${new Date(clock + 3600_000).toISOString()}</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`, { headers: { "content-type": "text/xml" } });
      },
    });
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const dir = mkdtempSync(join(tmpdir(), "hangar-irsa-"));
    try {
      const file = join(dir, "token");
      writeFileSync(file, "token-one\n");
      const env = { AWS_WEB_IDENTITY_TOKEN_FILE: file, AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/hangar-broker" };
      const chain = awsCredentialChain({ env, region: "eu-central-1", transport: loopback, imdsTransport: loopback, imdsUrl: "http://127.0.0.1:9", endpoints: { sts: `http://127.0.0.1:${sts.port}` }, now: () => clock });
      expect(await chain()).toEqual({ accessKeyId: "ASIAIRSA000000000001", secretAccessKey: "irsa-secret-1", sessionToken: "irsa-session-1" });
      expect(await chain()).toMatchObject({ accessKeyId: "ASIAIRSA000000000001" });
      writeFileSync(file, "token-two\n");
      clock += 3600_000;
      expect(await chain()).toMatchObject({ accessKeyId: "ASIAIRSA000000000002" });
      expect(seen).toEqual(["AssumeRoleWithWebIdentity arn:aws:iam::123456789012:role/hangar-broker token-one unsigned", "AssumeRoleWithWebIdentity arn:aws:iam::123456789012:role/hangar-broker token-two unsigned"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      sts.stop(true);
    }
  });

  it("falls back to the instance role over IMDSv2, refreshing before it expires", async () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const asked: string[] = [];
    let issued = 0;
    const imds = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        asked.push(`${request.method} ${path}`);
        if (request.method === "PUT" && path === "/latest/api/token") return new Response("imds-session");
        if (request.headers.get("x-aws-ec2-metadata-token") !== "imds-session") return new Response("", { status: 401 });
        if (path === "/latest/meta-data/iam/security-credentials/") return new Response("hangar-broker-role");
        issued++;
        return Response.json({ Code: "Success", AccessKeyId: `ASIAROLE00000000000${issued}`, SecretAccessKey: `role-secret-${issued}`, Token: `role-session-${issued}`, Expiration: new Date(clock + 3600_000).toISOString() });
      },
    });
    try {
      const chain = awsCredentialChain({ env: {}, region: "eu-central-1", transport: loopback, imdsTransport: loopback, imdsUrl: `http://127.0.0.1:${imds.port}`, now: () => clock });
      expect(await chain()).toEqual({ accessKeyId: "ASIAROLE000000000001", secretAccessKey: "role-secret-1", sessionToken: "role-session-1" });
      expect(await chain()).toMatchObject({ accessKeyId: "ASIAROLE000000000001" });
      expect(asked).toEqual(["PUT /latest/api/token", "GET /latest/meta-data/iam/security-credentials/", "GET /latest/meta-data/iam/security-credentials/hangar-broker-role"]);
      clock += 56 * 60_000;
      expect(await chain()).toMatchObject({ accessKeyId: "ASIAROLE000000000002" });
      // Not through a guard that does not allow the metadata service's address.
      const guarded = awsCredentialChain({ env: {}, region: "eu-central-1", transport: loopback, imdsTransport: guardedTransport([]), imdsUrl: `http://127.0.0.1:${imds.port}` });
      await expect(guarded()).rejects.toThrow();
    } finally {
      imds.stop(true);
    }
  });
});
