import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

/**
 * An OIDC issuer on loopback for tests of keyless sign-in that do not run a broker: discovery and JWKS over http
 * (the fake STS takes them with `allowHttp`), and ES256 tokens with whatever claims a test asks for, so a test can
 * present a wrong audience, a wrong subject or an expired token. `foreign` is a second issuer with its own keys.
 */
export interface TestIssuer {
  /** The issuer URL (http://127.0.0.1:<port>), the token's `iss`. */
  url: string;
  /** Its IAM OIDC provider URL: the issuer without the scheme. */
  host: string;
  token(claims: { sub: string; aud: string | string[]; expiresInSeconds?: number; iss?: string }): Promise<string>;
  close(): Promise<void>;
}

export async function startTestIssuer(): Promise<TestIssuer> {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-1", alg: "ES256", use: "sig" };
  let url = "";
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://issuer").pathname;
    const body = path === "/.well-known/openid-configuration" ? { issuer: url, jwks_uri: `${url}/jwks`, id_token_signing_alg_values_supported: ["ES256"] } : path === "/jwks" ? { keys: [jwk] } : undefined;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? { error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    host: url.replace(/^https?:\/\//, ""),
    token: async (claims) => {
      const now = Math.floor(Date.now() / 1000);
      const exp = now + (claims.expiresInSeconds ?? 600);
      return new SignJWT({})
        .setProtectedHeader({ alg: "ES256", kid: "test-1", typ: "JWT" })
        .setIssuer(claims.iss ?? url)
        .setSubject(claims.sub)
        .setAudience(claims.aud)
        .setIssuedAt(Math.min(now, exp - 60))
        .setExpirationTime(exp)
        .sign(privateKey);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
