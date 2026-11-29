import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "bun:test";
import { rawRequest, tempDir, testBroker } from "../testkit.ts";
import { CONSOLE_CSP } from "./static.ts";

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
