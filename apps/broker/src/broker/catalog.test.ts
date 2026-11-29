import { afterEach, describe, expect, it } from "bun:test";
import type { Environment, ImageView, SpecPreviewResponse, TemplateView, VerbRequest } from "@hangar/protocol";
import { defineProvider, inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { readAudit, spyClient, testBroker, TOKENS } from "../testkit.ts";
import { copyName } from "./catalog.ts";

type Items<T> = { items: T[]; nextOffset?: number };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup() {
  const memory = memoryProvider({ readyAfterMs: 0 });
  const local = spyClient(inProcessClient(memory));
  // A provider that refuses everything beyond the required fields minus `remoteUser`.
  const narrow = inProcessClient(defineProvider("narrow", { ...memory, capabilities: async () => ({ ...(await memory.capabilities({ protocol: "hangar/1" })), supportedFields: ["image", "customizations"] }) }));
  const t = await testBroker({
    providers: { local, narrow },
    config: { images: [{ ref: "registry.internal/base:1", label: "Base", defaultUser: "dev" }] },
  });
  closers.push(t.close);
  return { ...t, local, alice: t.as(TOKENS.alice), bob: t.as(TOKENS.bob), root: t.as(TOKENS.root) };
}

const SOURCE = `// Go toolchain
{
  "image": "registry.internal/go:1.23", // pinned
  "remoteUser": "dev",
}`;

describe("templates", () => {
  it("manages a user's own templates, which shadow shared ones for that user only", async () => {
    const t = await setup();
    const created = await t.alice<TemplateView>("POST", "/v1/templates", { name: "python", description: "my python", source: SOURCE, tags: ["go"] });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "python", scope: "user", author: "alice", ref: "alice/python", visibility: "private", source: SOURCE, uses: 0, tags: ["go"] });

    const mine = await t.alice<Items<TemplateView>>("GET", "/v1/templates");
    expect(mine.body.items.map((x) => `${x.scope}:${x.ref}`)).toEqual(["shared:default", "user:alice/python"]);
    expect(mine.body.items[1]).not.toHaveProperty("spec");
    expect((await t.bob<Items<TemplateView>>("GET", "/v1/templates")).body.items.map((x) => `${x.scope}:${x.ref}`)).toEqual(["shared:default", "shared:python"]);

    const env = await t.alice<Environment>("POST", "/v1/environments", { template: "python" });
    expect(env.body.template).toBe("alice/python");
    const createCall = t.local.calls.find((c) => c.verb === "create")!.request as VerbRequest<"create">;
    expect(createCall.spec.image).toBe("registry.internal/go:1.23");
    expect(createCall.spec.customizations?.hangar?.lifecycle).toEqual({ idleTimeout: "1h" });
    expect((await t.alice<TemplateView>("GET", "/v1/templates/python")).body.uses).toBe(1);

    const invalid = await t.alice("PUT", "/v1/templates/python", { source: `{ "image": 3 }` });
    expect([invalid.status, invalid.body.error?.code, invalid.body.error?.path]).toEqual([400, "invalid_spec", "source.image"]);
    const syntax = await t.alice("POST", "/v1/templates", { name: "broken", source: "{ nope" });
    expect([syntax.status, syntax.body.error?.path]).toEqual([400, "source"]);
    const renamed = await t.alice("PUT", "/v1/templates/python", { name: "other", source: SOURCE });
    expect([renamed.status, renamed.body.error?.path]).toEqual([400, "name"]);
    expect((await t.bob("PUT", "/v1/templates/python", { source: SOURCE })).status).toBe(404);
    expect((await t.bob("DELETE", "/v1/templates/python")).status).toBe(404);
    expect((await t.alice("DELETE", "/v1/templates/python")).status).toBe(200);
    expect((await t.alice<TemplateView>("GET", "/v1/templates/python")).body.scope).toBe("shared");
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.body.envId}`)).status).toBe(200);
  });

  it("publishes to the public catalog, copies, creates by ref, and hides unpublished templates", async () => {
    const t = await setup();
    for (const [name, tags] of [
      ["go", ["go", "backend"]],
      ["rust", ["rust"]],
      ["secret", []],
    ] as const) {
      await t.alice("POST", "/v1/templates", { name, source: SOURCE, tags, visibility: name === "secret" ? "private" : "public", description: `${name} env` });
    }
    await t.bob("POST", "/v1/templates", { name: "node", source: SOURCE, visibility: "public" });
    await t.bob("POST", "/v1/environments", { template: "alice/rust" });
    await t.alice("POST", "/v1/environments", { template: "alice/rust" });

    const catalog = await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates");
    expect(catalog.body.items.map((x) => `${x.scope}:${x.ref}:${x.uses}`)).toEqual(["public:alice/rust:2", "user:bob/node:0", "public:alice/go:0"]);
    expect((await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates?sort=newest")).body.items.map((x) => x.ref)).toEqual(["bob/node", "alice/rust", "alice/go"]);
    expect((await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates?tag=backend")).body.items.map((x) => x.ref)).toEqual(["alice/go"]);
    expect((await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates?q=RUST")).body.items.map((x) => x.ref)).toEqual(["alice/rust"]);
    const page = await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates?limit=2");
    expect([page.body.items.length, page.body.nextOffset]).toEqual([2, 2]);
    expect((await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates?limit=2&offset=2")).body).toMatchObject({ items: [{ ref: "alice/go" }] });
    expect((await t.bob("GET", "/v1/catalog/templates?limit=500")).status).toBe(400);

    expect((await t.bob("GET", "/v1/catalog/templates/alice/secret")).status).toBe(404);
    const privateRef = await t.bob("POST", "/v1/environments", { template: "alice/secret" });
    expect([privateRef.status, privateRef.body.error?.code, privateRef.body.error?.path]).toEqual([400, "invalid_spec", "template"]);
    expect((await t.alice("POST", "/v1/environments", { template: "alice/secret" })).status).toBe(202);

    const copy = await t.bob<TemplateView>("POST", "/v1/catalog/templates/alice/go:copy", { name: "my-go" });
    expect(copy.status).toBe(201);
    expect(copy.body).toMatchObject({ ref: "bob/my-go", visibility: "private", source: SOURCE, tags: ["go", "backend"], description: "go env", uses: 0 });
    expect((await t.bob("POST", "/v1/catalog/templates/alice/go:copy", { name: "my-go" })).status).toBe(409);

    const { body: rust } = await t.bob<Environment>("POST", "/v1/environments", { template: "alice/rust", requestId: "third" });
    await t.alice("PUT", "/v1/templates/rust", { source: SOURCE, visibility: "private" });
    expect((await t.bob<Items<TemplateView>>("GET", "/v1/catalog/templates")).body.items.map((x) => x.ref)).not.toContain("alice/rust");
    expect((await t.bob("POST", "/v1/environments", { template: "alice/rust", requestId: "fourth" })).status).toBe(400);
    expect((await t.bob<Environment>("GET", `/v1/environments/${rust.envId}`)).body).toMatchObject({ template: "alice/rust" });
    expect(readAudit(t.dataDir).filter((e) => e.action.startsWith("templates.copy")).map((e) => e.result)).toEqual(["ok", "conflict"]);
  });
});

describe("base images", () => {
  it("lists shared images and manages the user's own", async () => {
    const t = await setup();
    const shared = (await t.alice<Items<ImageView>>("GET", "/v1/images")).body.items;
    expect(shared).toEqual([{ id: expect.stringMatching(/^shared-/), ref: "registry.internal/base:1", label: "Base", defaultUser: "dev", scope: "shared" }]);
    const created = await t.alice<ImageView>("POST", "/v1/images", { ref: "registry.internal/go:1.23", label: "Go" });
    expect(created.status).toBe(201);
    // A copy: bun test's toMatchObject writes its asymmetric matchers into the object it checks.
    expect({ ...created.body }).toMatchObject({ id: expect.stringMatching(/^img_/), scope: "user", label: "Go" });
    expect((await t.alice("POST", "/v1/images", { ref: "registry.internal/go:1.23", label: "Again" })).status).toBe(409);
    expect((await t.bob<Items<ImageView>>("GET", "/v1/images")).body.items).toHaveLength(1);
    expect((await t.bob("DELETE", `/v1/images/${created.body.id}`)).status).toBe(404);
    expect((await t.alice("DELETE", `/v1/images/${shared[0]!.id}`)).status).toBe(403);
    expect((await t.alice("DELETE", `/v1/images/${created.body.id}`)).status).toBe(200);
    expect((await t.alice<Items<ImageView>>("GET", "/v1/images")).body.items).toHaveLength(1);
  });
});

describe("spec preview", () => {
  it("resolves over operator defaults and overrides, and reports problems with their path", async () => {
    const t = await setup();
    await t.alice("PUT", "/v1/me/overrides", { customizations: { hangar: { mcp: { docs: { type: "http", url: "https://mcp.internal/docs" } } } } });
    const ok = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: SOURCE });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, specHash: expect.stringMatching(/^sha256:/), unsupported: [] });
    expect(ok.body.resolved).toMatchObject({
      image: "registry.internal/go:1.23",
      remoteUser: "dev",
      workspaceFolder: "/workspace",
      customizations: { hangar: { lifecycle: { idleTimeout: "1h" }, network: "restricted", mcp: { docs: { url: "https://mcp.internal/docs" } } } },
    });
    expect((ok.body.resolved as { customizations: { hangar: Record<string, unknown> } }).customizations.hangar.template).toBeUndefined();

    const cases: [string, Record<string, unknown>][] = [
      ["{ nope", { code: "invalid_spec" }],
      [`{ "image": "docker.io/evil:1" }`, { code: "policy_denied", path: "image" }],
      [`{ "image": "registry.internal/x:1", "customizations": { "hangar": { "bogus": 1 } } }`, { code: "invalid_spec", path: "customizations.hangar.bogus" }],
      [`{ "image": "registry.internal/x:1", "customizations": { "hangar": { "runtimes": ["nope"] } } }`, { code: "invalid_spec", path: "runtimes" }],
    ];
    for (const [source, error] of cases) {
      const response = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source });
      expect([response.status, response.body.ok]).toEqual([200, false]);
      expect(response.body.error).toMatchObject(error);
    }

    const narrow = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: SOURCE, provider: "narrow" });
    expect(narrow.body).toMatchObject({
      ok: true,
      unsupported: [
        { field: "remoteUser", reason: expect.stringContaining("does not support remoteUser") },
        { field: "workspaceFolder", reason: expect.stringContaining("does not support workspaceFolder") },
      ],
    });
    const denied = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: `{ "image": "docker.io/evil:1", "runArgs": [] }`, provider: "narrow" });
    expect(denied.body).toMatchObject({ ok: false, error: { code: "policy_denied" }, unsupported: [{ field: "runArgs" }] });
    const unknown = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: SOURCE, provider: "nope" });
    expect(unknown.body).toMatchObject({ ok: false, error: { code: "invalid_spec", path: "provider" } });
    expect((await t.alice("POST", "/v1/specs:preview", {})).status).toBe(400);
  });
});

describe("templates named like an id before that was refused", () => {
  it("can still be saved under their own name, and copy to a valid one", async () => {
    const t = await setup();
    // As stored before the rule, straight into the database.
    await t.broker.store.insertTemplate({ owner: "alice", name: "env-legacy", description: "old", source: SOURCE, visibility: "public", tags: [] });
    expect((await t.alice<TemplateView>("POST", "/v1/templates", { name: "env-new", source: SOURCE })).status).toBe(400);
    const saved = await t.alice<TemplateView>("PUT", "/v1/templates/env-legacy", { name: "env-legacy", description: "kept", source: SOURCE, visibility: "public" });
    expect([saved.status, saved.body.description]).toEqual([200, "kept"]);
    expect((await t.alice("PUT", "/v1/templates/env-legacy", { name: "other", source: SOURCE })).status).toBe(400);
    const copied = await t.bob<TemplateView>("POST", "/v1/catalog/templates/alice/env-legacy:copy", {});
    expect([copied.status, copied.body.name]).toEqual([201, "legacy"]);
  });

  it("names a copy without its id prefixes, repeated or not, and copy when nothing valid is left", () => {
    expect(["env-legacy", "env-snap-z-legacy", "z-env-", "snap-", "legacy"].map(copyName)).toEqual(["legacy", "legacy", "copy", "copy", "legacy"]);
  });
});
