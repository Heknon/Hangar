import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rawRequest, tempDir, testBroker } from "../testkit.ts";
import { CONSOLE_CSP, staticHandler, type StaticHandler } from "./static.ts";

let t: Awaited<ReturnType<typeof testBroker>>;
const INDEX = "<!doctype html><title>Hangar</title>";

beforeAll(async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "assets/app-3f2a9c.js"), "console.log(1)");
  writeFileSync(join(dir, "favicon.svg"), "<svg/>");
  t = await testBroker({ config: { ui: { dir } } });
});
afterAll(() => t.close());

it("serves the console with SPA fallback, content types, caching and CSP", async () => {
  const root = await rawRequest(`${t.url}/`);
  expect([root.status, root.body, root.headers["content-type"], root.headers["cache-control"]]).toEqual([200, INDEX, "text/html; charset=utf-8", "no-cache"]);
  expect(root.headers["content-security-policy"]).toBe(CONSOLE_CSP);
  expect((await rawRequest(`${t.url}/environments/env-1?tab=logs`)).body).toBe(INDEX);

  const asset = await rawRequest(`${t.url}/assets/app-3f2a9c.js`);
  expect([asset.status, asset.headers["content-type"], asset.headers["cache-control"]]).toEqual([200, "text/javascript; charset=utf-8", "public, max-age=31536000, immutable"]);
  expect(asset.headers["content-security-policy"]).toBeUndefined();
  expect((await rawRequest(`${t.url}/favicon.svg`)).headers["content-type"]).toBe("image/svg+xml");
  expect((await rawRequest(`${t.url}/`, { method: "HEAD" })).body).toBe("");

  expect((await rawRequest(`${t.url}/assets/missing.js`)).status).toBe(404);
  expect((await rawRequest(`${t.url}/..%2f..%2f..%2fetc%2fpasswd`)).status).toBe(404);
  expect((await rawRequest(`${t.url}/%2e%2e/%2e%2e/etc/passwd`)).body).toBe(INDEX);
});

it("keeps API routes ahead of the console", async () => {
  const me = await rawRequest(`${t.url}/v1/me`);
  expect([me.status, me.headers["content-type"]]).toEqual([401, "application/json"]);
  expect((await rawRequest(`${t.url}/v1/nope`)).headers["content-type"]).toBe("application/json");
  expect(JSON.parse((await rawRequest(`${t.url}/.well-known/hangar`)).body)).toMatchObject({ name: "hangar" });
  expect((await rawRequest(`${t.url}/healthz`)).body).toBe('{"ok":true}');
});

describe("the docs and the public site beside the console", () => {
  let server: Server;
  let url: string;
  let cloud: Server;
  let cloudUrl: string;
  beforeAll(async () => {
    const dir = tempDir();
    for (const sub of ["docs/providers", "docs/api", "site", "_site"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "index.html"), INDEX);
    writeFileSync(join(dir, "docs/index.html"), "<title>docs home</title>");
    writeFileSync(join(dir, "docs/getting-started.html"), "<title>getting started</title>");
    writeFileSync(join(dir, "docs/providers/aws.html"), "<title>aws</title>");
    writeFileSync(join(dir, "docs/api/index.html"), "<title>api</title>");
    writeFileSync(join(dir, "docs/404.html"), "<title>no such page</title>");
    writeFileSync(join(dir, "site/index.html"), "<title>landing</title>");
    writeFileSync(join(dir, "_site/site.css"), "body{}");
    // Links: one to a file outside the root, one (a directory) leading out of it, one that stays inside.
    const outside = tempDir();
    writeFileSync(join(outside, "secret.txt"), "not served");
    writeFileSync(join(outside, "page.html"), "<title>outside</title>");
    symlinkSync(join(outside, "secret.txt"), join(dir, "secret.txt"));
    symlinkSync(outside, join(dir, "docs/elsewhere"));
    symlinkSync(join(dir, "docs/getting-started.html"), join(dir, "docs/start.html"));
    const listen = async (handler: StaticHandler) => {
      const s = createServer((req, res) => {
        if (!handler(req, res)) res.writeHead(404).end("api 404");
      });
      await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
      return [s, `http://127.0.0.1:${(s.address() as AddressInfo).port}`] as const;
    };
    [server, url] = await listen(staticHandler(dir));
    [cloud, cloudUrl] = await listen(staticHandler(dir, { landing: { sessionCookies: ["hangar_session", "__Host-hangar_session"] } }));
  });
  afterAll(() => {
    server.close();
    cloud.close();
  });

  it("serves docs pages by their extension-less URLs, and a 404 page under /docs", async () => {
    for (const [path, body] of [["/docs/", "docs home"], ["/docs", "docs home"], ["/docs/getting-started", "getting started"], ["/docs/providers/aws", "aws"], ["/docs/api/", "api"]] as const) {
      const res = await rawRequest(`${url}${path}`);
      expect([path, res.status, res.body]).toEqual([path, 200, `<title>${body}</title>`]);
      expect(res.headers["content-security-policy"]).toBe(CONSOLE_CSP);
    }
    const missing = await rawRequest(`${url}/docs/no-such-page`);
    expect([missing.status, missing.body]).toEqual([404, "<title>no such page</title>"]);
    // The 404 page itself, asked for by name, still says 404.
    for (const path of ["/docs/404", "/docs/404.html"]) expect([path, (await rawRequest(`${url}${path}`)).status]).toEqual([path, 404]);
    expect((await rawRequest(`${url}/_site/site.css`)).headers["content-type"]).toBe("text/css; charset=utf-8");
  });

  it("follows no link out of the root", async () => {
    expect((await rawRequest(`${url}/secret.txt`)).body).not.toContain("not served");
    const out = await rawRequest(`${url}/docs/elsewhere/page`);
    expect([out.status, out.body]).toEqual([404, "<title>no such page</title>"]);
    expect((await rawRequest(`${url}/docs/elsewhere/secret.txt`)).body).toBe("api 404");
    // A link that stays inside is served.
    expect((await rawRequest(`${url}/docs/start`)).body).toBe("<title>getting started</title>");
  });

  it("self-hosted: / is the console, and the landing page is not served at all", async () => {
    expect((await rawRequest(`${url}/`)).body).toBe(INDEX);
    expect((await rawRequest(`${url}/site/index.html`)).body).toBe("api 404");
    expect((await rawRequest(`${url}/site/`)).body).toBe("api 404");
  });

  it("cloud mode: / is the landing page until the browser has a session, then the console", async () => {
    const anonymous = await rawRequest(`${cloudUrl}/`);
    expect([anonymous.status, anonymous.body, anonymous.headers.vary]).toEqual([200, "<title>landing</title>", "Cookie"]);
    for (const cookie of ["hangar_session=abc", "theme=dark; __Host-hangar_session=abc"]) {
      const signedIn = await rawRequest(`${cloudUrl}/`, { headers: { cookie } });
      expect([signedIn.body, signedIn.headers.vary]).toEqual([INDEX, "Cookie"]);
    }
    expect((await rawRequest(`${cloudUrl}/`, { headers: { cookie: "not_hangar_session=1" } })).body).toBe("<title>landing</title>");
    expect((await rawRequest(`${cloudUrl}/environments`)).body).toBe(INDEX);
    expect((await rawRequest(`${cloudUrl}/site/index.html`)).body).toBe("api 404");
  });
});
