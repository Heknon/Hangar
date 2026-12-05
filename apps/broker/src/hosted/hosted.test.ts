import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { createLogger, silentLogger } from "@islet/telemetry";
import { testDb, testPolicy, testTemplates } from "../testkit.ts";
import { createBroker } from "../broker/broker.ts";
import { requireSchema } from "../broker/migrations.ts";
import { hostedS3Credentials, OidcTokenSource, registerHostedSecrets } from "./credentials.ts";
import { migrateDeploy } from "./migrate.ts";
import { encryptionKeyFrom, HOSTED_VARIABLES, hostedProfile, hostedProfileActive, publicOrigin, s3Prefix, type Env } from "./profile.ts";
import { createHostedHandler, type HostedHandler } from "./vercel.ts";
import { originalRequest } from "../../../../deploy/vercel/function.ts";
import { bundleFunction, layOut } from "../../../../deploy/vercel/build-static.ts";
import { smoke } from "../../../../deploy/vercel/post-deploy.ts";
import { PGlite } from "@electric-sql/pglite";
import { adaptPglite } from "../broker/db.ts";

const ROOT = resolve(import.meta.dir, "../../../..");

/** Every variable a production deployment gets from the kit, with made-up values. */
const PRODUCTION: Env = {
  VERCEL: "1",
  APP_ENV: "production",
  APP_URL: "https://islet.example.test",
  AUTH_URL: "https://islet.example.test",
  VERCEL_URL: "islet-a1b2c3d4e-example-team.vercel.app",
  VERCEL_BRANCH_URL: "islet-git-master-example-team.vercel.app",
  CRON_SECRET: "cron-secret-0123456789abcdef",
  DATABASE_URL: "postgres://app:pw@pooler.db.example.test/islet",
  DATABASE_URL_UNPOOLED: "postgres://app:pw@direct.db.example.test/islet",
  S3_BUCKET: "islet-example-bucket",
  S3_REGION: "eu-central-1",
  S3_PREFIX: "",
  S3_ROLE_ARN: "arn:aws:iam::123456789012:role/islet-example",
  AUTH_SECRET: "auth-secret-0123456789abcdef0123",
  AUTH_GOOGLE_ID: "client-id.example.test",
  AUTH_GOOGLE_SECRET: "google-secret-0123456789",
  ISLET_ENCRYPTION_SECRET: "e".repeat(48),
  ISLET_GATEWAY_SECRET: "g".repeat(48),
};

/** A preview: no APP_URL nor AUTH_URL, its own prefix, the dev deployment as its redirect proxy. */
const PREVIEW: Env = {
  ...PRODUCTION,
  APP_ENV: "preview",
  APP_URL: undefined,
  AUTH_URL: undefined,
  CRON_SECRET: undefined,
  VERCEL_URL: "islet-f9e8d7c6b-example-team.vercel.app",
  VERCEL_BRANCH_URL: "islet-git-feature-example-team.vercel.app",
  S3_PREFIX: "preview/pr-7/",
  AUTH_REDIRECT_PROXY_URL: "https://islet-dev.example.test/api/auth",
};

describe("the hosted profile (env → broker config)", () => {
  it("applies on Vercel or when asked, and not when turned off", () => {
    expect(hostedProfileActive({ VERCEL: "1" })).toBe(true);
    expect(hostedProfileActive({ ISLET_PROFILE: "vercel" })).toBe(true);
    expect(hostedProfileActive({ VERCEL: "1", ISLET_PROFILE: "none" })).toBe(false);
    expect(hostedProfileActive({})).toBe(false);
  });

  it("maps a production deployment's variables", () => {
    const { config, s3, returnOrigins } = hostedProfile(PRODUCTION);
    expect(config.publicUrl).toBe("https://islet.example.test");
    expect(config.instanceName).toBe("Islet");
    expect(config.mode).toBe("cloud");
    expect(config.dataDir).toBe("/tmp/islet");
    expect(config.database).toMatchObject({ url: PRODUCTION.DATABASE_URL, pooler: "transaction", maxConnections: 3, migrate: false });
    expect(config.agents).toMatchObject({ custody: "agent-only", inlineWaitSeconds: 20 });
    expect(config.billing.payments).toMatchObject({ provider: "none" });
    expect(config.background).toMatchObject({ mode: "external", cronSecretEnv: "CRON_SECRET" });
    expect(config.audit.sinks).toEqual([expect.objectContaining({ kind: "postgres" })]);
    expect(config.trustedProxyHops).toBe(1);
    expect(config.telemetry.gaugeRefresh).toBe("tick");
    expect(config.background.cronSecretRequired).toBe(true);
    expect(config.gatewaySecret).toBe(PRODUCTION.ISLET_GATEWAY_SECRET!);
    expect(config.encryptionKey).toBe(encryptionKeyFrom(PRODUCTION.ISLET_ENCRYPTION_SECRET!));
    expect(config.auth.providers).toEqual([expect.objectContaining({ kind: "oidc", id: "google", issuer: "https://accounts.google.com", clientId: PRODUCTION.AUTH_GOOGLE_ID, clientSecretEnv: "AUTH_GOOGLE_SECRET", requireVerifiedEmail: true })]);
    expect(config.auth.authjs).toEqual({ secretEnv: "AUTH_SECRET", returnOrigins, selfOrigins: [] });
    expect(s3).toMatchObject({ kind: "role", roleArn: PRODUCTION.S3_ROLE_ARN, bucket: PRODUCTION.S3_BUCKET, prefix: "", endpoint: "https://s3.eu-central-1.amazonaws.com" });
    expect(config.snapshots.store).toMatchObject({ kind: "s3", bucket: PRODUCTION.S3_BUCKET, prefix: "islet/snapshots/", forcePathStyle: false });
    expect(config.snapshots.hosted).toMatchObject({ bucket: PRODUCTION.S3_BUCKET, prefix: "islet/hosted/" });
    // The team's previews, derived from the deployment's own URLs, and localhost: nothing else.
    expect(returnOrigins).toEqual(["https://islet.example.test", "https://islet-*-example-team.vercel.app", "http://localhost:*", "http://127.0.0.1:*"]);
  });

  it("serves a preview at its branch URL, under its S3 prefix, through the dev deployment's callback", () => {
    const { config, returnOrigins } = hostedProfile(PREVIEW);
    expect(config.publicUrl).toBe("https://islet-git-feature-example-team.vercel.app");
    // It signs in on its deployment URL too (review B2): the host the browser is on.
    expect(config.auth.authjs?.selfOrigins).toEqual(["https://islet-f9e8d7c6b-example-team.vercel.app"]);
    expect(config.instanceName).toBe("Islet (preview)");
    expect(config.background.cronSecretRequired).toBe(false);
    expect(config.auth.authjs?.redirectProxyUrl).toBe("https://islet-dev.example.test/api/auth");
    expect(returnOrigins[0]).toBe("https://islet-dev.example.test");
    expect(config.snapshots.store).toMatchObject({ prefix: "preview/pr-7/islet/snapshots/" });
    expect(config.snapshots.hosted).toMatchObject({ prefix: "preview/pr-7/islet/hosted/" });
    // Without a branch URL, the deployment's own.
    expect(publicOrigin({ VERCEL_URL: "islet-f9e8d7c6b-example-team.vercel.app" })).toBe("https://islet-f9e8d7c6b-example-team.vercel.app");
    // A branch with a dash is not one dev returns sign-ins to: the deployment URL is the public one.
    const dashed = hostedProfile({ ...PREVIEW, VERCEL_BRANCH_URL: "islet-git-feature-x-example-team.vercel.app" });
    expect(dashed.config.publicUrl).toBe("https://islet-f9e8d7c6b-example-team.vercel.app");
    expect(dashed.config.auth.authjs?.selfOrigins).toEqual(["https://islet-git-feature-x-example-team.vercel.app"]);
  });

  it("accepts previews at dev without VERCEL_BRANCH_URL, and from ISLET_PREVIEW_ORIGINS (review R6)", () => {
    const DEV: Env = { ...PRODUCTION, APP_ENV: "dev", APP_URL: "https://dev.example.test", AUTH_URL: "https://dev.example.test", AUTH_REDIRECT_PROXY_URL: "https://dev.example.test/api/auth", CRON_SECRET: undefined };
    const dev = hostedProfile({ ...DEV, VERCEL_BRANCH_URL: undefined });
    expect(dev.returnOrigins).toEqual(["https://dev.example.test", "https://islet-*-example-team.vercel.app", "http://localhost:*", "http://127.0.0.1:*"]);
    const listed = hostedProfile({ ...DEV, VERCEL_URL: "dev.example.test", VERCEL_BRANCH_URL: undefined, ISLET_PREVIEW_ORIGINS: "https://islet-*-example-team.vercel.app, https://review.example.test" });
    expect(listed.returnOrigins).toEqual(["https://dev.example.test", "https://islet-*-example-team.vercel.app", "https://review.example.test", "http://localhost:*", "http://127.0.0.1:*"]);
    for (const bad of ["http://x.example.test", "https://*.vercel.app", "https://a-*-*-example-team.vercel.app", "https://x.example.test/path"]) {
      expect(() => hostedProfile({ ...DEV, ISLET_PREVIEW_ORIGINS: bad })).toThrow("ISLET_PREVIEW_ORIGINS");
    }
  });

  it("puts S3_PREFIX before every key, and refuses one that is not a key prefix", () => {
    expect(s3Prefix({})).toBe("");
    expect(s3Prefix({ S3_PREFIX: "dev/" })).toBe("dev/");
    for (const bad of ["dev", "a b/", "pr-7"]) expect(() => s3Prefix({ S3_PREFIX: bad })).toThrow("S3_PREFIX");
    const dev = hostedProfile({ ...PRODUCTION, APP_ENV: "dev", APP_URL: "https://islet-dev.example.test", AUTH_URL: "https://islet-dev.example.test", S3_PREFIX: "dev/" });
    expect(dev.config.snapshots.store).toMatchObject({ prefix: "dev/islet/snapshots/" });
    expect(dev.config.instanceName).toBe("Islet (dev)");
  });

  it("talks to MinIO with keys, path-style, when S3_ENDPOINT is set (local runs)", () => {
    const { config, s3 } = hostedProfile({ ...PRODUCTION, S3_ROLE_ARN: undefined, S3_ENDPOINT: "http://127.0.0.1:9000", S3_ACCESS_KEY_ID: "minio", S3_SECRET_ACCESS_KEY: "minio-secret" });
    expect(s3).toMatchObject({ kind: "keys", accessKeyId: "minio", endpoint: "http://127.0.0.1:9000" });
    expect(config.snapshots.store).toMatchObject({ endpoint: "http://127.0.0.1:9000", forcePathStyle: true });
    expect(hostedProfile({ ...PRODUCTION, S3_ROLE_ARN: undefined }).s3.kind).toBe("chain");
  });

  it("connects directly when there is no pooler, and reads the optional knobs", () => {
    const { config } = hostedProfile({ ...PRODUCTION, DATABASE_URL_UNPOOLED: PRODUCTION.DATABASE_URL, ISLET_DB_MAX_CONNECTIONS: "5", ISLET_INLINE_WAIT_SECONDS: "25", ISLET_ADMINS: "google:1, google:2", ISLET_INSTANCE_NAME: "Example" });
    expect(config.database.pooler).toBeUndefined();
    expect(config.database.maxConnections).toBe(5);
    expect(config.agents.inlineWaitSeconds).toBe(25);
    expect(config.auth.admins).toEqual(["google:1", "google:2"]);
    expect(config.instanceName).toBe("Example");
  });

  it("names the variable that is missing or wrong", () => {
    const without = (name: string) => ({ ...PRODUCTION, [name]: undefined });
    expect(() => hostedProfile({ ...without("APP_URL"), VERCEL_URL: undefined, VERCEL_BRANCH_URL: undefined })).toThrow("APP_URL");
    for (const name of ["DATABASE_URL", "S3_BUCKET", "S3_REGION", "AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET", "AUTH_SECRET", "ISLET_ENCRYPTION_SECRET", "ISLET_GATEWAY_SECRET"]) {
      expect(() => hostedProfile(without(name))).toThrow(name);
    }
    expect(() => hostedProfile({ ...PRODUCTION, APP_URL: "http://islet.example.test" })).toThrow("APP_URL must be https");
    expect(() => hostedProfile({ ...PRODUCTION, AUTH_URL: "https://other.example.test" })).toThrow("AUTH_URL");
    expect(() => hostedProfile({ ...PRODUCTION, APP_ENV: "staging" })).toThrow("APP_ENV");
    expect(() => hostedProfile({ ...PRODUCTION, ISLET_ENCRYPTION_SECRET: "short" })).toThrow("at least 32");
    expect(() => hostedProfile({ ...PRODUCTION, ISLET_INLINE_WAIT_SECONDS: "55" })).toThrow("ISLET_INLINE_WAIT_SECONDS");
    expect(() => hostedProfile({ ...PRODUCTION, ISLET_DB_MAX_CONNECTIONS: "0" })).toThrow("ISLET_DB_MAX_CONNECTIONS");
  });

  it("derives a stable 256-bit key from the generated secret", () => {
    const key = encryptionKeyFrom("x".repeat(48));
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(encryptionKeyFrom("x".repeat(48))).toBe(key);
    expect(encryptionKeyFrom("y".repeat(48))).not.toBe(key);
  });

  it("lists every variable it reads in .env.example, with a comment and no value", () => {
    const example = readFileSync(join(ROOT, ".env.example"), "utf8").split("\n");
    const listed = new Map<string, number>();
    example.forEach((line, i) => {
      const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      if (match) {
        expect(match[2]).toBe("");
        listed.set(match[1]!, i);
      }
    });
    for (const { name } of HOSTED_VARIABLES) {
      expect(listed.has(name)).toBe(true);
      expect(example[listed.get(name)! - 1]).toStartWith("#");
    }
    // And every variable the profile's code reads is in the list.
    const source = readFileSync(join(import.meta.dir, "profile.ts"), "utf8");
    const read = new Set([...source.matchAll(/env(?:\.|, ")([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!));
    const names = new Set(HOSTED_VARIABLES.map((v) => v.name));
    for (const name of read) expect(names.has(name)).toBe(true);
  });
});

describe("S3 credentials", () => {
  it("assumes S3_ROLE_ARN with the newest Vercel OIDC token, and keeps the answer until it is near expiry", async () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const seen: string[] = [];
    const sts = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const params = new URLSearchParams(await request.text());
        seen.push(`${params.get("Action")} ${params.get("RoleArn")} ${params.get("WebIdentityToken")}`);
        const n = seen.length;
        return new Response(`<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>ASIAEXAMPLE00000000${n}</AccessKeyId><SecretAccessKey>secret-${n}</SecretAccessKey><SessionToken>session-${n}</SessionToken><Expiration>${new Date(clock + 3600_000).toISOString()}</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`, { headers: { "content-type": "text/xml" } });
      },
    });
    try {
      const { s3 } = hostedProfile(PRODUCTION);
      const tokens = new OidcTokenSource({});
      const credentials = hostedS3Credentials(s3, {}, tokens, { stsEndpoint: `http://127.0.0.1:${sts.port}`, now: () => clock });
      await expect(credentials()).rejects.toThrow("no Vercel OIDC token");
      tokens.note("short");
      tokens.note(`oidc-token-one-${"a".repeat(20)}`);
      expect(await credentials()).toEqual({ accessKeyId: "ASIAEXAMPLE000000001", secretAccessKey: "secret-1", sessionToken: "session-1" });
      expect(await credentials()).toMatchObject({ accessKeyId: "ASIAEXAMPLE000000001" });
      tokens.note(`oidc-token-two-${"b".repeat(20)}`);
      clock += 3600_000;
      expect(await credentials()).toMatchObject({ accessKeyId: "ASIAEXAMPLE000000002" });
      expect(seen).toEqual([`AssumeRoleWithWebIdentity ${PRODUCTION.S3_ROLE_ARN} oidc-token-one-${"a".repeat(20)}`, `AssumeRoleWithWebIdentity ${PRODUCTION.S3_ROLE_ARN} oidc-token-two-${"b".repeat(20)}`]);
      // Each token and each set of role credentials is redacted from the moment it is known.
      const lines: string[] = [];
      createLogger({ service: "test", write: (line) => lines.push(line) }).warn("leaked", { error: new Error(`token oidc-token-two-${"b".repeat(20)} key secret-2 session session-2`) });
      expect(lines.join("\n")).not.toContain(`oidc-token-two-${"b".repeat(20)}`);
      expect(lines.join("\n")).not.toMatch(/secret-2|session-2/);
    } finally {
      await sts.stop(true);
    }
  });

  it("uses MinIO's keys, or the default chain's", async () => {
    const keys = hostedProfile({ ...PRODUCTION, S3_ROLE_ARN: undefined, S3_ENDPOINT: "http://127.0.0.1:9000", S3_ACCESS_KEY_ID: "minio", S3_SECRET_ACCESS_KEY: "minio-secret" }).s3;
    expect(await hostedS3Credentials(keys, {}, new OidcTokenSource({}))()).toEqual({ accessKeyId: "minio", secretAccessKey: "minio-secret" });
    const chain = hostedProfile({ ...PRODUCTION, S3_ROLE_ARN: undefined }).s3;
    await expect(hostedS3Credentials(chain, {}, new OidcTokenSource({}))()).rejects.toThrow("no S3 credentials");
    expect(await hostedS3Credentials(chain, { AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t" }, new OidcTokenSource({}))()).toEqual({ accessKeyId: "AKIAEXAMPLE", secretAccessKey: "s", sessionToken: "t" });
  });
});

describe("redaction of the contract's secrets", () => {
  it("registers the variables, and a connection string's password on its own", () => {
    const password = "neon-password-Zq8xV2";
    registerHostedSecrets({ DATABASE_URL: `postgres://app:${password}@pooler.db.example.test/islet`, DATABASE_URL_UNPOOLED: "postgres://app:direct%2Fpassword-9@direct.db.example.test/islet", AWS_SESSION_TOKEN: "aws-session-token-0123456789", VERCEL_OIDC_TOKEN: "build-oidc-token-0123456789" });
    const lines: string[] = [];
    const logger = createLogger({ service: "test", write: (line) => lines.push(line) });
    logger.error("could not connect", { error: new Error(`password authentication failed: ${password}`) });
    logger.error("could not connect", { error: new Error("direct/password-9 direct%2Fpassword-9 aws-session-token-0123456789 build-oidc-token-0123456789") });
    expect(lines).toHaveLength(2);
    const out = lines.join("\n");
    for (const secret of [password, "direct/password-9", "direct%2Fpassword-9", "aws-session-token-0123456789", "build-oidc-token-0123456789"]) expect(out).not.toContain(secret);
  });
});

describe("migrations on the unpooled URL", () => {
  it("needs DATABASE_URL_UNPOOLED and never falls back to the pooled URL", async () => {
    await expect(migrateDeploy({ DATABASE_URL: "postgres://app:pw@pooler.db.example.test/islet" }, () => undefined)).rejects.toThrow("DATABASE_URL_UNPOOLED");
  });

  it("a function refuses a schema the migrations have not brought up to date, instead of migrating it", async () => {
    const empty = new PGlite();
    try {
      await expect(requireSchema(adaptPglite(empty))).rejects.toThrow("run the migrations first (bun run db:migrate:deploy");
    } finally {
      await empty.close();
    }
    await requireSchema(testDb());
  });
});

/** A broker from the hosted profile, on PGlite instead of Neon: what one function instance runs. */
const hostedBroker = (env: Env) => {
  const { config } = hostedProfile(env);
  return createBroker({ config: { ...config, dataDir: mkdtempSync(join(tmpdir(), "islet-hosted-")) }, db: testDb(), policy: testPolicy(), templates: testTemplates(), env: env as NodeJS.ProcessEnv, logger: silentLogger, failureFloorMs: 0 });
};

const handlers: HostedHandler[] = [];
afterEach(async () => {
  await Promise.all(handlers.splice(0).map((h) => h.close()));
});

describe("the function's loopback bridge", () => {
  const LOCAL: Env = { ...PRODUCTION, APP_URL: "http://localhost:3000", AUTH_URL: undefined, VERCEL_URL: undefined, VERCEL_BRANCH_URL: undefined };

  it("serves the broker's own handler on 127.0.0.1, on a port the system picks, once per instance", async () => {
    let built = 0;
    const handler = createHostedHandler(LOCAL, { logger: silentLogger, broker: (env) => (built++, hostedBroker(env)) });
    handlers.push(handler);
    const [a, b] = await Promise.all([handler.fetch(new Request("http://localhost:3000/healthz")), handler.fetch(new Request("http://localhost:3000/healthz"))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(built).toBe(1);
    expect(handler.bridgeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(handler.bridgeUrl).not.toBe("http://127.0.0.1:0");
    const ready = (await (await handler.fetch(new Request("http://localhost:3000/readyz"))).json()) as { ready: boolean; ticks?: { state: string } };
    expect(ready.ready).toBe(true);
    // A cold instance's first request is readiness: it runs no query of its own beside it.
    const cold = createHostedHandler(LOCAL, { logger: silentLogger, broker: hostedBroker });
    handlers.push(cold);
    expect(((await (await cold.fetch(new Request("http://localhost:3000/readyz"))).json()) as { ready: boolean }).ready).toBe(true);
    // No CRON_SECRET in a local run: the ticks are off, and readiness says so.
    expect(ready.ticks?.state).toBe(LOCAL.CRON_SECRET ? "stale" : "off");
  });

  it("starts in dev and previews without CRON_SECRET, with ticks off; production refuses to start without it", async () => {
    const preview = createHostedHandler({ ...LOCAL, APP_ENV: "preview", CRON_SECRET: undefined }, { logger: silentLogger, broker: hostedBroker });
    handlers.push(preview);
    const ready = (await (await preview.fetch(new Request("http://localhost:3000/readyz"))).json()) as { ticks?: { state: string } };
    expect(ready.ticks).toEqual({ state: "off" });
    const lines: string[] = [];
    const production = createHostedHandler({ ...LOCAL, CRON_SECRET: undefined }, { logger: createLogger({ service: "test", write: (line) => lines.push(line) }), broker: hostedBroker });
    handlers.push(production);
    const refused = await production.fetch(new Request("http://localhost:3000/readyz"));
    expect(refused.status).toBe(503);
    expect(lines.join("\n")).toContain("CRON_SECRET is not set");
  });

  it("answers 503 at once when the bridge breaks, closes the broken broker, and starts it again on the next request", async () => {
    let built = 0;
    const closed: boolean[] = [];
    const handler = createHostedHandler(LOCAL, {
      logger: silentLogger,
      broker: async (env) => {
        const at = built++;
        closed[at] = false;
        const broker = await hostedBroker(env);
        const close = broker.close.bind(broker);
        broker.close = async () => ((closed[at] = true), close());
        return broker;
      },
    });
    handlers.push(handler);
    expect((await handler.fetch(new Request("http://localhost:3000/healthz"))).status).toBe(200);
    const server = handler.bridgeServer!;
    server.removeAllListeners("request");
    server.on("request", (req) => req.socket.destroy());
    const started = Date.now();
    const broken = await handler.fetch(new Request("http://localhost:3000/healthz"));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(broken.status).toBe(503);
    expect(broken.headers.get("retry-after")).toBe("1");
    expect(await broken.json()).toMatchObject({ error: { code: "backend_unavailable", retryable: true } });
    server.close();
    expect((await handler.fetch(new Request("http://localhost:3000/healthz"))).status).toBe(200);
    expect(built).toBe(2);
    // The broken instance's broker, and its Postgres pools, are closed; the one serving now is not.
    for (let i = 0; i < 50 && !closed[0]; i++) await Bun.sleep(20);
    expect(closed).toEqual([true, false]);
  });

  it("closes a broker whose bridge stopped listening before it builds the next", async () => {
    const closed: boolean[] = [];
    const handler = createHostedHandler(LOCAL, {
      logger: silentLogger,
      broker: async (env) => {
        const at = closed.push(false) - 1;
        const broker = await hostedBroker(env);
        const close = broker.close.bind(broker);
        broker.close = async () => ((closed[at] = true), close());
        return broker;
      },
    });
    handlers.push(handler);
    expect((await handler.fetch(new Request("http://localhost:3000/healthz"))).status).toBe(200);
    handler.bridgeServer!.closeAllConnections();
    await new Promise<void>((done) => handler.bridgeServer!.close(() => done()));
    expect((await handler.fetch(new Request("http://localhost:3000/healthz"))).status).toBe(200);
    for (let i = 0; i < 50 && !closed[0]; i++) await Bun.sleep(20);
    expect(closed).toEqual([true, false]);
  });

  it("answers 503, not a hang, when the bridge does not answer within the request's bound", async () => {
    const handler = createHostedHandler(LOCAL, { logger: silentLogger, requestTimeoutMs: 500, broker: hostedBroker });
    handlers.push(handler);
    expect((await handler.fetch(new Request("http://localhost:3000/healthz"))).status).toBe(200);
    handler.bridgeServer!.removeAllListeners("request");
    handler.bridgeServer!.on("request", () => undefined);
    const started = Date.now();
    const hung = await handler.fetch(new Request("http://localhost:3000/healthz"));
    expect(hung.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(((await hung.json()) as { error: { message: string } }).error.message).toContain("did not answer in time");
  });

  it("answers 503 without the cause when the control plane cannot start, logs the cause, and tries again next time", async () => {
    let calls = 0;
    const lines: string[] = [];
    const cause = "connect ECONNREFUSED pooler.db.example.test:5432 for postgres://app:start-password-77@pooler.db.example.test/islet";
    const handler = createHostedHandler({ DATABASE_URL: "postgres://app:start-password-77@pooler.db.example.test/islet" }, { logger: createLogger({ service: "test", write: (line) => lines.push(line) }), broker: async () => (calls++, Promise.reject(new Error(cause))) });
    handlers.push(handler);
    const first = await handler.fetch(new Request("http://localhost:3000/healthz"));
    expect(first.status).toBe(503);
    expect(first.headers.get("retry-after")).toBe("30");
    const text = await first.text();
    expect(JSON.parse(text)).toEqual({ error: { code: "backend_unavailable", message: "the control plane could not start; try again later", retryable: true } });
    expect(text).not.toMatch(/pooler|ECONNREFUSED|start-password/);
    // The log has the cause, with the connection string's password redacted.
    expect(lines.join("\n")).toContain("ECONNREFUSED pooler.db.example.test");
    expect(lines.join("\n")).not.toContain("start-password-77");
    await handler.fetch(new Request("http://localhost:3000/healthz"));
    expect(calls).toBe(2);
  });

  it("builds from the environment alone, naming what is missing in the log", async () => {
    const lines: string[] = [];
    const handler = createHostedHandler({ VERCEL: "1" }, { logger: createLogger({ service: "test", write: (line) => lines.push(line) }) });
    handlers.push(handler);
    const response = await handler.fetch(new Request("https://islet.example.test/healthz"));
    expect(response.status).toBe(503);
    expect(lines.join("\n")).toContain("APP_URL");
  });
});

describe("the function entry and the deploy scripts", () => {
  it("restores the path a rewrite named in _islet_path, and leaves other requests alone", () => {
    const rewritten = originalRequest(new Request("https://islet.example.test/api/islet?_islet_path=%2Fv1%2Fenvironments&islet_rest=environments&limit=5", { method: "POST", body: "{}" }));
    expect(new URL(rewritten.url).pathname).toBe("/v1/environments");
    expect(new URL(rewritten.url).search).toBe("?limit=5");
    expect(rewritten.method).toBe("POST");
    const original = originalRequest(new Request("https://islet.example.test/v1/environments?_islet_path=%2Fv1%2Fenvironments"));
    expect(new URL(original.url).pathname).toBe("/v1/environments");
    expect(new URL(original.url).search).toBe("");
    const plain = new Request("https://islet.example.test/healthz");
    expect(originalRequest(plain)).toBe(plain);
  });

  it("vercel.json sends every API path to the function and the rest to static output, crons production-only", () => {
    const vercel = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8")) as { git: { deploymentEnabled: boolean }; functions: Record<string, { maxDuration: number }>; rewrites: { source: string; destination: string }[]; crons: { path: string; schedule: string }[]; bunVersion: string };
    expect(vercel.git.deploymentEnabled).toBe(false);
    expect(vercel.bunVersion).toBe("1.x");
    expect(vercel.functions["api/islet.js"]?.maxDuration).toBe(60);
    for (const prefix of ["/v1/", "/internal/", "/.well-known/", "/api/auth/"]) expect(vercel.rewrites.some((r) => r.source.startsWith(prefix) && r.destination.startsWith("/api/islet"))).toBe(true);
    const jobs = vercel.crons.map((c) => c.path.replace("/internal/tick/", "")).sort();
    expect(jobs).toEqual(["agent-calls", "budgets", "cost-refresh", "forge-refresh", "offboarding", "reap", "recover", "retention", "webhooks"]);
  });

  it("bundles the function into one file that runs with nothing beside it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "islet-function-"));
    const bundle = bundleFunction(join(dir, "_islet"));
    writeFileSync(join(dir, "run.js"), `import handler from "./_islet/function.js";\nconst r = await handler.fetch(new Request("https://islet.example.test/api/islet?_islet_path=/healthz"));\nconsole.log(JSON.stringify({ status: r.status, body: await r.json() }));\nprocess.exit(0);\n`);
    expect(readFileSync(bundle, "utf8")).not.toContain('from "@islet/');
    const ran = Bun.spawnSync([process.execPath, join(dir, "run.js")], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, VERCEL: "1" } });
    const out = JSON.parse(ran.stdout.toString().trim().split("\n").at(-1)!) as { status: number; body: { error: { message: string } } };
    expect(out.status).toBe(503);
    expect(out.body.error.message).toBe("the control plane could not start; try again later");
    // The cause is in the function's log, where Vercel keeps it.
    expect(ran.stdout.toString() + ran.stderr.toString()).toContain("APP_URL");
  }, 60_000);

  it("lays out the static output: console.html for the console, the docs' 404 at the root", () => {
    const dir = mkdtempSync(join(tmpdir(), "islet-static-"));
    const dist = join(dir, "dist");
    mkdirSync(join(dist, "docs"), { recursive: true });
    mkdirSync(join(dist, "site"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "console");
    writeFileSync(join(dist, "docs", "404.html"), "missing");
    writeFileSync(join(dist, "site", "index.html"), "landing");
    layOut(dist, join(dir, "out"));
    expect(readFileSync(join(dir, "out", "console.html"), "utf8")).toBe("console");
    expect(readFileSync(join(dir, "out", "404.html"), "utf8")).toBe("missing");
    expect(readFileSync(join(dir, "out", "site", "index.html"), "utf8")).toBe("landing");
    expect(() => layOut(join(dir, "nothing"), join(dir, "out"))).toThrow("no index.html");
  });

  it("post-deploy: passes a ready deployment, fails one that is not, and skips a protected preview", async () => {
    let mode: "ready" | "unready" | "protected" | "refused" | "plain401" = "ready";
    const sent: (string | null)[] = [];
    const hosts: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        sent.push(request.headers.get("x-vercel-protection-bypass"));
        hosts.push(new URL(request.url).host);
        if (mode === "plain401") return new Response("Authentication Required", { status: 401 });
        // Vercel's Deployment Protection: its own 401, an HTML page, served by Vercel.
        if (mode === "protected") return new Response("<!doctype html><title>Authentication Required</title>", { status: 401, headers: { server: "Vercel", "x-vercel-id": "fra1::abcd", "content-type": "text/html; charset=utf-8" } });
        // The control plane's own 401 (a JSON error), also from behind Vercel.
        if (mode === "refused") return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401, headers: { server: "Vercel", "x-vercel-id": "fra1::abcd" } });
        const path = new URL(request.url).pathname;
        if (path === "/healthz") return Response.json({ ok: true });
        return Response.json({ ready: mode === "ready", checks: { postgres: mode === "ready" ? "ok" : "failed" }, ticks: { state: "ok" } }, { status: mode === "ready" ? 200 : 503 });
      },
    });
    try {
      const lines: string[] = [];
      const base = { DEPLOY_URL: `http://127.0.0.1:${server.port}/`, APP_ENV: "preview" };
      expect(await smoke(base, (l) => lines.push(l), { attempts: 1, waitMs: 0 })).toBe(true);
      expect(lines.at(-1)).toContain('"ticks":{"state":"ok"}');
      mode = "unready";
      await expect(smoke(base, () => undefined, { attempts: 1, waitMs: 0 })).rejects.toThrow("not ready");
      mode = "protected";
      expect(await smoke(base, (l) => lines.push(l), { attempts: 1, waitMs: 0 })).toBe(true);
      expect(lines.at(-1)).toContain("Deployment Protection");
      // Production's generated URL under Standard Protection: skipped with a notice, not a failed deploy.
      expect(await smoke({ ...base, APP_ENV: "production" }, (l) => lines.push(l), { attempts: 1, waitMs: 0 })).toBe(true);
      expect(lines.at(-1)).toContain("set APP_URL to the production domain");
      // A 401 that is not Vercel's (the control plane's own, or an unknown server's) fails.
      mode = "refused";
      await expect(smoke({ ...base, APP_ENV: "production" }, () => undefined, { attempts: 1, waitMs: 0 })).rejects.toThrow("did not answer /healthz");
      mode = "plain401";
      await expect(smoke(base, () => undefined, { attempts: 1, waitMs: 0 })).rejects.toThrow("healthz answered 401");
      // Production with APP_URL known is checked at its domain, not the generated URL.
      mode = "ready";
      hosts.length = 0;
      expect(await smoke({ DEPLOY_URL: "http://192.0.2.1:9", APP_ENV: "production", APP_URL: `http://localhost:${server.port}` }, () => undefined, { attempts: 1, waitMs: 0 })).toBe(true);
      expect(hosts).toEqual([`localhost:${server.port}`, `localhost:${server.port}`]);
      mode = "ready";
      await smoke({ ...base, ISLET_CONTROL_PLANE_HEADERS: JSON.stringify({ "x-vercel-protection-bypass": "bypass-value" }) }, () => undefined, { attempts: 1, waitMs: 0 });
      expect(sent.at(-1)).toBe("bypass-value");
      await expect(smoke({}, () => undefined)).rejects.toThrow("DEPLOY_URL");
    } finally {
      await server.stop(true);
    }
  });
});
