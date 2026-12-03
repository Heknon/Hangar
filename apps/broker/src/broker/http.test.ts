import { describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { memoryTracing } from "@hangar/telemetry/testing";
import { rawRequest, testBroker, TOKENS } from "../testkit.ts";
import { pathNames } from "./http.ts";

describe("broker HTTP robustness", () => {
  it("answers a request line that is not a path instead of crashing", async () => {
    const t = await testBroker();
    try {
      // No route there: not found, before (and whether or not) the caller is signed in.
      for (const path of ["//", "//x", "/v1//environments"]) expect((await rawRequest(`${t.url}${path}`)).status, path).toBe(404);
      expect((await rawRequest(`${t.url}//`, { headers: { authorization: `Bearer ${TOKENS.alice}` } })).status).toBe(404);
      expect((await fetch(`${t.url}/healthz`)).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it("refuses a malformed percent-escape in the path with 400, not 500", async () => {
    const t = await testBroker();
    try {
      const response = await rawRequest(`${t.url}/v1/templates/%E0%A4%A`, { headers: { authorization: `Bearer ${TOKENS.alice}` } });
      expect(response.status).toBe(400);
      expect(response.body).toContain("malformed percent-escape");
    } finally {
      await t.close();
    }
  });

  it("refuses a malformed escape in the OAuth cookie with 400, before sign-in", async () => {
    const t = await testBroker();
    try {
      const response = await rawRequest(`${t.url}/v1/oauth/callback?code=x&state=y`, { headers: { cookie: "__Host-hangar_oauth=%E0" } });
      expect(response.status).toBe(400);
      expect(response.body).toContain("malformed percent-escape");
    } finally {
      await t.close();
    }
  });

  it("caps a JSON body, and a sign-in's password, before anything holds them (round 3, D1)", async () => {
    const t = await testBroker({ config: { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [{ kind: "password", label: "Hangar account" }] } } });
    try {
      const post = (path: string, password: string) =>
        fetch(`${t.url}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://hangar.test" }, body: JSON.stringify({ provider: "password", username: "ada", password }) });
      for (const path of ["/v1/auth/login", "/v1/auth/session", "/v1/auth/invites:accept"]) {
        // Past a mebibyte: 413, unread.
        const huge = await post(path, "x".repeat(2 * 1024 * 1024));
        expect([path, huge.status, ((await huge.json()) as { error: { code: string } }).error.code]).toEqual([path, 413, "quota_exceeded"]);
      }
      for (const path of ["/v1/auth/login", "/v1/auth/session"]) {
        // Under it, a password longer than any accepted one is refused as such.
        const long = await post(path, "x".repeat(64 * 1024));
        expect([path, long.status, ((await long.json()) as { error: { code: string } }).error.code]).toEqual([path, 400, "invalid_spec"]);
      }
      expect((await fetch(`${t.url}/healthz`)).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it("names a method the API does not use OTHER in its span", async () => {
    const tracing = memoryTracing("hangar-broker");
    const t = await testBroker();
    try {
      // Node parses any registered method (PROPFIND, MKCOL, …): those are not the API's, so spans say OTHER.
      await rawRequest(`${t.url}/v1/me`, { method: "PROPFIND" });
      const names = (await tracing.spans()).map((span) => span.name);
      expect(names.some((name) => name.startsWith("OTHER "))).toBe(true);
      expect(names.join(" ")).not.toContain("PROPFIND");
    } finally {
      await t.close();
      await tracing.shutdown();
    }
  });

  it("ends an event stream that fails after its headers went, and keeps serving", async () => {
    const t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
    try {
      const alice = t.as(TOKENS.alice);
      const { envId } = (await alice<{ envId: string }>("POST", "/v1/environments", { template: "default" })).body;
      t.broker.watch = async () => {
        throw new Error("the stream broke");
      };
      const response = await fetch(`${t.url}/v1/environments/${envId}/events`, { headers: { authorization: `Bearer ${TOKENS.alice}` } });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
      expect((await alice("GET", `/v1/environments/${envId}`)).status).toBe(200);
    } finally {
      await t.close();
    }
  });
});

describe("names in request paths", () => {
  it("are what a user chose, never Hangar's own ids or route words, and both parts of an encoded owner/name", () => {
    expect(pathNames("/v1/environments/env-abc123:pause")).toEqual([]);
    expect(pathNames("/v1/environments/env-abc123/snapshots/snap-9f2")).toEqual([]);
    expect(pathNames("/v1/environments/env-abc123/zones/z-1a2b/apps")).toEqual([]);
    expect(pathNames("/v1/environments:resumable")).toEqual([]);
    expect(pathNames("/v1/environments/my-app:resume")).toEqual(["my-app", "my-app"]);
    expect(pathNames("/v1/environments/alice%2Fml")).toEqual(["alice%2Fml", "alice/ml", "alice", "ml"]);
    // Only where the route puts an id: a provider or template named like one before that was refused is a name.
    expect(pathNames("/v1/providers/env-legacy:test")).toEqual(["env-legacy", "env-legacy"]);
    expect(pathNames("/v1/templates/z-old")).toEqual(["z-old", "z-old"]);
  });
});
