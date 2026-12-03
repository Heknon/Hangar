import { afterEach, describe, expect, it } from "bun:test";
import { ArtifactoryPolicy, type ArtifactoryRepository, type ArtifactoryView, type EnvironmentCredentials, type Environment, type SpecPreviewResponse, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { fakeArtifactory } from "../../../../packages/bundle/test-fixtures/artifactory/fake-artifactory.ts";
import { readAudit, spyClient, testBroker, testPolicy, TOKENS } from "../testkit.ts";
import { silentLogger } from "@hangar/telemetry";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup(withArtifactory = true) {
  const fake = await fakeArtifactory();
  closers.push(fake.close);
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const policy = {
    ...testPolicy({ running: 10, total: 10 }),
    ...(withArtifactory
      ? {
          osPackages: "allow" as const,
          artifactory: ArtifactoryPolicy.parse({ url: fake.url, allowRepos: ["pypi-*"], ecosystems: { pypi: { default: "pypi-official" }, apt: { default: { "debian-12": "debian-bookworm" } } } }),
        }
      : // Nothing else for an environment credential to fetch either (networks and workload identity are on by default).
        { networks: { enabled: false, sameOrg: false, crossProvider: true }, identity: { enabled: false } }),
  };
  const t = await testBroker({ providers: { local: provider }, policy, logger: silentLogger });
  closers.push(t.close);
  const credentials = async (token: string) => {
    const response = await fetch(`${t.url}/v1/environment/credentials`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: (await response.json()) as EnvironmentCredentials };
  };
  const hangarOf = () => (provider.calls.filter((c) => c.verb === "create").at(-1)!.request as VerbRequest<"create">).hangar;
  return { ...t, fake, provider, alice: t.as(TOKENS.alice), bob: t.as(TOKENS.bob), credentials, hangarOf };
}

describe("Artifactory accounts", () => {
  it("checks a token against Artifactory, shows who it belongs to, stores it encrypted, and disconnects", async () => {
    const t = await setup();
    expect((await t.alice<ArtifactoryView>("GET", "/v1/artifactory")).body).toEqual({ configured: true, url: t.fake.url, connected: false });

    const bad = await t.alice("PUT", "/v1/artifactory/token", { token: "wrong" });
    expect([bad.status, bad.body.error?.code, bad.body.error?.path]).toEqual([400, "invalid_spec", "token"]);
    const saved = await t.alice<ArtifactoryView>("PUT", "/v1/artifactory/token", { token: " alice-token " });
    expect(saved.body).toMatchObject({ configured: true, connected: true, username: "alice", expiresAt: "2030-01-01T00:00:00.000Z" });
    expect(t.fake.requests.filter((r) => r.user === "alice").map((r) => r.path)).toEqual(["/artifactory/api/system/ping", "/access/api/v1/tokens/me"]);
    const stored = await t.broker.store.db.query<{ token: string }>("select token from artifactory_accounts");
    expect(stored.rows[0]!.token).not.toContain("alice-token");
    expect((await t.bob<ArtifactoryView>("GET", "/v1/artifactory")).body.connected).toBe(false);

    expect((await t.alice("DELETE", "/v1/artifactory")).status).toBe(200);
    expect((await t.alice("DELETE", "/v1/artifactory")).status).toBe(404);
    expect(readAudit(t.dataDir).map((e) => `${e.action}:${e.result}`)).toEqual(["artifactory.token:invalid_spec", "artifactory.token:ok", "artifactory.disconnect:ok", "artifactory.disconnect:not_found"]);
  });

  it("lists repositories of a type with the caller's token", async () => {
    const t = await setup();
    await t.alice("PUT", "/v1/artifactory/token", { token: "alice-token" });
    const listed = await t.alice<{ items: ArtifactoryRepository[] }>("GET", "/v1/artifactory/repositories?type=apt");
    expect(listed.body.items).toEqual([
      { key: "debian-bookworm", type: "REMOTE", packageType: "debian" },
      { key: "debian-team", type: "LOCAL", packageType: "debian" },
    ]);
    expect(t.fake.requests.at(-1)).toMatchObject({ path: "/artifactory/api/repositories", user: "alice" });
    expect((await t.alice("GET", "/v1/artifactory/repositories?type=cpan")).status).toBe(400);
  });

  it("delivers the owner's token to environments with the forge tokens, and only while connected", async () => {
    const t = await setup();
    await t.alice("PUT", "/v1/artifactory/token", { token: "alice-token" });
    const env = await t.alice<Environment & { spec: { customizations: { hangar: Record<string, unknown> } } }>("POST", "/v1/environments", { template: "default" });
    expect(env.status).toBe(202);
    expect(env.body.spec.customizations.hangar.operator).toEqual({ artifactory: { url: t.fake.url, ecosystems: { pypi: { default: "pypi-official" }, apt: { default: { "debian-12": "debian-bookworm" } } } }, osPackages: "allow" });
    const access = t.hangarOf();
    expect(access?.token).toMatch(/^hgv_/);
    expect((await t.credentials(access!.token)).body).toEqual({ forges: [], artifactory: { url: t.fake.url, username: "alice", token: "alice-token", expiresAt: "2030-01-01T00:00:00.000Z" } });

    await t.alice("DELETE", "/v1/artifactory");
    expect((await t.credentials(access!.token)).body).toEqual({ forges: [] });
    expect((await t.credentials("hgv_nope")).status).toBe(401);

    await t.bob("POST", "/v1/environments", { template: "default" });
    expect((await t.credentials(t.hangarOf()!.token)).body).toEqual({ forges: [] });
  });

  it("mints no environment credential and refuses package overrides without Artifactory", async () => {
    const t = await setup(false);
    expect((await t.alice<ArtifactoryView>("GET", "/v1/artifactory")).body).toEqual({ configured: false, connected: false });
    expect((await t.alice("GET", "/v1/artifactory/repositories")).status).toBe(404);
    await t.alice("POST", "/v1/environments", { template: "default" });
    expect(t.hangarOf()).toBeUndefined();
    const preview = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: '{ "customizations": { "hangar": { "packages": { "pypi": { "default": "pypi-ml" } } } } }' });
    expect(preview.body).toMatchObject({ ok: false, error: { code: "policy_denied", path: "customizations.hangar.packages" } });
  });

  it("previews the instructions agents will read, the placeholders and the operator's defaults", async () => {
    const t = await setup();
    const source = '{ "customizations": { "hangar": { "instructions": "Use {{artifactory.pypi.default}} for {{workspace}}.", "packages": { "pypi": { "default": "pypi-ml" } } } } }';
    const preview = (await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source })).body;
    expect(preview.ok).toBe(true);
    expect(preview.instructions?.text.startsWith("# Environment instructions (from Hangar)\n\n## From your operator\n\nThis environment has no internet access.")).toBe(true);
    expect(preview.instructions?.text.endsWith("## From the template\n\nUse pypi-ml for /workspace.")).toBe(true);
    expect(preview.instructions?.operator).toContain("{{artifactory.url}}");
    expect(preview.instructions?.placeholders).toMatchObject({ "artifactory.url": t.fake.url, "artifactory.pypi.default": "pypi-ml", "artifactory.apt.default": "debian-bookworm (debian-12)", "artifactory.npm.default": "not configured" });
    expect(preview.artifactory).toEqual({ url: t.fake.url, defaults: { pypi: "pypi-official", apt: { "debian-12": "debian-bookworm" } }, allowRepos: ["pypi-*"], osPackages: "allow" });

    const outside = await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: '{ "customizations": { "hangar": { "packages": { "pypi": { "default": "npm-official" } } } } }' });
    expect(outside.body).toMatchObject({ ok: false, error: { code: "policy_denied", path: "customizations.hangar.packages.pypi.default" } });
  });

  it("lets users add their own instructions in their overrides", async () => {
    const t = await setup();
    expect((await t.alice("PUT", "/v1/me/overrides", { customizations: { hangar: { instructions: "Answer tersely." } } })).status).toBe(200);
    const preview = (await t.alice<SpecPreviewResponse>("POST", "/v1/specs:preview", { source: "{}" })).body;
    expect(preview.instructions?.text.endsWith("## Your own instructions\n\nAnswer tersely.")).toBe(true);
  });
});
