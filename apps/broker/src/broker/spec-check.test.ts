import { afterEach, describe, expect, it } from "bun:test";
import { HangarError, type Environment, type SpecCheckResponse, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup() {
  const eu = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0, regions: ["eu-de"], arch: ["amd64"] })));
  const us = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0, regions: ["us-east", "use1"], arch: ["arm64"] })));
  const broker = await startBroker(testConfig(tempDir(), { defaultProvider: "eu" }), { db: testDb(), providers: { eu, us }, policy: testPolicy({ running: 5, total: 10 }), templates: testTemplates(), reaper: false });
  running.push(broker);
  return { ...broker, eu, us, alice: api(broker.url, TOKENS.alice) };
}

const hangar = (fields: Record<string, unknown>) => ({ template: "default", spec: { customizations: { hangar: fields } } });

describe("checking a spec against the environment contract", () => {
  it("answers for every provider the caller can use: where it runs, and why not elsewhere", async () => {
    const t = await setup();
    const { body } = await t.alice<SpecCheckResponse>("POST", "/v1/specs:check", hangar({ region: "eu", arch: "amd64" }));
    expect(body.ok).toBe(true);
    expect(body.notes).toEqual([]);
    expect(body.providers).toEqual([
      // The one a create naming none would use; nothing prices it, and it says so.
      { provider: "eu", scope: "shared", ok: true, unsupported: [], placement: { region: "eu-de", arch: "amd64", capacity: "on-demand" }, unpriced: "its provider does not price environments", default: true },
      {
        provider: "us",
        scope: "shared",
        ok: false,
        unsupported: [
          { field: "customizations.hangar.arch", reason: "the us provider runs arm64, not amd64" },
          { field: "customizations.hangar.region", reason: "the us provider places environments in us-east, use1, not eu" },
        ],
      },
    ]);
    // Nothing was created anywhere.
    expect([...t.eu.calls, ...t.us.calls].filter((c) => c.verb === "create")).toEqual([]);
  });

  it("answers for one provider, notes a region that is not portable, and reports spec problems without throwing", async () => {
    const t = await setup();
    const one = (await t.alice<SpecCheckResponse>("POST", "/v1/specs:check", { ...hangar({ region: "use1" }), provider: "us" })).body;
    expect(one.providers.map((p) => [p.provider, p.ok, p.placement?.region])).toEqual([["us", true, "use1"]]);
    expect(one.notes).toEqual([{ severity: "warning", text: expect.stringContaining("use1 is not a portable region") }]);

    const denied = (await t.alice<SpecCheckResponse>("POST", "/v1/specs:check", { spec: { image: "docker.io/evil:1" } })).body;
    expect(denied).toMatchObject({ ok: false, error: { code: "policy_denied", path: "image" }, providers: [] });
    expect((await t.alice("POST", "/v1/specs:check", { ...hangar({}), provider: "nope" })).status).toBe(400);
    const malformed = await t.alice("POST", "/v1/specs:check", hangar({ region: "Not A Region" }));
    expect([malformed.status, malformed.body.error?.code]).toEqual([400, "invalid_spec"]);
  });

  it("refuses at create what the provider cannot meet, before the provider is asked, and reports where it placed the rest", async () => {
    const t = await setup();
    const refused = await t.alice("POST", "/v1/environments", { ...hangar({ region: "us" }), provider: "eu" });
    expect([refused.status, refused.body.error?.code, refused.body.error?.path]).toEqual([400, "unsupported_field", "customizations.hangar.region"]);
    expect(t.eu.calls.filter((c) => c.verb === "create")).toEqual([]);

    const env = (await t.alice<Environment>("POST", "/v1/environments", { ...hangar({ region: "eu" }), name: "my-app" })).body;
    const create = t.eu.calls.find((c) => c.verb === "create")!.request as VerbRequest<"create">;
    // The environment is told its name and the Hangar URL it reaches; the provider adds the region it picked.
    expect(create.context).toEqual({ name: "my-app", url: "https://hangar.test" });
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.placement).toEqual({ region: "eu-de", arch: "amd64", capacity: "on-demand" });
  });

  it("says plainly when it cannot ask a provider, without the provider's own error", async () => {
    const t = await setup();
    t.us.call = async () => {
      throw new HangarError("backend_unavailable", "dial tcp 10.0.0.7:443: secret-host.internal refused");
    };
    const { body } = await t.alice<SpecCheckResponse>("POST", "/v1/specs:check", hangar({}));
    const us = body.providers.find((p) => p.provider === "us")!;
    expect(us).toMatchObject({ ok: false, error: expect.stringContaining("could not reach this provider") });
    expect(JSON.stringify(body)).not.toContain("secret-host");
  });

  it("lists each provider with where it can run, for a form to say before any check", async () => {
    const t = await setup();
    const { body } = await t.alice<{ items: { name: string; placement?: { regions: string[]; arch: string[] } }[] }>("GET", "/v1/providers");
    expect(body.items.find((p) => p.name === "us")?.placement).toMatchObject({ regions: ["us-east", "use1"], arch: ["arm64"] });
    expect(body.items.find((p) => p.name === "eu")?.placement).toMatchObject({ regions: ["eu-de"], arch: ["amd64"] });
  });

  it("waits for a slow provider's placement once, then lists it without waiting, and keeps its late answer", async () => {
    const eu = inProcessClient(memoryProvider({ readyAfterMs: 0, regions: ["eu-de"], arch: ["amd64"] }));
    const slow = inProcessClient(memoryProvider({ readyAfterMs: 0, regions: ["us-east"], arch: ["arm64"] }));
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const hanging = { description: slow.description, call: (async (verb, request) => (verb === "capabilities" && (await gate), slow.call(verb, request))) as typeof slow.call };
    const broker = await startBroker(testConfig(tempDir(), { defaultProvider: "eu" }), { db: testDb(), providers: { eu, slow: hanging }, policy: testPolicy({ running: 5, total: 10 }), templates: testTemplates(), reaper: false });
    running.push(broker);
    const alice = api(broker.url, TOKENS.alice);
    const timed = async () => {
      const started = performance.now();
      const { body } = await alice<{ items: { name: string; placement?: { regions: string[] } }[] }>("GET", "/v1/providers");
      return { ms: performance.now() - started, slow: body.items.find((p) => p.name === "slow")?.placement };
    };
    const first = await timed();
    expect(first.ms).toBeGreaterThan(1000);
    expect(first.slow).toBeUndefined();
    const second = await timed();
    expect(second.ms).toBeLessThan(1000);
    // Its answer, once it comes, is there for the next list.
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await timed()).slow).toMatchObject({ regions: ["us-east"] });
  });
});

