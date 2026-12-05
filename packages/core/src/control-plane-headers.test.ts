import { afterEach, describe, expect, it } from "bun:test";
import { controlPlaneHeaders, installControlPlaneHeaders, withControlPlaneHeaders } from "./control-plane-headers.ts";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

describe("ISLET_CONTROL_PLANE_HEADERS", () => {
  it("reads a JSON object of header names to values, lower-cased", () => {
    expect(controlPlaneHeaders({})).toEqual({});
    expect(controlPlaneHeaders({ ISLET_CONTROL_PLANE_HEADERS: '{"X-Vercel-Protection-Bypass":"bypass-value"}' })).toEqual({ "x-vercel-protection-bypass": "bypass-value" });
  });

  it("refuses what is not usable, without repeating the value", () => {
    const read = (raw: string) => () => controlPlaneHeaders({ ISLET_CONTROL_PLANE_HEADERS: raw });
    expect(read("not json")).toThrow("is not JSON");
    expect(read('["a"]')).toThrow("JSON object");
    expect(read('{"bad name":"v"}')).toThrow("is not a header name");
    expect(read('{"Authorization":"Bearer x"}')).toThrow("set by Islet itself");
    expect(read('{"x-a":"one\\ntwo"}')).toThrow("on one line");
    expect(read('{"x-a":5}')).toThrow("must be a string");
    try {
      read('{"x-a":"secret-value\\n"}')();
    } catch (error) {
      expect(String(error)).not.toContain("secret-value");
    }
  });

  it("sends the headers to the control plane's origin and to nothing else", async () => {
    const seen: { url: string; bypass: string | null; auth: string | null }[] = [];
    const base = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input instanceof Request ? input.url : input), bypass: headers.get("x-vercel-protection-bypass"), auth: headers.get("authorization") });
      return new Response("ok");
    }) as typeof fetch;
    const wrapped = withControlPlaneHeaders("https://islet-dev.example.test/", { "x-vercel-protection-bypass": "bypass-value" }, base);
    await wrapped("https://islet-dev.example.test/v1/agents/poll", { headers: { authorization: "Bearer a" } });
    await wrapped(new URL("https://islet-dev.example.test/healthz"));
    await wrapped("https://bucket.s3.example.test/presigned");
    await wrapped("https://islet-dev.example.test.evil.example/x");
    expect(seen).toEqual([
      { url: "https://islet-dev.example.test/v1/agents/poll", bypass: "bypass-value", auth: "Bearer a" },
      { url: "https://islet-dev.example.test/healthz", bypass: "bypass-value", auth: null },
      { url: "https://bucket.s3.example.test/presigned", bypass: null, auth: null },
      { url: "https://islet-dev.example.test.evil.example/x", bypass: null, auth: null },
    ]);
  });

  it("installs itself as the process's fetch and registers the values to be redacted", () => {
    const redacted: string[] = [];
    expect(installControlPlaneHeaders("https://islet-dev.example.test", {}, (v) => redacted.push(v))).toBe(false);
    expect(globalThis.fetch).toBe(original);
    expect(installControlPlaneHeaders("https://islet-dev.example.test", { ISLET_CONTROL_PLANE_HEADERS: '{"x-vercel-protection-bypass":"bypass-value"}' }, (v) => redacted.push(v))).toBe(true);
    expect(globalThis.fetch).not.toBe(original);
    expect(redacted).toEqual(["bypass-value"]);
  });
});
