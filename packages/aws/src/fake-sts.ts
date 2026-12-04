import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, errors as joseErrors, type JWK } from "jose";

/**
 * AWS STS's AssumeRoleWithWebIdentity for tests, written from the STS API reference and IAM's OIDC federation
 * guide, so workload identity is proven against what AWS checks without an AWS account:
 *
 * - the account must have an IAM OIDC provider whose URL is the token's `iss` (without `https://`), and the
 *   token's `aud` must be one of that provider's client IDs ("Incorrect token audience" otherwise);
 * - the issuer's discovery document is fetched from `<iss>/.well-known/openid-configuration`, its `issuer` must be
 *   the token's, and its `jwks_uri` gives the keys; the token's `kid` must be among them and its signature must
 *   verify (RS256 or ES256), and `exp` must not have passed (ExpiredTokenException);
 * - the role's trust policy must allow `sts:AssumeRoleWithWebIdentity` for `Federated` = the provider's ARN, with
 *   its conditions (`StringEquals`/`StringLike` on `<provider-url>:sub` and `<provider-url>:aud`) met;
 * - RoleSessionName is 2-64 of `[\w+=,.@-]`, DurationSeconds 900 to the role's maximum (3600 by default).
 *
 * The answer is STS's XML, with temporary credentials (made up) that expire as asked. Errors are STS's
 * ErrorResponse with its codes. https is required of issuers, as AWS does, unless `allowHttp` (local tests).
 *
 * `webIdentityAssumer` is the check alone, for a fake that serves STS among other services (providers/aws's fake
 * AWS); `startFakeSts` serves it on its own. Written for phase 4b's workload identity (apps/broker), shared since
 * phase 6b's keyless AWS sign-in.
 */

export interface FakeStsRole {
  arn: string;
  /** IAM's trust policy document, as JSON. */
  trust: TrustPolicy;
  maxSessionSeconds?: number;
}

export interface TrustPolicy {
  Version?: string;
  Statement: {
    Effect: "Allow" | "Deny";
    Principal: { Federated: string | string[] };
    Action: string | string[];
    Condition?: Record<string, Record<string, string | string[]>>;
  }[];
}

export interface FakeStsOptions {
  account?: string;
  /** IAM OIDC providers: their URL (an issuer without the scheme) and client IDs (accepted audiences). */
  providers: { url: string; clientIds: string[] }[];
  roles: FakeStsRole[];
  allowHttp?: boolean;
  fetch?: (url: string) => Promise<Response>;
  now?: () => number;
}

export interface AssumedRole {
  arn: string;
  assumedRoleId: string;
  subject: string;
  audience: string;
  provider: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: string;
}

export class StsError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface FakeSts {
  url: string;
  account: string;
  /** Every call: the session name, role and outcome (the error code, or `ok`). */
  calls: { role: string; session: string; result: string }[];
  assume(params: URLSearchParams): Promise<AssumedRole>;
  close(): Promise<void>;
}

const esc = (text: string) => text.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
const asList = (value: string | string[]) => (Array.isArray(value) ? value : [value]);
const like = (pattern: string, value: string) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(value);

/** AssumeRoleWithWebIdentity's checks, as a function of the request's parameters. */
export function webIdentityAssumer(options: FakeStsOptions): Pick<FakeSts, "account" | "calls" | "assume"> {
  const account = options.account ?? "123456789012";
  const fetchImpl = options.fetch ?? ((url: string) => fetch(url));
  const now = options.now ?? Date.now;
  const calls: FakeSts["calls"] = [];

  const keysOf = async (issuer: string): Promise<JWK[]> => {
    try {
      const discovery = (await (await fetchImpl(`${issuer}/.well-known/openid-configuration`)).json()) as { issuer?: string; jwks_uri?: string };
      if (discovery.issuer !== issuer || typeof discovery.jwks_uri !== "string") throw new Error("issuer mismatch");
      const jwks = (await (await fetchImpl(discovery.jwks_uri)).json()) as { keys?: JWK[] };
      return jwks.keys ?? [];
    } catch {
      throw new StsError("InvalidIdentityToken", "Couldn't retrieve verification key from your identity provider,  please reference AssumeRoleWithWebIdentity documentation for requirements");
    }
  };

  const assume = async (params: URLSearchParams): Promise<AssumedRole> => {
    const roleArn = params.get("RoleArn") ?? "";
    const session = params.get("RoleSessionName") ?? "";
    const token = params.get("WebIdentityToken") ?? "";
    try {
      if (params.get("Action") !== "AssumeRoleWithWebIdentity") throw new StsError("InvalidAction", `Could not find operation ${params.get("Action") ?? ""} for version ${params.get("Version") ?? ""}`);
      if (!/^[\w+=,.@-]{2,64}$/.test(session)) throw new StsError("ValidationError", "1 validation error detected: Value at 'roleSessionName' failed to satisfy constraint: Member must satisfy regular expression pattern: [\\w+=,.@-]*");
      if (token.length < 4 || token.length > 20_000) throw new StsError("ValidationError", "1 validation error detected: Value at 'webIdentityToken' failed to satisfy constraint: Member must have length between 4 and 20000");
      const role = options.roles.find((r) => r.arn === roleArn);
      const duration = Number(params.get("DurationSeconds") ?? 3600);
      const max = role?.maxSessionSeconds ?? 3600;
      if (!Number.isInteger(duration) || duration < 900 || duration > 43_200) throw new StsError("ValidationError", "1 validation error detected: Value at 'durationSeconds' failed to satisfy constraint: Member must have value greater than or equal to 900");
      if (duration > max) throw new StsError("ValidationError", `The requested DurationSeconds exceeds the MaxSessionDuration set for this role.`);

      let claims: Record<string, unknown>;
      try {
        claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
        decodeProtectedHeader(token);
      } catch {
        throw new StsError("InvalidIdentityToken", "The ID Token provided is not a valid JWT. (You may see this error if you sent an Access Token)");
      }
      const iss = typeof claims.iss === "string" ? claims.iss : "";
      const url = iss.replace(/^https?:\/\//, "");
      if (!iss.startsWith("https://") && !(options.allowHttp && iss.startsWith("http://"))) throw new StsError("InvalidIdentityToken", `No OpenIDConnect provider found in your account for ${iss}`);
      const provider = options.providers.find((p) => p.url === url);
      if (!provider) throw new StsError("InvalidIdentityToken", `No OpenIDConnect provider found in your account for ${iss}`);
      const audiences = asList((claims.aud as string | string[] | undefined) ?? []);
      // IAM's `aud` condition key is the azp claim when there is one, else aud.
      const audience = typeof claims.azp === "string" ? claims.azp : audiences[0] ?? "";
      if (!audiences.some((aud) => provider.clientIds.includes(aud))) throw new StsError("InvalidIdentityToken", "Incorrect token audience");
      const keys = await keysOf(iss);
      try {
        await jwtVerify(token, createLocalJWKSet({ keys }), { issuer: iss, algorithms: ["RS256", "ES256", "RS384", "RS512", "ES384"], currentDate: new Date(now()), clockTolerance: 0 });
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) {
          throw new StsError("ExpiredTokenException", `Token expired: current date/time ${new Date(now()).toISOString()} must be before the expiration date/time ${new Date(Number(claims.exp) * 1000).toISOString()}`);
        }
        if (error instanceof joseErrors.JWKSNoMatchingKey) throw new StsError("InvalidIdentityToken", "Couldn't retrieve verification key from your identity provider,  please reference AssumeRoleWithWebIdentity documentation for requirements");
        throw new StsError("InvalidIdentityToken", "The web identity token that was passed could not be validated by AWS. Get a new identity token from the identity provider and then retry the request.");
      }
      if (!role) throw new StsError("AccessDenied", "Not authorized to perform sts:AssumeRoleWithWebIdentity", 403);
      const federated = `arn:aws:iam::${account}:oidc-provider/${provider.url}`;
      const values: Record<string, string> = { [`${provider.url}:sub`]: String(claims.sub ?? ""), [`${provider.url}:aud`]: audience };
      const matches = (statement: TrustPolicy["Statement"][number]) =>
        asList(statement.Principal.Federated).includes(federated) &&
        asList(statement.Action).some((action) => action === "sts:AssumeRoleWithWebIdentity" || action === "sts:*") &&
        Object.entries(statement.Condition ?? {}).every(([operator, conditions]) =>
          Object.entries(conditions).every(([key, wanted]) => {
            const value = values[key];
            if (value === undefined) return false;
            if (operator === "StringEquals") return asList(wanted).includes(value);
            if (operator === "StringLike") return asList(wanted).some((pattern) => like(pattern, value));
            return false;
          }),
        );
      const statements = role.trust.Statement;
      if (statements.some((s) => s.Effect === "Deny" && matches(s)) || !statements.some((s) => s.Effect === "Allow" && matches(s))) {
        throw new StsError("AccessDenied", "Not authorized to perform sts:AssumeRoleWithWebIdentity", 403);
      }
      const roleName = roleArn.split("/").at(-1)!;
      const assumed: AssumedRole = {
        arn: `arn:aws:sts::${account}:assumed-role/${roleName}/${session}`,
        assumedRoleId: `AROA${randomBytes(8).toString("hex").toUpperCase()}:${session}`,
        subject: String(claims.sub ?? ""),
        audience,
        provider: federated,
        accessKeyId: `ASIA${randomBytes(8).toString("hex").toUpperCase()}`,
        secretAccessKey: randomBytes(30).toString("base64"),
        sessionToken: randomBytes(64).toString("base64"),
        expiration: new Date(now() + duration * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      };
      calls.push({ role: roleArn, session, result: "ok" });
      return assumed;
    } catch (error) {
      calls.push({ role: roleArn, session, result: error instanceof StsError ? error.code : "InternalFailure" });
      throw error;
    }
  };
  return { account, calls, assume };
}

/** STS's answer to a successful AssumeRoleWithWebIdentity. */
export function webIdentityAnswerXml(r: AssumedRole, requestId: string): string {
  return (
    `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleWithWebIdentityResult>` +
    `<SubjectFromWebIdentityToken>${esc(r.subject)}</SubjectFromWebIdentityToken><Audience>${esc(r.audience)}</Audience>` +
    `<AssumedRoleUser><Arn>${esc(r.arn)}</Arn><AssumedRoleId>${esc(r.assumedRoleId)}</AssumedRoleId></AssumedRoleUser>` +
    `<Credentials><SessionToken>${r.sessionToken}</SessionToken><SecretAccessKey>${r.secretAccessKey}</SecretAccessKey><Expiration>${r.expiration}</Expiration><AccessKeyId>${r.accessKeyId}</AccessKeyId></Credentials>` +
    `<Provider>${esc(r.provider)}</Provider></AssumeRoleWithWebIdentityResult><ResponseMetadata><RequestId>${requestId}</RequestId></ResponseMetadata></AssumeRoleWithWebIdentityResponse>`
  );
}

/** STS's ErrorResponse, with its status. */
export function stsErrorOf(error: unknown, requestId: string): { status: number; body: string } {
  const e = error instanceof StsError ? error : new StsError("InternalFailure", "An internal error occurred", 500);
  return { status: e.status, body: `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>${e.status >= 500 ? "Receiver" : "Sender"}</Type><Code>${e.code}</Code><Message>${esc(e.message)}</Message></Error><RequestId>${requestId}</RequestId></ErrorResponse>` };
}

export async function startFakeSts(options: FakeStsOptions): Promise<FakeSts> {
  const { account, calls, assume } = webIdentityAssumer(options);

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const params = new URLSearchParams(req.method === "POST" ? Buffer.concat(chunks).toString() : new URL(req.url ?? "/", "http://sts").search);
      const requestId = crypto.randomUUID();
      assume(params).then(
        (r) => {
          res.writeHead(200, { "content-type": "text/xml", "x-amzn-requestid": requestId });
          res.end(webIdentityAnswerXml(r, requestId));
        },
        (error: unknown) => {
          const answer = stsErrorOf(error, requestId);
          res.writeHead(answer.status, { "content-type": "text/xml", "x-amzn-requestid": requestId });
          res.end(answer.body);
        },
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    account,
    calls,
    assume,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
