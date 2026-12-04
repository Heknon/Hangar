import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { awsClient } from "@hangar/aws";
import { startFakeKms, type FakeKms } from "@hangar/aws/testing";
import { IdentityIssuer } from "./identity.ts";
import { derToJose, guardedTransport, KmsSigner, kmsKid, kmsRegion } from "./identity-kms.ts";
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
});
