import { afterEach, describe, expect, it } from "bun:test";
import { fieldShown, fillSetup, ProviderKindList, providerInputFrom, type Environment, type ProviderKindView, type ProviderTestResult, type ProviderView } from "@hangar/protocol";
import { PERMISSIONS } from "@hangar/provider-kubernetes";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { sandboxKind, testBroker, TOKENS } from "../testkit.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup(userProviders: Record<string, unknown> = { enabled: true }) {
  const t = await testBroker({ config: { userProviders }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, providerKinds: [sandboxKind()] });
  closers.push(t.close);
  return { ...t, alice: t.as(TOKENS.alice), bob: t.as(TOKENS.bob) };
}

describe("provider kinds as data", () => {
  it("serves every kind's form, setup steps and permissions, and none when user providers are off", async () => {
    const t = await setup();
    const kinds = await t.alice<{ items: ProviderKindView[] }>("GET", "/v1/provider-kinds");
    expect(kinds.status).toBe(200);
    const items = ProviderKindList.parse(kinds.body).items;
    expect(items.map((k) => k.kind)).toEqual(["kubernetes", "openshift", "sandbox"]);
    const kube = items[0]!;
    // The permission list the probe checks is the one the console shows (and the Helm chart and module grant).
    expect(kube.permissions.map((p) => p.name)).toEqual(PERMISSIONS.map((p) => p.name));
    expect(kube.fields.find((f) => f.key === "auth.token")).toMatchObject({ type: "secret", when: { key: "auth.method", in: ["token"] } });
    // Setup steps are filled with the form's values, or the kind's defaults while a field is empty.
    const yaml = kube.setup!.steps[0]!.code!;
    expect(fillSetup(yaml, {}, kube.setup!.defaults)).toContain("namespace: hangar-envs");
    expect(fillSetup(yaml, { namespace: "team-a" }, kube.setup!.defaults)).toContain("namespace: team-a");
    expect(fillSetup(yaml, { namespace: "team-a" }, kube.setup!.defaults)).not.toContain("{{");
    expect(items[1]!.setup!.steps[1]!.code).toContain("oc new-project {{namespace}}");

    const off = await setup({ enabled: false });
    expect((await off.alice<{ items: unknown[] }>("GET", "/v1/provider-kinds")).body.items).toEqual([]);
  });

  it("builds a provider's input from a form: credentials under auth, lists split, fields that do not apply left out", () => {
    const fields = sandboxKind().view.fields;
    expect(providerInputFrom(fields, { "auth.accessKey": " k ", region: " lab-1 ", zones: "a, b c" })).toEqual({ region: "lab-1", zones: ["a", "b", "c"], auth: { accessKey: "k" } });
    expect(providerInputFrom(fields, { "auth.accessKey": "k", region: "lab-1" }, { withAuth: false })).toEqual({ region: "lab-1", zones: [] });
    const kube: ProviderKindView["fields"][number] = { key: "auth.token", label: "Token", type: "secret", when: { key: "auth.method", in: ["token"] } };
    expect(fieldShown(kube, { "auth.method": "token" })).toBe(true);
    expect(fieldShown(kube, { "auth.method": "kubeconfig" })).toBe(false);
  });

  it("reads a switch typed as text, and a field's default when it is unset (review 6a S9)", () => {
    const fields: ProviderKindView["fields"] = [
      { key: "verify", label: "Verify TLS", type: "boolean", default: true },
      { key: "debug", label: "Debug", type: "boolean" },
      { key: "tier", label: "Tier", type: "choice", default: "small", options: [{ value: "small", label: "S" }, { value: "large", label: "L" }] },
    ];
    expect(providerInputFrom(fields, {})).toEqual({ verify: true, debug: false, tier: "small" });
    expect(providerInputFrom(fields, { verify: "false", debug: "yes" })).toEqual({ verify: false, debug: true, tier: "small" });
    expect(providerInputFrom(fields, { verify: "no", debug: "true", tier: "large" })).toEqual({ verify: false, debug: true, tier: "large" });
    expect(providerInputFrom(fields, { verify: false, debug: true })).toEqual({ verify: false, debug: true, tier: "small" });
  });

  it("takes a kind added with no other change through test, create, environments, edit and delete", async () => {
    const t = await setup();
    const input = { name: "lab", kind: "sandbox", region: "lab-1", zones: ["a"], auth: { accessKey: "open-sesame-0123456789" } };

    const wrong = await t.alice<ProviderTestResult>("POST", "/v1/providers:test", { ...input, auth: { accessKey: "nope" } });
    expect(wrong.body).toMatchObject({ ok: false, checks: [{ name: "credentials", ok: false, message: "region lab-1 refused the access key" }] });
    expect((await t.alice<ProviderTestResult>("POST", "/v1/providers:test", input)).body.ok).toBe(true);

    // Its own checks, with its own paths; an unknown kind names the ones there are.
    const bad = await t.alice("POST", "/v1/providers", { ...input, region: "Lab 1" });
    expect([bad.status, bad.body.error?.code, bad.body.error?.path]).toEqual([400, "invalid_spec", "region"]);
    const unknown = await t.alice("POST", "/v1/providers", { ...input, kind: "nomad" });
    expect([unknown.status, unknown.body.error?.path, unknown.body.error?.message]).toEqual([400, "kind", "this broker has no provider kind nomad; it offers kubernetes, openshift, sandbox"]);

    const created = await t.alice<ProviderView>("POST", "/v1/providers", input);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "lab", kind: "sandbox", scope: "user", region: "lab-1", zones: ["a"] });
    expect(JSON.stringify(created.body)).not.toContain("open-sesame");
    expect(created.body.authMethod).toBeUndefined();

    const env = await t.alice<Environment>("POST", "/v1/environments", { provider: "lab" });
    expect(env.status).toBe(202);
    const row = (await t.broker.store.getEnv(env.body.envId))!;
    expect([row.providerScope, row.providerOwner, row.provider]).toEqual(["user", "alice", "lab"]);
    expect((await t.alice<{ items: ProviderView[] }>("GET", "/v1/providers")).body.items.find((p) => p.name === "lab")).toMatchObject({ environments: 1, region: "lab-1" });

    // An edit without credentials keeps the stored ones; a test of unsaved edits uses them too.
    const edited = await t.alice<ProviderView>("PUT", "/v1/providers/lab", { kind: "sandbox", region: "lab-2" });
    expect(edited.body).toMatchObject({ region: "lab-2", zones: [] });
    expect((await t.alice<ProviderTestResult>("POST", "/v1/providers/lab:test", { kind: "sandbox", region: "lab-3" })).body.checks[0]!.message).toBe("signed in to lab-3");
    expect((await t.alice<ProviderTestResult>("POST", "/v1/providers/lab:test")).body.checks[0]!.message).toBe("signed in to lab-2");
    expect((await t.bob("GET", "/v1/providers/lab")).status).toBe(404);

    expect((await t.alice<Environment>("DELETE", `/v1/environments/${env.body.envId}`)).body.state).toBe("deleted");
    expect((await t.alice("DELETE", "/v1/providers/lab")).status).toBe(200);
  });
});
