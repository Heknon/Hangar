import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { parse as parseYaml } from "yaml";
import { HangarError, ProviderInput, ProviderUpdate, type Capabilities, type ClusterAuth, type ProbeResult, type ProviderTestResult, type ProviderView } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { inProcessClient, type ProviderClient } from "@hangar/provider-kit";
import { addEnvironmentNames, addPersonal, addSecrets, withContext } from "@hangar/telemetry";
import { kubeAuthFromValues, kubeClient, kubernetesProvider, OPENSHIFT_DEFAULTS, type KubeAuth, type KubeClient } from "@hangar/provider-kubernetes";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { testCluster } from "./provider-test.ts";
import type { EnvRow, ProviderRow, ProviderScope, ProviderSettingsRow, Store } from "./store.ts";
import { assertLeaseHeld } from "./lease.ts";
import type { ProbeKey } from "./probes.ts";

/** What the provider list needs of probing (next.md section 6): stored results to show, and a probe to run on save and test. */
export interface ProviderProbes {
  list(key: ProbeKey): Promise<ProbeResult[]>;
  /** Probes and stores the result; without a key (a definition not saved yet), probes and stores nothing. */
  run(key: ProbeKey | undefined, client: ProviderClient): Promise<ProbeResult | undefined>;
  forget(key: ProbeKey): Promise<void>;
}

export interface ResolvedProvider {
  scope: ProviderScope;
  /** Owner of a user-defined provider; empty for shared ones. */
  owner: string;
  name: string;
  client: ProviderClient;
}

/** A shared provider's view: the operator's config is not the console's business, so cluster settings are absent. */
export type ProviderListItem = Omit<ProviderView, "namespace"> & { namespace?: string };

/** How long the provider list waits for a provider's placement before listing it without. */
const PLACEMENT_WAIT_MS = 1500;
/** After a provider took longer than that, how long the list does not wait for it again (its answer still lands). */
const PLACEMENT_SLOW_MS = 30_000;

type Definition = Pick<ProviderRow, "kind" | "settings" | "auth">;

export interface ProvidersOptions {
  store: Store;
  config: BrokerConfig;
  shared: Record<string, ProviderClient>;
  audited: Audited;
  now: () => number;
  /** Builds the API client for a cluster; tests substitute one. */
  kubeClient?: (auth: KubeAuth) => KubeClient;
  onCall?: OnProviderCall;
  probes?: ProviderProbes;
  /** Refuses a gateway the user may not attach (not theirs, nor an org's they are in). */
  attachGateway?: (user: Principal, id: string) => Promise<void>;
}

const CAPABILITIES_TTL_MS = 60_000;

/**
 * A client whose calls carry the provider in the logging context and on spans: a shared provider's
 * name (the operator chose it), or `user:<kind>` for one a user defined and named.
 */
export function labelledClient(client: ProviderClient, label: string, onCall?: OnProviderCall): ProviderClient {
  return {
    description: client.description,
    call: (verb, request, options) =>
      withContext({ provider: label }, async () => {
        const started = performance.now();
        try {
          const out = await client.call(verb, request, options);
          onCall?.(label, verb, (performance.now() - started) / 1000, "ok");
          return out;
        } catch (error) {
          onCall?.(label, verb, (performance.now() - started) / 1000, HangarError.wrap(error).code);
          throw error;
        }
      }),
  };
}

/**
 * What names the user behind a user-defined cluster: its namespace, the provider's name and owner, and
 * the kube identity (kubeconfig context and user names, a client certificate's subject, a service
 * account token's subject). Kubernetes errors echo these (`namespaces "x" is forbidden: User "…"`).
 */
export function kubeIdentity(row: Pick<ProviderRow, "owner" | "name" | "settings" | "auth">): string[] {
  const names: unknown[] = [row.owner, row.name, row.settings.namespace];
  const auth = row.auth as { method: string; kubeconfig?: string; context?: string; token?: string; certificate?: string };
  if (auth.kubeconfig) {
    try {
      const config = parseYaml(auth.kubeconfig) as { contexts?: { name?: string; context?: { user?: string; namespace?: string; cluster?: string } }[]; users?: { name?: string }[] };
      for (const context of config?.contexts ?? []) names.push(context.name, context.context?.user, context.context?.namespace, context.context?.cluster);
      for (const user of config?.users ?? []) names.push(user.name);
    } catch {
      // A kubeconfig that does not parse names nobody.
    }
    names.push(auth.context);
  }
  if (auth.certificate) {
    try {
      const subject = new X509Certificate(auth.certificate).subject;
      for (const match of subject.matchAll(/(?:^|\n)(?:CN|O|OU)=([^\n]+)/g)) names.push(match[1], ...match[1]!.split(":"));
    } catch {
      // Not a certificate we can read.
    }
  }
  const payload = auth.token?.split(".")[1];
  if (payload) {
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: string };
      if (typeof claims.sub === "string") names.push(claims.sub, ...claims.sub.split(":"));
    } catch {
      // An opaque token has no subject to read.
    }
  }
  return names.filter((name): name is string => typeof name === "string" && !/^(system|serviceaccount|default)$/.test(name));
}

/**
 * A user-defined cluster's client: its calls keep the user's namespace and identity, and its
 * credentials, out of telemetry. They are added to the caller's scope, not a scope of the call's own:
 * the error a call throws is logged by its caller (a request's 5xx, recovery, the reaper) after the
 * call has returned, and an inner scope would be gone by then.
 */
function scopedClient(client: ProviderClient, row: ProviderRow): ProviderClient {
  const names = kubeIdentity(row);
  const auth = row.auth as { token?: string; key?: string; kubeconfig?: string };
  return {
    description: client.description,
    call: (verb, request, options) => {
      addPersonal(names);
      addSecrets([auth.token, auth.key]);
      return client.call(verb, request, options);
    },
  };
}

/** Each provider call's label, verb, duration and outcome (`ok` or the error code), for metrics. */
export type OnProviderCall = (provider: string, verb: string, seconds: number, code: string) => void;

/** Shared (operator) providers from broker config, plus the Kubernetes and OpenShift clusters users add themselves. */
export class Providers {
  readonly shared: Record<string, ProviderClient>;
  readonly #store: Store;
  readonly #config: BrokerConfig;
  readonly #audited: Audited;
  readonly #now: () => number;
  readonly #kubeClient: (auth: KubeAuth) => KubeClient;
  readonly #onCall: OnProviderCall | undefined;
  readonly #probes: ProviderProbes | undefined;
  readonly #attachGateway: (user: Principal, id: string) => Promise<void>;
  readonly #instances = new Map<string, { updatedAt: string; client: ProviderClient }>();
  readonly #capabilities = new WeakMap<ProviderClient, { at: number; value: Promise<Capabilities> }>();
  /** Per provider: the placement it last gave, and until when not to wait for it because it was slow. */
  readonly #placements = new Map<string, { value?: Pick<Capabilities, "placement" | "adoptsEnvId" | "envIds"> | undefined; slowUntil?: number | undefined }>();

  constructor(options: ProvidersOptions) {
    this.#onCall = options.onCall;
    this.#probes = options.probes;
    this.shared = Object.fromEntries(Object.entries(options.shared).map(([name, client]) => [name, labelledClient(client, name, options.onCall)]));
    this.#store = options.store;
    this.#config = options.config;
    this.#audited = options.audited;
    this.#now = options.now;
    this.#kubeClient = options.kubeClient ?? ((auth) => kubeClient(auth));
    this.#attachGateway = options.attachGateway ?? (async (_user, id) => {
      throw new HangarError("invalid_spec", `no gateway ${id}`, { path: "gateway" });
    });
    const fallback = options.config.defaultProvider;
    if (fallback && !this.shared[fallback]) throw new Error(`defaultProvider ${fallback} is not configured`);
  }

  get #enabled(): boolean {
    return this.#config.userProviders.enabled;
  }

  /** The shared provider a create that names none uses. */
  get defaultName(): string | undefined {
    return this.#config.defaultProvider ?? Object.keys(this.shared)[0];
  }

  /** The user's own provider of that name first, then a shared one; no name means the default shared provider. */
  async resolve(user: Principal, name: string | undefined): Promise<ResolvedProvider> {
    if (name === undefined) {
      const fallback = this.defaultName;
      if (!fallback) throw new HangarError("invalid_spec", "no provider given and this broker has no shared provider", { path: "provider" });
      return { scope: "shared", owner: "", name: fallback, client: this.shared[fallback]! };
    }
    const own = this.#enabled ? await this.#store.getProvider(user.id, name) : undefined;
    if (own) return { scope: "user", owner: own.owner, name, client: this.#instance(own) };
    const shared = this.shared[name];
    if (shared) return { scope: "shared", owner: "", name, client: shared };
    throw new HangarError("invalid_spec", `provider ${name} is not configured`, { path: "provider" });
  }

  /** The provider an environment was created on, whoever is asking. */
  /**
   * Whatever a provider says about these environments stays clear of their owners' names in telemetry: the
   * owner, the name and the names it had, labels, and a user-defined provider's name (the user's choice; a
   * shared one's is the operator's). One call for many rows (a list) registers them all at once.
   */
  scope(rows: readonly EnvRow[]): void {
    addPersonal(rows.flatMap((row) => [row.owner, row.name, ...(row.formerNames ?? []), row.providerOwner, ...Object.values(row.labels)]));
    // A user provider's name, even one named like an id before that was refused.
    addPersonal(rows.flatMap((row) => (row.providerScope === "user" ? [row.provider] : [])), { idShaped: true });
    addEnvironmentNames(rows.flatMap((row) => [row.name, ...(row.formerNames ?? [])]));
  }

  /** Whether a provider is still configured (a shared one in the config, a user's own still saved): one that is not never comes back by itself. */
  async configured(key: { scope: "shared" | "user"; owner: string; name: string }): Promise<boolean> {
    if (key.scope === "shared") return !!this.shared[key.name];
    return this.#enabled && !!(await this.#store.getProvider(key.owner, key.name));
  }

  async forEnv(row: EnvRow): Promise<ProviderClient> {
    this.scope([row]);
    if (row.providerScope === "shared") {
      const client = this.shared[row.provider];
      if (!client) throw new HangarError("backend_unavailable", `provider ${row.provider} is no longer configured`);
      return this.#guarded(client);
    }
    const own = this.#enabled ? await this.#store.getProvider(row.providerOwner, row.provider) : undefined;
    if (!own) throw new HangarError("backend_unavailable", `provider ${row.providerOwner}/${row.provider} no longer exists`);
    // Its stored probe results may name its namespace and identity, before any call to it adds them.
    addPersonal(kubeIdentity(own));
    return this.#guarded(this.#instance(own));
  }

  /** A provider by its key (a stored probe's, a snapshot's environment's), whoever is asking. */
  async forKey(key: ProbeKey): Promise<ProviderClient> {
    if (key.providerScope === "shared") {
      const client = this.shared[key.provider];
      if (!client) throw new HangarError("backend_unavailable", `provider ${key.provider} is no longer configured`);
      return this.#guarded(client);
    }
    addPersonal([key.providerOwner]);
    addPersonal([key.provider], { idShaped: true });
    const own = this.#enabled ? await this.#store.getProvider(key.providerOwner, key.provider) : undefined;
    if (!own) throw new HangarError("backend_unavailable", `provider ${key.providerOwner}/${key.provider} no longer exists`);
    addPersonal(kubeIdentity(own));
    return this.#guarded(this.#instance(own));
  }

  /** Probes a provider in the background (on save, or after its config changed); a failure is stored as its result. */
  #probeSoon(key: ProbeKey, client: ProviderClient): void {
    void this.#probes?.run(key, client).catch(() => undefined);
  }

  /** The probe results stored for a provider, for its view. */
  async #withProbes(view: ProviderListItem, key: ProbeKey): Promise<ProviderListItem> {
    const found = await this.#probes?.list(key).catch(() => undefined);
    return found?.length ? { ...view, probes: found.map(({ checkedAt, scope, results }) => ({ checkedAt, scope, results })) } : view;
  }

  /** Per client, one that first checks the calling work still holds its lifecycle lease (one per client, so caches keyed by client hold). */
  readonly #guards = new WeakMap<ProviderClient, ProviderClient>();
  #guarded(client: ProviderClient): ProviderClient {
    let guarded = this.#guards.get(client);
    if (!guarded) {
      guarded = {
        description: client.description,
        call: ((verb, request, options) => {
          const envId = (request as { envId?: unknown } | undefined)?.envId;
          assertLeaseHeld(typeof envId === "string" ? envId : undefined);
          return client.call(verb, request, options);
        }) as ProviderClient["call"],
      };
      this.#guards.set(client, guarded);
    }
    return guarded;
  }

  /** The provider's capabilities, cached briefly: the builder previews on every edit, and every view shows its pause levels. */
  capabilities(client: ProviderClient): Promise<Capabilities> {
    const cached = this.#capabilities.get(client);
    if (cached && this.#now() - cached.at < CAPABILITIES_TTL_MS) return cached.value;
    const value = client.call("capabilities", {});
    value.catch(() => this.#capabilities.delete(client));
    this.#capabilities.set(client, { at: this.#now(), value });
    return value;
  }

  /** Top-level fields the provider supports. */
  async supportedFields(client: ProviderClient): Promise<string[]> {
    return (await this.capabilities(client)).supportedFields;
  }

  async list(user: Principal): Promise<ProviderListItem[]> {
    const counts = await this.#store.envCountsByProvider(user.id);
    const own = this.#enabled ? await this.#store.listProviders(user.id) : [];
    return Promise.all([
      ...own.map(async (row) => this.#withProbes(await this.#placed(this.#view(row, counts.get(`user/${row.owner}/${row.name}`) ?? 0), `user/${row.owner}/${row.name}`, () => this.#instance(row)), userKey(row))),
      ...Object.keys(this.shared).map(async (name) => this.#withProbes(await this.#placed(this.#sharedView(name, counts.get(`shared//${name}`) ?? 0), `shared//${name}`, () => this.shared[name]!), sharedKey(name))),
    ]);
  }

  /**
   * A provider's view with where it can run environments, from its (cached) capabilities, so a form can say
   * so without waiting for a spec check. One that takes longer than PLACEMENT_WAIT_MS is listed with what it
   * last said (or nothing), and not waited for again for PLACEMENT_SLOW_MS; its answer, when it comes, is
   * kept for the next list, so a hanging provider costs the wait once, not every time.
   */
  async #placed(view: ProviderListItem, key: string, client: () => ProviderClient): Promise<ProviderListItem> {
    const known = this.#placements.get(key) ?? {};
    this.#placements.set(key, known);
    const placed = (said: Pick<Capabilities, "placement" | "adoptsEnvId" | "envIds"> | undefined) =>
      said ? { ...view, placement: said.placement, ...(said.adoptsEnvId !== undefined ? { adoptsEnvId: said.adoptsEnvId } : {}), ...(said.envIds ? { envIds: said.envIds } : {}) } : view;
    const asked = Promise.resolve()
      .then(() => this.capabilities(client()))
      .then(
        (capabilities) => {
          known.value = { placement: capabilities.placement, ...(capabilities.adoptsEnvId !== undefined ? { adoptsEnvId: capabilities.adoptsEnvId } : {}), ...(capabilities.envIds ? { envIds: capabilities.envIds } : {}) };
          known.slowUntil = undefined;
          return known.value;
        },
        () => known.value,
      );
    if (known.slowUntil !== undefined && this.#now() < known.slowUntil) return placed(known.value);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), PLACEMENT_WAIT_MS)));
    const answer = await Promise.race([asked, late]);
    clearTimeout(timer);
    if (answer === "late") {
      known.slowUntil = this.#now() + PLACEMENT_SLOW_MS;
      return placed(known.value);
    }
    return placed(answer);
  }

  async get(user: Principal, name: string): Promise<ProviderListItem> {
    const counts = await this.#store.envCountsByProvider(user.id);
    const own = this.#enabled ? await this.#store.getProvider(user.id, name) : undefined;
    if (own) return this.#withProbes(this.#view(own, counts.get(`user/${own.owner}/${name}`) ?? 0), userKey(own));
    if (this.shared[name]) return this.#withProbes(this.#sharedView(name, counts.get(`shared//${name}`) ?? 0), sharedKey(name));
    throw new HangarError("not_found", `provider ${name} not found`);
  }

  /**
   * POST /v1/providers/{name}:check: probe a provider again now (`hangar provider check`, the console's
   * Re-check), and store what it found. A user's own provider is its owner's to check; a shared one, whose
   * probe makes test objects on the operator's cluster, an admin's.
   */
  async check(user: Principal, name: string): Promise<ProbeResult | undefined> {
    const own = this.#enabled ? await this.#store.getProvider(user.id, name) : undefined;
    if (own) return this.#probes?.run(userKey(own), this.#instance(own));
    const shared = this.shared[name];
    if (!shared) throw new HangarError("not_found", `provider ${name} not found`);
    if (!user.admin) throw new HangarError("forbidden", `only an admin can check shared provider ${name}; it is checked on its own once a day`);
    return this.#probes?.run(sharedKey(name), shared);
  }

  async create(user: Principal, body: unknown): Promise<ProviderListItem> {
    const input = parseOrThrow(ProviderInput, body, "provider");
    return this.#audited(user.id, `providers.create:${input.name}`, async () => {
      this.#requireEnabled();
      const definition = this.#definition(input, input.auth);
      if (input.gateway) await this.#attachGateway(user, input.gateway);
      const row = await this.#store.insertProvider({ owner: user.id, name: input.name, description: input.description, ...definition });
      // Probed on save, so its page shows what works before anyone forks on it.
      this.#probeSoon(userKey(row), this.#instance(row));
      return this.#view(row, 0);
    });
  }

  async update(user: Principal, name: string, body: unknown): Promise<ProviderListItem> {
    return this.#audited(user.id, `providers.update:${name}`, async () => {
      this.#requireEnabled();
      const input = parseOrThrow(ProviderUpdate, body, "provider");
      const current = await this.#own(user, name);
      const definition = this.#definition(input, input.auth ?? current.auth);
      if (input.gateway && input.gateway !== current.settings.gateway) await this.#attachGateway(user, input.gateway);
      const row = await this.#store.updateProvider({ owner: user.id, name, description: input.description, ...definition });
      if (!row) throw new HangarError("not_found", `provider ${name} not found`);
      // Its config or credentials changed: what was found before no longer holds, nor what it could not price.
      await this.#probes?.forget(userKey(row));
      await this.#store.forgetUnpriced("user", user.id, name);
      this.#probeSoon(userKey(row), this.#instance(row));
      return this.#view(row, await this.#store.liveEnvsOnUserProvider(user.id, name));
    });
  }

  async delete(user: Principal, name: string): Promise<void> {
    await this.#audited(user.id, `providers.delete:${name}`, async () => {
      await this.#own(user, name);
      const live = await this.#store.liveEnvsOnUserProvider(user.id, name);
      if (live > 0) throw new HangarError("conflict", `provider ${name} still has ${live} environment${live === 1 ? "" : "s"}; delete them first`, { retryable: false });
      await this.#store.deleteProvider(user.id, name);
      await this.#probes?.forget({ providerScope: "user", providerOwner: user.id, provider: name });
      this.#instances.delete(`${user.id}\0${name}`);
    });
  }

  /**
   * Tests a saved provider and stores the result. A non-empty body (a ProviderUpdate) tests unsaved
   * edits instead, with the stored credential when it has no `auth`; that result is not stored.
   */
  async test(user: Principal, name: string, body: unknown = {}): Promise<ProviderTestResult> {
    return this.#audited(user.id, `providers.test:${name}`, async () => {
      this.#requireEnabled();
      const row = await this.#own(user, name);
      const edits = body !== null && typeof body === "object" && Object.keys(body).length > 0;
      if (edits) {
        const input = parseOrThrow(ProviderUpdate, body, "provider");
        const definition = this.#definition(input, input.auth ?? row.auth);
        return this.#withProbe(await this.#test(definition), undefined, () => this.#instance({ ...row, ...definition, updatedAt: `unsaved:${Date.now()}` }));
      }
      const result = await this.#withProbe(await this.#test(row), userKey(row), () => this.#instance(row));
      await this.#store.setProviderTest(user.id, name, result);
      return result;
    });
  }

  /** Tests a provider definition before it is saved. */
  async testInput(user: Principal, body: unknown): Promise<ProviderTestResult> {
    this.#requireEnabled();
    const input = parseOrThrow(ProviderInput, body, "provider");
    const definition = this.#definition(input, input.auth);
    const unsaved: ProviderRow = { owner: user.id, name: input.name, ...definition, createdAt: "", updatedAt: `unsaved:${Date.now()}` } as ProviderRow;
    return this.#withProbe(await this.#test(definition), undefined, () => this.#instance(unsaved, { cache: false }));
  }

  /** A passing connection test, with what the probe finds: the wizard's capability table, before anyone commits. */
  async #withProbe(result: ProviderTestResult, key: ProbeKey | undefined, client: () => ProviderClient): Promise<ProviderTestResult> {
    if (!result.ok || !this.#probes) return result;
    const probe = await this.#probes.run(key, client()).catch(() => undefined);
    return probe ? { ...result, probe } : result;
  }

  #requireEnabled(): void {
    if (!this.#enabled) throw new HangarError("forbidden", "user-defined providers are disabled on this broker");
  }

  async #own(user: Principal, name: string): Promise<ProviderRow> {
    const row = this.#enabled ? await this.#store.getProvider(user.id, name) : undefined;
    if (!row) throw new HangarError("not_found", `provider ${name} not found`);
    return row;
  }

  #test(definition: Definition): Promise<ProviderTestResult> {
    // In the caller's scope, like every user-cluster call: whatever logs this test's failure still has them.
    addPersonal(kubeIdentity({ owner: "", name: "", ...definition }));
    addSecrets([(definition.auth as { token?: string }).token, (definition.auth as { key?: string }).key]);
    return testCluster(this.#kubeClient(this.#auth(definition)), definition.settings.namespace, this.#now, definition.settings.imagePullSecrets);
  }

  /** Validates input against what this broker allows and returns what is stored. */
  #definition(input: ReturnType<typeof ProviderUpdate.parse>, auth: ClusterAuth): Definition {
    const { allowInsecureTls } = this.#config.userProviders;
    if (input.insecureSkipTlsVerify && !allowInsecureTls) {
      throw new HangarError("invalid_spec", "this broker does not allow skipping TLS verification", { path: "insecureSkipTlsVerify" });
    }
    const settings: ProviderSettingsRow = {
      ...(input.gateway ? { gateway: input.gateway } : {}),
      namespace: input.namespace,
      insecureSkipTlsVerify: input.insecureSkipTlsVerify,
      imagePullSecrets: input.imagePullSecrets,
      ...(input.apiServer ? { apiServer: input.apiServer.replace(/\/$/, "") } : {}),
      ...(input.caCertificate ? { caCertificate: input.caCertificate } : {}),
      ...(input.bundleImage ? { bundleImage: input.bundleImage } : {}),
      ...(input.storageClass ? { storageClass: input.storageClass } : {}),
      ...(input.runtimeClassName ? { runtimeClassName: input.runtimeClassName } : {}),
    };
    let resolved: KubeAuth;
    try {
      resolved = this.#auth({ kind: input.kind, settings, auth });
    } catch (error) {
      if (!(error instanceof HangarError)) throw error;
      const path = auth.method === "kubeconfig" ? "auth.kubeconfig" : (error.path ?? "auth");
      throw new HangarError("invalid_spec", error.message, { path });
    }
    let url: URL;
    try {
      url = new URL(resolved.server);
    } catch {
      throw new HangarError("invalid_spec", `${resolved.server} is not a URL`, { path: auth.method === "kubeconfig" ? "auth.kubeconfig" : "apiServer" });
    }
    if (url.protocol !== "https:" && !(allowInsecureTls && url.protocol === "http:")) {
      throw new HangarError("invalid_spec", "the API server must be an https:// URL", { path: auth.method === "kubeconfig" ? "auth.kubeconfig" : "apiServer" });
    }
    if (resolved.insecureSkipTlsVerify && !allowInsecureTls) {
      throw new HangarError("invalid_spec", "this broker does not allow skipping TLS verification", { path: "auth.kubeconfig" });
    }
    if (auth.method === "kubeconfig") settings.apiServer = resolved.server;
    return { kind: input.kind, settings, auth };
  }

  #auth({ settings, auth }: Definition): KubeAuth {
    return kubeAuthFromValues({
      ...(auth.method === "kubeconfig" ? { kubeconfig: auth.kubeconfig, context: auth.context } : { server: settings.apiServer }),
      ca: settings.caCertificate,
      insecureSkipTlsVerify: settings.insecureSkipTlsVerify,
      ...(auth.method === "token" ? { token: auth.token } : {}),
      ...(auth.method === "clientCertificate" ? { certificate: auth.certificate, key: auth.key } : {}),
    });
  }

  #instance(row: ProviderRow, options: { cache?: boolean } = {}): ProviderClient {
    const key = `${row.owner}\0${row.name}`;
    const cached = options.cache === false ? undefined : this.#instances.get(key);
    if (cached?.updatedAt === row.updatedAt) return cached.client;
    const { settings } = row;
    const up = this.#config.userProviders;
    const provider = kubernetesProvider({
      config: {
        namespace: settings.namespace,
        bundleImage: settings.bundleImage ?? up.bundleImage,
        imagePullSecrets: settings.imagePullSecrets,
        gateway: up.gateway,
        networkProfiles: up.networkProfiles,
        // Environments reach the broker and, when set, the OTLP endpoint they send bootstrap traces to.
        brokerEgress: [...up.brokerEgress, ...ipEgress(this.#config.environmentBrokerUrl ?? this.#config.publicUrl), ...(this.#config.telemetry.environmentEndpoint ? ipEgress(this.#config.telemetry.environmentEndpoint) : [])],
        ...(settings.storageClass ? { storageClass: settings.storageClass } : {}),
        ...(settings.runtimeClassName ? { isolation: "sandboxed", runtimeClassName: settings.runtimeClassName } : {}),
        ...(row.kind === "openshift" ? OPENSHIFT_DEFAULTS : {}),
      },
      client: this.#kubeClient(this.#auth(row)),
    });
    const client = scopedClient(labelledClient(inProcessClient(provider), `user:${row.kind}`, this.#onCall), row);
    if (options.cache !== false) this.#instances.set(key, { updatedAt: row.updatedAt, client });
    return client;
  }

  #view(row: ProviderRow, environments: number): ProviderListItem {
    return {
      ...row.settings,
      name: row.name,
      kind: row.kind,
      ...(row.description ? { description: row.description } : {}),
      scope: "user",
      authMethod: row.auth.method,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      environments,
      ...(row.lastTest ? { lastTest: row.lastTest } : {}),
    };
  }

  #sharedView(name: string, environments: number): ProviderListItem {
    return { name, kind: "operator", scope: "shared", insecureSkipTlsVerify: false, imagePullSecrets: [], environments };
  }
}

const userKey = (row: Pick<ProviderRow, "owner" | "name">): ProbeKey => ({ providerScope: "user", providerOwner: row.owner, provider: row.name });
const sharedKey = (name: string): ProbeKey => ({ providerScope: "shared", providerOwner: "", provider: name });

/** An IP-literal broker URL needs no operator CIDR: environments may always reach it. */
export function ipEgress(url: string): { cidr: string; ports: number[] }[] {
  const { hostname, port, protocol } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, "");
  const version = isIP(host);
  if (!version) return [];
  return [{ cidr: `${host}/${version === 4 ? 32 : 128}`, ports: [Number(port || (protocol === "https:" ? 443 : 80))] }];
}
