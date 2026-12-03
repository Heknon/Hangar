import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Environment, ProviderTestResult, ProviderView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { FakeKubeApi } from "../../../../providers/kubernetes/src/fake-api.ts";
import type { KubeObject } from "@hangar/provider-kubernetes";
import { readAudit, testBroker, TOKENS } from "../testkit.ts";
import { kubeIdentity } from "./providers.ts";

type Items<T> = { items: T[] };
type Body = { spec?: { resourceAttributes?: { verb: string; resource: string; subresource?: string } } };

let fake: FakeKubeApi;
let server = "";
/** `verb resource[/subresource]` pairs the fake cluster's access reviews deny. */
let denied: Set<string>;
const closers: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  fake = new FakeKubeApi();
  server = await fake.listen();
  closers.push(() => fake.close());
  denied = new Set();
  const object = (extra: Record<string, unknown>) => ({ metadata: { name: "x" }, ...extra }) as KubeObject;
  fake.put("/version", object({ gitVersion: "v1.31.2" }));
  fake.put("/api/v1/namespaces/team-a", object({}));
  fake.routes.push(({ method, path, body }) => {
    if (method !== "POST") return undefined;
    if (path === "/apis/authentication.k8s.io/v1/selfsubjectreviews") return { status: 201, body: { status: { userInfo: { username: "system:serviceaccount:team-a:hangar" } } } };
    if (path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
      const a = (body as Body).spec!.resourceAttributes!;
      return { status: 201, body: { status: { allowed: !denied.has(`${a.verb} ${a.resource}${a.subresource ? `/${a.subresource}` : ""}`) } } };
    }
    return undefined;
  });
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function setup(userProviders: Record<string, unknown> = { enabled: true, allowInsecureTls: true }) {
  const t = await testBroker({
    config: { userProviders: { bundleImage: "registry.internal/bundle:1", networkProfiles: { restricted: { egress: [] }, open: { egress: ["0.0.0.0/0"] } }, ...userProviders } },
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
  });
  closers.push(t.close);
  return { ...t, alice: t.as(TOKENS.alice), bob: t.as(TOKENS.bob) };
}

const input = (extra: Record<string, unknown> = {}) => ({
  name: "team-a",
  kind: "kubernetes",
  apiServer: server,
  namespace: "team-a",
  auth: { method: "token", token: fake.token },
  ...extra,
});

describe("user-defined providers", () => {
  it("stores providers with write-only credentials and lists them beside shared ones", async () => {
    const t = await setup();
    const created = await t.alice<ProviderView>("POST", "/v1/providers", input({ description: "Team A's cluster", storageClass: "fast" }));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "team-a", kind: "kubernetes", scope: "user", authMethod: "token", namespace: "team-a", apiServer: server, storageClass: "fast", environments: 0 });
    expect(JSON.stringify(created.body)).not.toContain(fake.token);
    const raw = await t.broker.store.db.query<{ auth: string }>("select auth from providers");
    expect(raw.rows[0]!.auth).not.toContain(fake.token);

    const again = await t.alice("POST", "/v1/providers", input());
    expect([again.status, again.body.error?.code]).toEqual([409, "conflict"]);
    const listed = await t.alice<Items<ProviderView>>("GET", "/v1/providers");
    expect(listed.body.items.map((p) => `${p.scope}:${p.name}:${p.kind}`)).toEqual(["user:team-a:kubernetes", "shared:local:operator"]);
    expect((await t.bob<Items<ProviderView>>("GET", "/v1/providers")).body.items.map((p) => p.name)).toEqual(["local"]);
    expect((await t.bob("GET", "/v1/providers/team-a")).status).toBe(404);

    const updated = await t.alice<ProviderView>("PUT", "/v1/providers/team-a", { ...input(), name: undefined, auth: undefined, description: "renamed" });
    expect(updated.body).toMatchObject({ description: "renamed", authMethod: "token" });
    expect((await t.alice<ProviderTestResult>("POST", "/v1/providers/team-a:test")).body.ok).toBe(true);

    expect((await t.alice("DELETE", "/v1/providers/team-a")).status).toBe(200);
    expect((await t.alice("GET", "/v1/providers/team-a")).status).toBe(404);
    expect(readAudit(t.dataDir).map((e) => `${e.action}:${e.result}`)).toEqual([
      "providers.create:team-a:ok",
      "providers.create:team-a:conflict",
      "providers.update:team-a:ok",
      "providers.test:team-a:ok",
      "providers.delete:team-a:ok",
    ]);
  });

  it("warns when an image pull secret (for Artifactory's registry) is missing from the namespace", async () => {
    const t = await setup();
    fake.put("/api/v1/namespaces/team-a/secrets/artifactory-pull", { metadata: { name: "artifactory-pull" } } as KubeObject);
    const result = (await t.alice<ProviderTestResult>("POST", "/v1/providers:test", input({ imagePullSecrets: ["artifactory-pull", "missing-pull"] }))).body;
    expect(result.ok).toBe(true);
    expect(result.checks.filter((c) => c.name.startsWith("imagePullSecret:"))).toEqual([
      { name: "imagePullSecret:artifactory-pull", ok: true, message: "image pull secret artifactory-pull exists" },
      { name: "imagePullSecret:missing-pull", ok: false, warning: true, message: "image pull secret missing-pull does not exist in team-a: pulls from a registry that needs it (Artifactory) will fail" },
    ]);
  });

  it("tests reachability, credentials, namespace and namespace-scoped RBAC (a CRD only for disk snapshots), probes, and keeps the last result", async () => {
    const t = await setup();
    await t.alice("POST", "/v1/providers", input());
    const result = await t.alice<ProviderTestResult>("POST", "/v1/providers/team-a:test");
    expect(result.body.ok).toBe(true);
    expect(result.body.checks.map((c) => c.name)).toEqual([
      "reachable",
      "credentials",
      "namespace",
      "rbac:pods",
      "rbac:pods/exec",
      "rbac:persistentvolumeclaims",
      "rbac:secrets",
      "rbac:services",
      "rbac:networkpolicies",
      "rbac:events",
      "rbac:pods/log",
      "rbac:volumesnapshots",
      "rbac:storageclasses",
      "rbac:csidrivers",
      "rbac:volumesnapshotclasses",
    ]);
    // The probe ran with the test: what works for disk snapshots and fork, and why not.
    expect(Object.keys(result.body.probe?.results ?? {}).sort()).toEqual(["fork.volume-clone", "fork.volume-snapshot", "snapshots.disk"]);
    expect(result.body.checks.slice(0, 2).map((c) => c.message)).toEqual(["reached the API server (Kubernetes v1.31.2)", "authenticated as system:serviceaccount:team-a:hangar"]);
    expect((await t.alice<ProviderView>("GET", "/v1/providers/team-a")).body.lastTest).toEqual(result.body);

    const edited = await t.alice<ProviderTestResult>("POST", "/v1/providers/team-a:test", { ...input(), name: undefined, auth: undefined, namespace: "other" });
    expect(edited.body.checks.find((c) => c.name === "namespace")).toMatchObject({ ok: false, message: "namespace other does not exist" });
    expect(edited.body.checks.find((c) => c.name === "credentials")!.ok).toBe(true);
    expect((await t.alice<ProviderView>("GET", "/v1/providers/team-a")).body.lastTest).toEqual(result.body);

    denied = new Set(["list events"]);
    const diagnosticsOnly = (await t.alice<ProviderTestResult>("POST", "/v1/providers/team-a:test")).body;
    expect(diagnosticsOnly.ok).toBe(true);
    expect(diagnosticsOnly.checks.find((c) => c.name === "rbac:events")).toMatchObject({ ok: false, warning: true });

    denied = new Set(["create pods/exec", "delete secrets"]);
    const partial = (await t.alice<ProviderTestResult>("POST", "/v1/providers:test", input({ namespace: "missing" }))).body;
    const failed = Object.fromEntries(partial.checks.filter((c) => !c.ok).map((c) => [c.name, c.message]));
    expect(partial.ok).toBe(false);
    expect(failed).toEqual({
      namespace: "namespace missing does not exist",
      "rbac:secrets": "missing delete on secrets in missing",
      "rbac:pods/exec": "missing create on pods/exec in missing",
    });

    const badToken = (await t.alice<ProviderTestResult>("POST", "/v1/providers:test", input({ auth: { method: "token", token: "wrong" } }))).body;
    expect(badToken.checks.slice(0, 3)).toEqual([
      { name: "reachable", ok: true, message: "reached the API server" },
      { name: "credentials", ok: false, message: "the API server rejected these credentials" },
      { name: "namespace", ok: false, message: "skipped: the credentials were not accepted" },
    ]);
    const unreachable = (await t.alice<ProviderTestResult>("POST", "/v1/providers:test", input({ apiServer: "http://127.0.0.1:1" }))).body;
    expect(unreachable.checks[0]).toMatchObject({ name: "reachable", ok: false, message: expect.stringContaining("unreachable") });
    expect(unreachable.checks.every((c, i) => i === 0 || c.message.startsWith("skipped"))).toBe(true);
  });

  it("creates environments on the user's cluster and routes later verbs there", async () => {
    const t = await setup();
    await t.alice("POST", "/v1/providers", input({ kind: "openshift" }));
    const created = await t.alice<Environment>("POST", "/v1/environments", { provider: "team-a" });
    expect(created.status).toBe(202);
    expect(created.body).toMatchObject({ provider: "team-a", state: "pending" });
    const row = (await t.broker.store.getEnv(created.body.envId))!;
    expect([row.providerScope, row.providerOwner, row.provider]).toEqual(["user", "alice", "team-a"]);

    const pod = fake.objects.get(`/api/v1/namespaces/team-a/pods/hangar-${created.body.envId}`)!.spec as { containers: { image: string; securityContext: Record<string, unknown> }[]; initContainers: { name: string; image: string }[] };
    expect(pod.initContainers.find((c) => c.name === "hangar-bundle")!.image).toBe("registry.internal/bundle:1");
    expect(pod.containers[0]!.securityContext).toMatchObject({ runAsNonRoot: true });
    const policy = fake.objects.get(`/apis/networking.k8s.io/v1/namespaces/team-a/networkpolicies/hangar-${created.body.envId}`)!;
    expect(JSON.stringify(policy.spec)).toContain('"openshift-dns"');
    expect(JSON.stringify(policy.spec)).toContain("5353");

    expect((await t.alice<ProviderView>("GET", "/v1/providers/team-a")).body.environments).toBe(1);
    const busy = await t.alice("DELETE", "/v1/providers/team-a");
    expect([busy.status, busy.body.error?.code]).toEqual([409, "conflict"]);
    const notHers = await t.bob("POST", "/v1/environments", { provider: "team-a" });
    expect([notHers.status, notHers.body.error?.code, notHers.body.error?.path]).toEqual([400, "invalid_spec", "provider"]);

    expect((await t.alice<Environment>("GET", `/v1/environments/${created.body.envId}`)).body.envId).toBe(created.body.envId);
    expect((await t.alice<Environment>("DELETE", `/v1/environments/${created.body.envId}`)).body.state).toBe("deleted");
    expect(fake.objects.has(`/api/v1/namespaces/team-a/pods/hangar-${created.body.envId}`)).toBe(false);
    expect(fake.objects.has(`/api/v1/namespaces/team-a/persistentvolumeclaims/hangar-${created.body.envId}-disk`)).toBe(false);
    expect((await t.alice("DELETE", "/v1/providers/team-a")).status).toBe(200);
  });

  it("shadows a shared provider of the same name for its owner only", async () => {
    const t = await setup();
    await t.alice("POST", "/v1/providers", input({ name: "local" }));
    const scope = async (as: typeof t.alice) => (await t.broker.store.getEnv((await as<Environment>("POST", "/v1/environments", { provider: "local" })).body.envId))!.providerScope;
    expect(await scope(t.alice)).toBe("user");
    expect(await scope(t.bob)).toBe("shared");
  });

  it("accepts kubeconfig text without file references and enforces the broker's TLS rules", async () => {
    const t = await setup({ enabled: true, allowInsecureTls: true });
    const kubeconfig = (user: string) => `
apiVersion: v1
kind: Config
current-context: c
contexts: [{ name: c, context: { cluster: k, user: u } }]
clusters: [{ name: k, cluster: { server: "${server}" } }]
users: [{ name: u, user: ${user} }]
`;
    const ok = await t.alice<ProviderView>("POST", "/v1/providers", input({ apiServer: undefined, auth: { method: "kubeconfig", kubeconfig: kubeconfig(`{ token: ${fake.token} }`) } }));
    expect(ok.body).toMatchObject({ authMethod: "kubeconfig", apiServer: server });
    expect((await t.alice<ProviderTestResult>("POST", "/v1/providers/team-a:test")).body.ok).toBe(true);
    const files = await t.alice("POST", "/v1/providers", input({ name: "files", auth: { method: "kubeconfig", kubeconfig: kubeconfig("{ tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token }") } }));
    expect([files.status, files.body.error?.path]).toEqual([400, "auth.kubeconfig"]);

    const strict = await setup({ enabled: true });
    const http = await strict.alice("POST", "/v1/providers", input());
    expect([http.status, http.body.error?.code, http.body.error?.path]).toEqual([400, "invalid_spec", "apiServer"]);
    const insecure = await strict.alice("POST", "/v1/providers", input({ apiServer: "https://k8s.example", insecureSkipTlsVerify: true }));
    expect([insecure.status, insecure.body.error?.path]).toEqual([400, "insecureSkipTlsVerify"]);

    const off = await setup({ enabled: false });
    const disabled = await off.alice("POST", "/v1/providers", input({ apiServer: "https://k8s.example" }));
    expect([disabled.status, disabled.body.error?.code]).toEqual([403, "forbidden"]);
    expect((await off.alice<Items<ProviderView>>("GET", "/v1/providers")).body.items.map((p) => p.scope)).toEqual(["shared"]);
  });
});

describe("kubeIdentity", () => {
  it("names the namespace and the kube identity a user's cluster errors echo, so their telemetry carries neither", () => {
    const token = `x.${Buffer.from(JSON.stringify({ sub: "system:serviceaccount:ada-team:ada-bot" })).toString("base64url")}.y`;
    expect(kubeIdentity({ owner: "ada", name: "my-cluster", settings: { namespace: "ada-team" } as never, auth: { method: "token", token } as never })).toEqual(
      expect.arrayContaining(["ada", "my-cluster", "ada-team", "ada-bot", "system:serviceaccount:ada-team:ada-bot"]),
    );
    const kubeconfig = "contexts:\n- name: ada-ctx\n  context: { user: ada-lovelace, namespace: ada-team, cluster: lab }\nusers:\n- name: ada-lovelace\n";
    expect(kubeIdentity({ owner: "ada", name: "c", settings: { namespace: "ada-team" } as never, auth: { method: "kubeconfig", kubeconfig } as never })).toEqual(
      expect.arrayContaining(["ada-ctx", "ada-lovelace", "lab"]),
    );
  });
});
