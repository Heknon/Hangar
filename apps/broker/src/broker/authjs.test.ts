import { afterEach, describe, expect, it } from "bun:test";
import { startFakeIdp, type FakeIdpPerson } from "../fake-idp.ts";
import { testBroker, TOKENS } from "../testkit.ts";
import { originAllowed, readState, signState, stateKey, vercelPreviewPattern } from "./authjs.ts";

const SECRET = "auth-secret-for-tests-0123456789abcdef";
const OTHER = "another-secret-for-tests-0123456789abc";
const NOW = Date.parse("2026-12-01T10:00:00Z");

describe("signed sign-in state", () => {
  const key = stateKey(SECRET);

  it("reads back what it signed", () => {
    const value = signState(key, { origin: "https://pr-7.example.test", inner: "abc" }, NOW);
    expect(readState(key, value, NOW + 1000)).toEqual({ origin: "https://pr-7.example.test", inner: "abc" });
  });

  it("refuses a state that was altered, signed with another secret, expired or not ours", () => {
    const value = signState(key, { origin: "https://pr-7.example.test", inner: "abc" }, NOW);
    const [payload, mac] = value.split(".");
    const forged = Buffer.from(JSON.stringify({ o: "https://evil.example", s: "abc", e: NOW + 60_000 })).toString("base64url");
    expect(() => readState(key, `${forged}.${mac}`, NOW)).toThrow("altered or signed with another secret");
    expect(() => readState(stateKey(OTHER), value, NOW)).toThrow("altered or signed with another secret");
    expect(() => readState(key, value, NOW + 11 * 60_000)).toThrow("took too long");
    expect(() => readState(key, `${payload}`, NOW)).toThrow("not one this Islet issued");
    expect(() => readState(key, `${value}.x`, NOW)).toThrow("not one this Islet issued");
    expect(() => readState(key, null, NOW)).toThrow("not one this Islet issued");
  });
});

describe("return origins", () => {
  const patterns = ["https://dev.example.test", "https://islet-*-example-team.vercel.app", "http://localhost:*", "http://127.0.0.1:*"];

  it("accepts the dev origin, the team's previews and localhost on any port", () => {
    for (const origin of ["https://dev.example.test", "https://islet-git-feature-example-team.vercel.app", "https://islet-a1b2c3d4e-example-team.vercel.app", "http://localhost:3000", "http://127.0.0.1:5173"]) {
      expect(originAllowed(origin, patterns)).toBe(true);
    }
  });

  it("refuses another team, another project, a dot in the wildcard, another scheme, a path and a non-origin", () => {
    for (const origin of [
      "https://islet-git-x-other-team.vercel.app",
      // Another account's hosts that end in the team's slug (review R1): a production domain, another team's
      // preview, another team's branch URL. Only Vercel's own shapes stand between project and team.
      "https://islet-evil-example-team.vercel.app",
      "https://islet-k3j2h1g0f-evil-example-team.vercel.app",
      "https://islet-git-main-x-example-team.vercel.app",
      "https://islet-a1b2c3d4-example-team.vercel.app",
      "https://islet-git--example-team.vercel.app",
      "https://other-git-x-example-team.vercel.app",
      "https://islet-a.evil.example-team.vercel.app",
      "https://islet--example-team.vercel.app.evil.example",
      "http://islet-git-x-example-team.vercel.app",
      "https://localhost:3000",
      "https://dev.example.test/path",
      "https://dev.example.test.",
      "not a url",
    ]) {
      expect(originAllowed(origin, patterns)).toBe(false);
    }
  });

  it("derives the team's preview pattern from a deployment's own URLs, naming no team in code", () => {
    expect(vercelPreviewPattern("islet-a1b2c3d4e-example-team.vercel.app", "islet-git-dev-example-team.vercel.app")).toBe("https://islet-*-example-team.vercel.app");
    expect(vercelPreviewPattern(undefined, "islet-git-dev-example-team.vercel.app")).toBeUndefined();
    expect(vercelPreviewPattern("dev.example.test", "islet-git-dev-example-team.vercel.app")).toBeUndefined();
    expect(vercelPreviewPattern("islet-git-dev-example-team.vercel.app", "islet-git-dev-example-team.vercel.app")).toBeUndefined();
    // Without a branch URL (review R6) the deployment URL alone names project and team, when it can.
    expect(vercelPreviewPattern("islet-a1b2c3d4e-example-team.vercel.app")).toBe("https://islet-*-example-team.vercel.app");
    expect(vercelPreviewPattern("my-islet-a1b2c3d4e-example-team.vercel.app")).toBe("https://my-islet-*-example-team.vercel.app");
    // Two 9-character labels: where the project ends cannot be told without the branch URL.
    expect(vercelPreviewPattern("my-control01-a1b2c3d4e-example-team.vercel.app")).toBeUndefined();
    expect(vercelPreviewPattern("my-control01-a1b2c3d4e-example-team.vercel.app", "my-control01-git-dev-example-team.vercel.app")).toBe("https://my-control01-*-example-team.vercel.app");
  });

  it("R1: the project's own previews pass and the review's hosts do not", () => {
    const pattern = vercelPreviewPattern("islet-a1b2c3d4e-example-team.vercel.app", "islet-git-dev-example-team.vercel.app")!;
    expect(pattern).toBe("https://islet-*-example-team.vercel.app");
    for (const ok of ["https://islet-k3j2h1g0f-example-team.vercel.app", "https://islet-git-main-example-team.vercel.app"]) expect(originAllowed(ok, [pattern])).toBe(true);
    for (const bad of ["https://islet-evil-example-team.vercel.app", "https://islet-k3j2h1g0f-evil-example-team.vercel.app", "https://islet-git-main-x-example-team.vercel.app"]) expect(originAllowed(bad, [pattern])).toBe(false);
  });
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const CLIENT = { id: "islet-console", secret: "console-secret-0123456789" };
const DEV = "https://dev.example.test";
const PREVIEW = "https://islet-git-feature-example-team.vercel.app";
const FLOW = "__Host-islet_oidc";
const SESSION = "__Host-islet_session";

const cookieOf = (response: Response, name: string) => {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const [key, ...value] = pair!.split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
};

/** The dev deployment (the redirect proxy) and a preview, both Auth.js-style, with one IdP that knows only dev's callback. */
async function deployments(options: { person?: FakeIdpPerson; previewSecret?: string; devOrigins?: string[] } = {}) {
  const idp = await startFakeIdp({ clientId: CLIENT.id, clientSecret: CLIENT.secret, person: options.person ?? { sub: "g-1", email: "ada@example.test", email_verified: true, name: "Ada" } });
  closers.push(idp.close);
  const provider = { kind: "oidc", id: "google", label: "Google", issuer: idp.issuer, clientId: CLIENT.id, clientSecretEnv: "TEST_GOOGLE_SECRET", requireVerifiedEmail: true };
  const proxy = `${DEV}/api/auth`;
  const start = (publicUrl: string, secret: string, returnOrigins: string[]) =>
    testBroker({
      config: { publicUrl, auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [provider], authjs: { secretEnv: "TEST_AUTH_SECRET", redirectProxyUrl: proxy, returnOrigins } } },
      env: { ...process.env, TEST_AUTH_SECRET: secret, TEST_GOOGLE_SECRET: CLIENT.secret },
    });
  const dev = await start(DEV, SECRET, options.devOrigins ?? [DEV, "https://islet-*-example-team.vercel.app", "http://localhost:*"]);
  closers.push(dev.close);
  const preview = await start(PREVIEW, options.previewSecret ?? SECRET, []);
  closers.push(preview.close);
  return { idp, dev, preview };
}

/** A browser signing in on the preview: start there, through the IdP, through dev's proxy, back to the preview. */
async function signInOnPreview(d: Awaited<ReturnType<typeof deployments>>, tamper?: (query: URLSearchParams) => void) {
  const start = await fetch(`${d.preview.url}/v1/auth/oidc/google/start?return=/environments`, { redirect: "manual" });
  expect(start.status).toBe(302);
  const flow = cookieOf(start, FLOW)!;
  const authorize = new URL(start.headers.get("location")!);
  // Google knows one redirect URI per deployment it serves: the dev deployment's, never a preview's.
  expect(authorize.searchParams.get("redirect_uri")).toBe(`${DEV}/api/auth/callback/google`);
  const atIdp = await fetch(authorize, { redirect: "manual" });
  const back = new URL(atIdp.headers.get("location")!);
  expect(back.origin).toBe(DEV);
  tamper?.(back.searchParams);
  const atDev = await fetch(`${d.dev.url}${back.pathname}${back.search}`, { redirect: "manual" });
  expect(atDev.status).toBe(302);
  const next = new URL(atDev.headers.get("location")!, DEV);
  if (next.origin !== PREVIEW) return { refusedAtDev: next, flow };
  // The query goes on unchanged; the preview exchanges the code with dev's redirect URI, as Google expects.
  expect(next.pathname).toBe("/api/auth/callback/google");
  expect(next.search).toBe(back.search);
  const done = await fetch(`${d.preview.url}${next.pathname}${next.search}`, { redirect: "manual", headers: { cookie: `${FLOW}=${flow}` } });
  return { done, flow };
}

describe("the redirect proxy (preview → dev → preview)", () => {
  it("signs in on a preview through the dev deployment's callback", async () => {
    const d = await deployments();
    const { done } = await signInOnPreview(d);
    expect(done!.status).toBe(302);
    expect(done!.headers.get("location")).toBe("/environments");
    expect(cookieOf(done!, SESSION)).toBeTruthy();
    expect(d.idp.tokenRequests.at(-1)?.get("redirect_uri")).toBe(`${DEV}/api/auth/callback/google`);
  });

  it("refuses at dev a state that was tampered with", async () => {
    const d = await deployments();
    const { refusedAtDev } = await signInOnPreview(d, (query) => {
      const [payload, mac] = query.get("state")!.split(".");
      const body = JSON.parse(Buffer.from(payload!, "base64url").toString()) as { o: string };
      body.o = "https://islet-git-evil-example-team.vercel.app";
      query.set("state", `${Buffer.from(JSON.stringify(body)).toString("base64url")}.${mac}`);
    });
    expect(refusedAtDev!.pathname).toBe("/");
    expect(refusedAtDev!.searchParams.get("signin_error")).toContain("altered or signed with another secret");
  });

  it("refuses at dev an origin it does not return sign-ins to", async () => {
    const d = await deployments({ devOrigins: [DEV, "http://localhost:*"] });
    const { refusedAtDev } = await signInOnPreview(d);
    expect(refusedAtDev!.searchParams.get("signin_error")).toContain("does not return sign-ins to");
  });

  it("refuses at dev a state signed with another secret (a preview with the wrong AUTH_SECRET)", async () => {
    const d = await deployments({ previewSecret: OTHER });
    const { refusedAtDev } = await signInOnPreview(d);
    expect(refusedAtDev!.searchParams.get("signin_error")).toContain("altered or signed with another secret");
  });

  it("refuses an account whose email the provider has not verified", async () => {
    const d = await deployments({ person: { sub: "g-2", email: "eve@example.test", email_verified: false } });
    const { done } = await signInOnPreview(d);
    expect(done!.status).toBe(302);
    expect(cookieOf(done!, SESSION)).toBeFalsy();
    expect(new URL(done!.headers.get("location")!, PREVIEW).searchParams.get("signin_error")).toContain("has not verified this account's email address");
  });

  it("answers the old callback path with not found once Auth.js-style sign-in is on", async () => {
    const d = await deployments();
    expect((await fetch(`${d.dev.url}/v1/auth/oidc/callback?state=x&code=y`, { redirect: "manual" })).status).toBe(404);
  });
});

describe("a preview signs in on the host the browser is on (review B2)", () => {
  const BRANCH = "https://islet-git-feature-example-team.vercel.app";
  const DEPLOYMENT = "https://islet-a1b2c3d4e-example-team.vercel.app";
  const DASHED = "https://islet-git-feature-x-example-team.vercel.app";
  const PATTERN = "https://islet-*-example-team.vercel.app";

  /** Dev and a preview that answers on its branch and deployment URLs (behind a proxy that sets x-forwarded-host). */
  async function pair(previewUrls: { publicUrl: string; selfOrigins: string[] }) {
    const idp = await startFakeIdp({ clientId: CLIENT.id, clientSecret: CLIENT.secret, person: { sub: "g-1", email: "ada@example.test", email_verified: true, name: "Ada" } });
    closers.push(idp.close);
    const provider = { kind: "oidc", id: "google", label: "Google", issuer: idp.issuer, clientId: CLIENT.id, clientSecretEnv: "TEST_GOOGLE_SECRET", requireVerifiedEmail: true };
    const start = (publicUrl: string, selfOrigins: string[]) =>
      testBroker({
        config: { publicUrl, trustedProxyHops: 1, auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [provider], authjs: { secretEnv: "TEST_AUTH_SECRET", redirectProxyUrl: `${DEV}/api/auth`, returnOrigins: [DEV, PATTERN], selfOrigins } } },
        env: { ...process.env, TEST_AUTH_SECRET: SECRET, TEST_GOOGLE_SECRET: CLIENT.secret },
      });
    const dev = await start(DEV, []);
    closers.push(dev.close);
    const preview = await start(previewUrls.publicUrl, previewUrls.selfOrigins);
    closers.push(preview.close);
    return { dev, preview };
  }

  /** The whole flow from `host`: every request names the host the browser is on, as Vercel's edge does. */
  async function signInFrom(p: Awaited<ReturnType<typeof pair>>, host: string) {
    const as = (origin: string) => ({ "x-forwarded-host": new URL(origin).host });
    let start = await fetch(`${p.preview.url}/v1/auth/oidc/google/start?return=/environments`, { redirect: "manual", headers: as(host) });
    let at = host;
    if (!cookieOf(start, FLOW)) {
      // Sent on to the host the sign-in can finish on.
      const moved = new URL(start.headers.get("location")!);
      at = moved.origin;
      start = await fetch(`${p.preview.url}${moved.pathname}${moved.search}`, { redirect: "manual", headers: as(at) });
    }
    const flow = cookieOf(start, FLOW)!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const named = (JSON.parse(Buffer.from(state.split(".")[0]!, "base64url").toString()) as { o: string }).o;
    const back = new URL((await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!);
    const atDev = await fetch(`${p.dev.url}${back.pathname}${back.search}`, { redirect: "manual", headers: as(DEV) });
    const next = new URL(atDev.headers.get("location")!, DEV);
    const done = await fetch(`${p.preview.url}${next.pathname}${next.search}`, { redirect: "manual", headers: { ...as(next.origin), cookie: `${FLOW}=${flow}` } });
    return { cookieHost: at, stateOrigin: named, callbackOrigin: next.origin, done };
  }

  it("signs in on the branch URL and on the deployment URL, the state, cookie and callback naming one host", async () => {
    const p = await pair({ publicUrl: BRANCH, selfOrigins: [DEPLOYMENT] });
    for (const host of [BRANCH, DEPLOYMENT]) {
      const r = await signInFrom(p, host);
      expect({ cookie: r.cookieHost, state: r.stateOrigin, callback: r.callbackOrigin }).toEqual({ cookie: host, state: host, callback: host });
      expect(r.done.status).toBe(302);
      expect(r.done.headers.get("location")).toBe("/environments");
      expect(cookieOf(r.done, SESSION)).toBeTruthy();
    }
  });

  it("sends a sign-in started on a branch URL dev will not return to (a dashed branch) to the deployment URL", async () => {
    const p = await pair({ publicUrl: DEPLOYMENT, selfOrigins: [DASHED] });
    const r = await signInFrom(p, DASHED);
    expect({ cookie: r.cookieHost, state: r.stateOrigin, callback: r.callbackOrigin }).toEqual({ cookie: DEPLOYMENT, state: DEPLOYMENT, callback: DEPLOYMENT });
    expect(cookieOf(r.done, SESSION)).toBeTruthy();
  });

  it("never signs a host that is not its own into the state, whatever x-forwarded-host says", async () => {
    const p = await pair({ publicUrl: BRANCH, selfOrigins: [DEPLOYMENT] });
    const start = await fetch(`${p.preview.url}/v1/auth/oidc/google/start`, { redirect: "manual", headers: { "x-forwarded-host": "islet-k3j2h1g0f-example-team.vercel.app" } });
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get("location")!).origin).toBe(BRANCH);
    expect(cookieOf(start, FLOW)).toBeFalsy();
  });
});
