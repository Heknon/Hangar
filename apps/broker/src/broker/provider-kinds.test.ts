import { afterEach, describe, expect, it } from "bun:test";
import { fieldShown, fillSetup, ProviderKindList, providerInputFrom, type Environment, type ProviderKindView, type ProviderTestResult, type ProviderView } from "@hangar/protocol";
import { PERMISSIONS } from "@hangar/provider-kubernetes";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { sandboxKind, testBroker, TOKENS } from "../testkit.ts";
import type { ProviderKindDefinition } from "./provider-kinds.ts";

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
    expect(items.map((k) => k.kind)).toEqual(["kubernetes", "openshift", "aws", "hetzner", "sandbox"]);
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
    // Step 3 gives the ClusterRole and the binding that grants it to the service account (review 6a).
    const reads = fillSetup(kube.setup!.steps[2]!.code!, { namespace: "team-a" });
    expect(reads).toContain("kind: ClusterRole\nmetadata:\n  name: hangar-team-a-reads\n");
    expect(reads).toContain("kind: ClusterRoleBinding\nmetadata:\n  name: hangar-team-a-reads\nsubjects:\n  - kind: ServiceAccount\n    name: hangar\n    namespace: team-a\nroleRef:\n  apiGroup: rbac.authorization.k8s.io\n  kind: ClusterRole\n  name: hangar-team-a-reads\n");
    expect(kube.fields.find((f) => f.key === "auth.context")?.choicesFrom).toEqual({ key: "auth.kubeconfig", read: "kubeconfigContexts" });

    const off = await setup({ enabled: false });
    expect((await off.alice<{ items: unknown[] }>("GET", "/v1/provider-kinds")).body.items).toEqual([]);
  });

  it("builds a provider's input from a form: credentials under auth, lists split, fields that do not apply left out", () => {
    const fields = sandboxKind().view.fields;
    expect(providerInputFrom(fields, { "auth.accessKey": " k ", region: " lab-1 ", zones: "a, b c" })).toEqual({ region: "lab-1", zones: ["a", "b", "c"], auth: { accessKey: "k" } });
    expect(providerInputFrom(fields, { "auth.accessKey": "k", region: "lab-1" }, { withAuth: false })).toEqual({ region: "lab-1" });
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
    expect([unknown.status, unknown.body.error?.path, unknown.body.error?.message]).toEqual([400, "kind", "this broker has no provider kind nomad; it offers kubernetes, openshift, aws, hetzner, sandbox"]);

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

/** A kind whose define trusts its input (review 6a S7): the broker checks what its fields declare first. */
function laxKind(seen: unknown[]): ProviderKindDefinition {
  return {
    ...sandboxKind(),
    view: {
      kind: "lax",
      label: "Lax",
      description: "A kind whose define trusts the form.",
      fields: [
        { key: "auth.keys", label: "Keys", type: "list", required: true },
        { key: "auth.pin", label: "PIN", type: "secret" },
        { key: "region", label: "Region", type: "text", required: true, pattern: { regex: "^[a-z]+-[0-9]$", message: "like lab-1" } },
        { key: "mode", label: "Mode", type: "choice", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
        { key: "tags", label: "Tags", type: "list" },
        { key: "verify", label: "Verify", type: "boolean" },
        { key: "zone", label: "Zone", type: "text", required: true, pattern: { regex: "^[a-z]{1,8}$", message: "a short zone" }, when: { key: "mode", in: ["b"] } },
        { key: "auth.zoneKey", label: "Zone key", type: "secret", when: { key: "mode", in: ["b"] } },
      ],
      permissions: [],
    },
    define(input, auth) {
      seen.push({ input, auth });
      return { settings: input, auth: auth ?? {} };
    },
    async test() {
      return { ok: true, testedAt: new Date().toISOString(), checks: [] };
    },
  };
}

describe("input checked against the kind's fields (review 6a S7, S11)", () => {
  it("refuses wrong types, missing required fields, bad patterns and choices, oversized values and unknown keys before define", async () => {
    const seen: unknown[] = [];
    const t = await testBroker({ config: { userProviders: { enabled: true } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, providerKinds: [laxKind(seen)] });
    closers.push(t.close);
    const alice = t.as(TOKENS.alice);
    const good = { name: "lax1", kind: "lax", region: "lab-1", auth: { keys: ["k1"] } };
    const refused = async (body: Record<string, unknown>) => {
      const r = await alice("POST", "/v1/providers", body);
      return [r.status, r.body.error?.path, r.body.error?.message];
    };
    expect(await refused({ name: "lax1", kind: "lax", auth: { keys: ["k1"] } })).toEqual([400, "region", "Region is needed"]);
    expect(await refused({ ...good, auth: {} })).toEqual([400, "auth.keys", "Keys is needed"]);
    expect(await refused({ ...good, region: "Lab 1" })).toEqual([400, "region", "like lab-1"]);
    expect(await refused({ ...good, mode: "zzz" })).toEqual([400, "mode", "Mode must be one of a, b"]);
    expect(await refused({ ...good, tags: 42 })).toEqual([400, "tags", "Tags must be a list of text"]);
    expect(await refused({ ...good, tags: ["ok", 7] })).toEqual([400, "tags", "Tags must be a list of text"]);
    expect(await refused({ ...good, verify: "yes" })).toEqual([400, "verify", "Verify must be true or false"]);
    expect(await refused({ ...good, auth: { keys: ["k1"], pin: 7 } })).toEqual([400, "auth.pin", "PIN must be text"]);
    expect(await refused({ ...good, colour: "x".repeat(100_000) })).toEqual([400, "colour", "colour is not a setting of Lax providers"]);
    expect(await refused({ ...good, auth: { keys: ["k1"], extra: "x" } })).toEqual([400, "auth.extra", "extra is not a credential of Lax providers"]);
    expect(await refused({ ...good, auth: { keys: ["k1"], pin: "p".repeat(20_000) } })).toEqual([400, "auth.pin", "PIN can be at most 16384 characters"]);
    expect(await refused({ ...good, tags: Array.from({ length: 65 }, (_, i) => `t${i}`) })).toEqual([400, "tags", "Tags can hold at most 64 items"]);
    // Required only while it applies (`when`).
    expect(await refused({ ...good, mode: "b" })).toEqual([400, "zone", "Zone is needed"]);
    expect(seen).toEqual([]);
    expect((await alice("POST", "/v1/providers", { ...good, mode: "a", tags: ["x"], verify: true })).status).toBe(201);
    expect(seen).toHaveLength(1);

    // The Kubernetes kinds too: an unknown setting, and values far larger than any real one.
    const kube = { name: "k1", kind: "kubernetes", apiServer: "https://127.0.0.1:1", namespace: "ns-a", auth: { method: "token", token: "tok-0123456789abcdef" } };
    expect(await refused({ ...kube, colour: "red" })).toEqual([400, "colour", "colour is not a setting of Kubernetes providers"]);
    expect((await refused({ ...kube, caCertificate: "y".repeat(900_000) })).slice(0, 2)).toEqual([400, "caCertificate"]);
    expect((await refused({ ...kube, bundleImage: "b".repeat(50_000) })).slice(0, 2)).toEqual([400, "bundleImage"]);
    expect((await refused({ ...kube, auth: { method: "token", token: "t".repeat(900_000) } })).slice(0, 2)).toEqual([400, "auth.token"]);
    expect((await refused({ ...kube, auth: { method: "ssh", token: "t" } })).slice(0, 2)).toEqual([400, "auth.method"]);
  });

  it("merges an edit's credentials with the stored ones while the method is the same", async () => {
    const seen: unknown[] = [];
    const t = await testBroker({ config: { userProviders: { enabled: true } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, providerKinds: [laxKind(seen)] });
    closers.push(t.close);
    const alice = t.as(TOKENS.alice);
    expect((await alice("POST", "/v1/providers", { name: "lax2", kind: "lax", region: "lab-1", auth: { keys: ["key-a"], pin: "pin-one" } })).status).toBe(201);
    // The console sends only the credential typed (the PIN): the keys stay.
    expect((await alice("PUT", "/v1/providers/lax2", { kind: "lax", region: "lab-1", auth: { pin: "pin-two" } })).status).toBe(200);
    expect((await t.broker.store.getProvider("alice", "lax2"))!.auth).toEqual({ keys: ["key-a"], pin: "pin-two" });
  });

  it("checks a value for a field that does not apply, then drops it: define and the stored row never see it (review 6a N3)", async () => {
    const seen: { input: Record<string, unknown>; auth: Record<string, unknown> }[] = [];
    const t = await testBroker({ config: { userProviders: { enabled: true } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, providerKinds: [laxKind(seen)] });
    closers.push(t.close);
    const alice = t.as(TOKENS.alice);
    const good = { name: "hid", kind: "lax", region: "lab-1", mode: "a", auth: { keys: ["k1"] } };
    for (const [body, path] of [
      [{ ...good, zone: { nested: "x".repeat(200_000) } }, "zone"],
      [{ ...good, zone: "z".repeat(5_000) }, "zone"],
      [{ ...good, zone: "Not A Zone" }, "zone"],
      [{ ...good, auth: { keys: ["k1"], zoneKey: { deep: ["x"] } } }, "auth.zoneKey"],
    ] as const) {
      const refused = await alice("POST", "/v1/providers", body);
      expect([refused.status, refused.body.error?.path]).toEqual([400, path]);
    }
    expect(seen).toEqual([]);
    expect((await alice("POST", "/v1/providers", { ...good, zone: "east", auth: { keys: ["k1"], zoneKey: "zone-secret-0123" } })).status).toBe(201);
    expect(seen.at(-1)).toEqual({ input: { region: "lab-1", mode: "a" }, auth: { keys: ["k1"] } });
    const row = (await t.broker.store.getProvider("alice", "hid"))!;
    expect([row.settings.zone, row.auth.zoneKey]).toEqual([undefined, undefined]);
  });

  it("leaves an empty list out of an edit, as empty text is, so a credential list stays when only another is typed (review 6a N5)", async () => {
    const t = await testBroker({ config: { userProviders: { enabled: true } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, providerKinds: [laxKind([])] });
    closers.push(t.close);
    const alice = t.as(TOKENS.alice);
    expect((await alice("POST", "/v1/providers", { name: "lax3", kind: "lax", region: "lab-1", tags: ["t1"], auth: { keys: ["key-a"], pin: "pin-one" } })).status).toBe(201);
    const fields = laxKind([]).view.fields;
    // What the console sends with the keys box left empty and a new PIN typed.
    const sent = providerInputFrom(fields, { "auth.keys": "", "auth.pin": "pin-two", region: "lab-1", tags: "" });
    expect(sent).toEqual({ region: "lab-1", verify: false, auth: { pin: "pin-two" } });
    expect((await alice("PUT", "/v1/providers/lax3", { kind: "lax", ...sent })).status).toBe(200);
    expect((await t.broker.store.getProvider("alice", "lax3"))!.auth).toEqual({ keys: ["key-a"], pin: "pin-two" });
    // Through the API too: an empty list typed is not a change.
    expect((await alice("PUT", "/v1/providers/lax3", { kind: "lax", region: "lab-1", auth: { keys: [], pin: "pin-three" } })).status).toBe(200);
    expect((await t.broker.store.getProvider("alice", "lax3"))!.auth).toEqual({ keys: ["key-a"], pin: "pin-three" });
  });

  it("keeps the kubeconfig context a provider was made with, by name; a pasted kubeconfig that would move it to another cluster is refused unless the context is chosen (review 6a N4)", async () => {
    const t = await setup({ enabled: true, allowInsecureTls: true });
    const kubeconfig = (current: string, token: string, a = "ca") => `apiVersion: v1
kind: Config
current-context: ${current}
clusters:
  - name: ca
    cluster: { server: "https://a.example:6443" }
  - name: cb
    cluster: { server: "https://b.example:6443" }
users:
  - name: u
    user: { token: "${token}" }
contexts:
  - name: a
    context: { cluster: ${a}, user: u }
  - name: b
    context: { cluster: cb, user: u }
`;
    const made = await t.alice<ProviderView>("POST", "/v1/providers", { name: "kc", kind: "kubernetes", namespace: "ns-a", auth: { method: "kubeconfig", kubeconfig: kubeconfig("a", "tok-0123456789abcdef") } });
    expect([made.status, made.body.apiServer]).toEqual([201, "https://a.example:6443"]);
    expect((await t.broker.store.getProvider("alice", "kc"))!.auth).toMatchObject({ context: "a" });
    const fields = (await t.alice<{ items: ProviderKindView[] }>("GET", "/v1/provider-kinds")).body.items.find((k) => k.kind === "kubernetes")!.fields;
    // Rotated, its current context now b: the context it was made with (a) is kept.
    const rotated = providerInputFrom(fields, { "auth.method": "kubeconfig", "auth.kubeconfig": kubeconfig("b", "tok-rotated-0123456789"), "auth.context": "", namespace: "ns-a" });
    const put = await t.alice<ProviderView>("PUT", "/v1/providers/kc", { kind: "kubernetes", ...rotated });
    expect([put.status, put.body.apiServer]).toEqual([200, "https://a.example:6443"]);
    // Its context a now points at another cluster: refused unless the context is chosen.
    const moved = await t.alice("PUT", "/v1/providers/kc", { kind: "kubernetes", namespace: "ns-a", auth: { method: "kubeconfig", kubeconfig: kubeconfig("b", "tok-moved-0123456789", "cb") } });
    expect([moved.status, moved.body.error?.path]).toEqual([409, "auth.context"]);
    expect(moved.body.error?.message).toBe("this kubeconfig's context a is https://b.example:6443, not https://a.example:6443 as before: choose the context to use explicitly");
    // "" chosen is the kubeconfig's current context, stored by its name.
    const current = await t.alice<ProviderView>("PUT", "/v1/providers/kc", { kind: "kubernetes", namespace: "ns-a", auth: { method: "kubeconfig", kubeconfig: kubeconfig("b", "tok-moved-0123456789", "cb"), context: "" } });
    expect([current.status, current.body.apiServer]).toEqual([200, "https://b.example:6443"]);
    expect((await t.broker.store.getProvider("alice", "kc"))!.auth).toMatchObject({ context: "b" });
  });

  it("keeps a kubeconfig's chosen context when a rotated kubeconfig is pasted", async () => {
    const t = await setup({ enabled: true, allowInsecureTls: true });
    const kubeconfig = (token: string) => `apiVersion: v1
kind: Config
current-context: a
clusters:
  - name: ca
    cluster: { server: "https://a.example:6443" }
  - name: cb
    cluster: { server: "https://b.example:6443" }
users:
  - name: u
    user: { token: "${token}" }
contexts:
  - name: a
    context: { cluster: ca, user: u }
  - name: b
    context: { cluster: cb, user: u }
`;
    const made = await t.alice<ProviderView>("POST", "/v1/providers", { name: "kc", kind: "kubernetes", namespace: "ns-a", auth: { method: "kubeconfig", kubeconfig: kubeconfig("tok-0123456789abcdef"), context: "b" } });
    expect([made.status, made.body.apiServer]).toEqual([201, "https://b.example:6443"]);
    // The edit form leaves the context empty (credentials are write-only): what it sends is the new kubeconfig alone.
    const kinds = (await t.alice<{ items: ProviderKindView[] }>("GET", "/v1/provider-kinds")).body.items;
    const fields = kinds.find((k) => k.kind === "kubernetes")!.fields;
    const sent = providerInputFrom(fields, { "auth.method": "kubeconfig", "auth.kubeconfig": kubeconfig("tok-rotated-0123456789"), "auth.context": "", namespace: "ns-a", insecureSkipTlsVerify: false, apiServer: "https://b.example:6443", caCertificate: "", imagePullSecrets: "" });
    const put = await t.alice<ProviderView>("PUT", "/v1/providers/kc", { kind: "kubernetes", ...sent });
    expect([put.status, put.body.apiServer]).toEqual([200, "https://b.example:6443"]);
    expect((await t.broker.store.getProvider("alice", "kc"))!.auth).toMatchObject({ method: "kubeconfig", context: "b" });
    // Another method replaces them all.
    const token = await t.alice<ProviderView>("PUT", "/v1/providers/kc", { kind: "kubernetes", namespace: "ns-a", apiServer: "https://c.example:6443", auth: { method: "token", token: "tok-new-0123456789" } });
    expect(token.status).toBe(200);
    expect((await t.broker.store.getProvider("alice", "kc"))!.auth).toEqual({ method: "token", token: "tok-new-0123456789" });
  });
});
