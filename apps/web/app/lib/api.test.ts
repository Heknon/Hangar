import { describe, expect, it, mock } from "bun:test";
import { ApiError, createClient, type Fetch } from "./api.ts";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("API client", () => {
  it("reads every page of GET /v1/storage (review 6a S5)", async () => {
    const asked: string[] = [];
    const item = (name: string) => ({ envId: `env-${name}`, name, owner: "alice", state: "running", snapshots: 1, bytes: 1, diskSnapshots: 0, stores: [] });
    const client = createClient({
      fetch: async (input) => {
        const url = new URL(String(input), "http://x");
        asked.push(url.search);
        const cursor = url.searchParams.get("cursor");
        const page = cursor === "b" ? { items: [item("three")] } : cursor === "a" ? { items: [item("two")], nextCursor: "b" } : { items: [item("one")], nextCursor: "a" };
        return json(200, { ...page, totalBytes: 3, quotas: [], defaultStore: "Hosted" });
      },
    });
    const all = await client.storage.all("name");
    expect(all.items.map((i) => i.name)).toEqual(["one", "two", "three"]);
    expect(asked).toEqual(["?sort=name", "?sort=name&cursor=a", "?sort=name&cursor=b"]);
  });

  it("sends the bearer token and validates the response", async () => {
    const fetchImpl = mock<Fetch>(async () => json(200, { id: "alice", admin: false, via: "session" }));
    const client = createClient({ fetch: fetchImpl, token: () => "s3cret" });
    await expect(client.me()).resolves.toEqual({ id: "alice", admin: false, via: "session" });
    const init = fetchImpl.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
  });

  it("turns the broker's {error} body into a typed ApiError with path", async () => {
    const client = createClient({
      fetch: async () => json(400, { error: { code: "invalid_spec", message: "namespace: must be a valid Kubernetes namespace", path: "namespace", retryable: false } }),
      token: () => "t",
    });
    const error = await client.providers.create({ name: "x", kind: "kubernetes", namespace: "Bad", auth: { method: "token", token: "t" } }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "invalid_spec", path: "namespace", status: 400, retryable: false });
  });

  it("maps rate limits with Retry-After", async () => {
    const client = createClient({
      fetch: async () => json(429, { error: { code: "quota_exceeded", message: "too many sign-in attempts", retryable: true } }, { "retry-after": "30" }),
    });
    await expect(client.login("a", "b")).rejects.toMatchObject({ code: "quota_exceeded", retryAfter: 30, retryable: true });
  });

  it("falls back to the HTTP status when the body is not an error envelope", async () => {
    const client = createClient({ fetch: async () => new Response("<html>bad gateway</html>", { status: 502, statusText: "Bad Gateway" }) });
    await expect(client.wellKnown()).rejects.toMatchObject({ code: "backend_unavailable", status: 502, retryable: true });
  });

  it("reports network failures as code network", async () => {
    const client = createClient({ fetch: async () => Promise.reject(new TypeError("Failed to fetch")) });
    await expect(client.me()).rejects.toMatchObject({ code: "network", retryable: true });
  });

  it("rejects responses that don't match the contract", async () => {
    const client = createClient({ fetch: async () => json(200, { id: 1 }), token: () => "t" });
    await expect(client.me()).rejects.toMatchObject({ code: "bad_response" });
  });

  it("calls onUnauthorized for an expired session, but not for a failed sign-in", async () => {
    const onUnauthorized = mock();
    const client = createClient({
      fetch: async () => json(401, { error: { code: "unauthorized", message: "invalid credentials", retryable: false } }),
      onUnauthorized,
      token: () => "t",
    });
    await expect(client.login("a", "b")).rejects.toMatchObject({ code: "unauthorized" });
    expect(onUnauthorized).not.toHaveBeenCalled();
    await expect(client.me()).rejects.toMatchObject({ code: "unauthorized" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("encodes path segments and builds catalog queries", async () => {
    const urls: string[] = [];
    const client = createClient({
      fetch: async (url) => (urls.push(String(url)), json(200, { items: [] })),
      token: () => "t",
    });
    await client.catalog.list("python uv", "gpu");
    await client.catalog.list();
    await client.environments.remove("env/1").catch(() => {});
    expect(urls).toEqual(["/v1/catalog/templates?q=python+uv&tag=gpu", "/v1/catalog/templates", "/v1/environments/env%2F1"]);
  });
});
