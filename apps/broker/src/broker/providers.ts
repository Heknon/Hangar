import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { IsletError, ProviderInput, ProviderUpdate, type Capabilities, type ProbeResult, type ProviderKindView, type ProviderTestResult, type ProviderView } from "@islet/protocol";
import { parseOrThrow } from "@islet/core";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { addEnvironmentNames, addPersonal, addSecrets, type Logger, silentLogger, withContext } from "@islet/telemetry";
import { kubeClient, type KubeAuth, type KubeClient } from "@islet/provider-kubernetes";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { BUILT_IN_KINDS, checkInput, formValues, mergedAuth, type KindContext, type KindDefinition, type ProviderKindDefinition } from "./provider-kinds.ts";
import type { EnvRow, ProviderAuthRow, ProviderRow, ProviderScope, ProviderSettingsRow, Store } from "./store.ts";
import { assertLeaseHeld } from "./lease.ts";
import { AGENT_KIND } from "./agents.ts";
import type { ProbeKey } from "./probes.ts";
import type { S3StoreOptions } from "./snapshot-store.ts";

export { kubeIdentity } from "./provider-kinds.ts";

/**
 * An edit that would move a kubeconfig provider to another API server (its context now pointing elsewhere, in a
 * pasted kubeconfig) is refused unless the context was chosen in this edit: environments and their disks live there.
 */
function keepsItsCluster(current: Pick<ProviderRow, "settings" | "auth">, next: KindDefinition, typed: Record<string, unknown> | undefined): void {
  const before = current.settings.apiServer;
  if (current.auth.method !== "kubeconfig" || next.auth.method !== "kubeconfig" || !before || next.settings.apiServer === before || typed?.context !== undefined) return;
  throw new IsletError("conflict", `this kubeconfig's context ${String(next.auth.context ?? "")} is ${String(next.settings.apiServer)}, not ${String(before)} as before: choose the context to use explicitly`, { path: "auth.context", retryable: false });
}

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

/** A provider's view; a shared one's has no settings: the operator's config is not the console's business. */
export type ProviderListItem = ProviderView;

/** How long the provider list waits for a provider's placement before listing it without. */
const PLACEMENT_WAIT_MS = 1500;
/** After a provider took longer than that, how long the list does not wait for it again (its answer still lands). */
const PLACEMENT_SLOW_MS = 30_000;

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
  /** Kinds beyond the built-in ones (provider-kinds.ts); one of the same name replaces it. */
  kinds?: readonly ProviderKindDefinition[];
  /** Refuses deleting a provider whose bucket still holds snapshots (stores.ts), and forgets its empty ones. */
  beforeDelete?: (owner: string, name: string) => Promise<void>;
  /** The broker's key for kinds' own secrets (KindContext.secret); absent (tests), one per process. */
  kindKey?: Buffer;
  /** Where a kind's providers log (the broker's own logger, so its redaction covers them). */
  logger?: Logger;
  /** The workload identity issuer, for kinds that sign in to a cloud keyless (KindContext.identity). */
  identity?: { issuer: () => string; token: (subject: string, audience: string) => Promise<string> };
  /** The client for a provider an agent registered (kind `agent`): its calls are queued for the agent (agents.ts). */
  agentClient?: (row: ProviderRow) => ProviderClient;
  /** `agent-only`: provider credentials live on agents alone, so definitions with credentials are refused. */
  custody?: "broker" | "agent-only";
}

/** What a refusal under agent-only custody says, wherever a provider credential was offered. */
export const AGENT_ONLY_CUSTODY = "this control plane keeps no provider credentials (agents.custody: agent-only): run your providers on an agent you start yourself, which holds their credentials. Enroll one with islet agent enroll (or the console's Agents page); see /docs/agent";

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
          onCall?.(label, verb, (performance.now() - started) / 1000, IsletError.wrap(error).code);
          throw error;
        }
      }),
  };
}

/**
 * What identifies the user behind a provider they defined, kept out of telemetry: its owner and name, every
 * value they typed in its form (a namespace, a URL), and what its kind reads from its credentials (a kube
 * identity's names); and its credentials, as secrets.
 */
export function providerIdentity(kind: ProviderKindDefinition | undefined, row: Pick<ProviderRow, "owner" | "name" | "settings" | "auth">): { personal: string[]; secrets: string[] } {
  const typed = formValues(kind, row);
  return { personal: [row.owner, row.name, ...typed.personal, ...(kind?.identity?.(row) ?? [])], secrets: typed.secrets };
}

/**
 * A user-defined provider's client: its calls keep the user's names and its credentials out of telemetry.
 * They are added to the caller's scope, not a scope of the call's own: the error a call throws is logged by
 * its caller (a request's 5xx, recovery, the reaper) after the call has returned, and an inner scope would be
 * gone by then.
 */
function scopedClient(client: ProviderClient, identity: { personal: string[]; secrets: string[] }): ProviderClient {
  return {
    description: client.description,
    call: (verb, request, options) => {
      addPersonal(identity.personal);
      addSecrets(identity.secrets);
      return client.call(verb, request, options);
    },
  };
}

/** Each provider call's label, verb, duration and outcome (`ok` or the error code), for metrics. */
export type OnProviderCall = (provider: string, verb: string, seconds: number, code: string) => void;

/** Shared (operator) providers from broker config, plus the providers users add themselves, of any kind the broker offers. */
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
  readonly #beforeDelete: ((owner: string, name: string) => Promise<void>) | undefined;
  readonly #instances = new Map<string, { updatedAt: string; client: ProviderClient }>();
  readonly #kinds = new Map<string, ProviderKindDefinition>();
  readonly #secret: (purpose: string) => Buffer;
  readonly #logger: Logger;
  readonly #identity: ProvidersOptions["identity"];
  readonly #agentClient: ProvidersOptions["agentClient"];
  readonly #custody: "broker" | "agent-only";
  readonly #capabilities = new WeakMap<ProviderClient, { at: number; value: Promise<Capabilities> }>();
  /** Per provider: the placement it last gave, and until when not to wait for it because it was slow. */
  readonly #placements = new Map<string, { value?: Pick<Capabilities, "placement" | "adoptsEnvId" | "envIds"> | undefined; slowUntil?: number | undefined }>();

  constructor(options: ProvidersOptions) {
    const kindKey = options.kindKey ?? randomBytes(32);
    this.#secret = (purpose) => createHmac("sha256", kindKey).update(purpose).digest();
    this.#logger = options.logger ?? silentLogger;
    this.#identity = options.identity;
    this.#agentClient = options.agentClient;
    this.#custody = options.custody ?? "broker";
    this.#onCall = options.onCall;
    this.#probes = options.probes;
    this.#beforeDelete = options.beforeDelete;
    this.shared = Object.fromEntries(Object.entries(options.shared).map(([name, client]) => [name, labelledClient(client, name, options.onCall)]));
    this.#store = options.store;
    this.#config = options.config;
    this.#audited = options.audited;
    this.#now = options.now;
    this.#kubeClient = options.kubeClient ?? ((auth) => kubeClient(auth));
    for (const kind of [...BUILT_IN_KINDS, ...(options.kinds ?? [])]) this.#kinds.set(kind.view.kind, kind);
    this.#attachGateway = options.attachGateway ?? (async (_user, id) => {
      throw new IsletError("invalid_spec", `no gateway ${id}`, { path: "gateway" });
    });
    const fallback = options.config.defaultProvider;
    if (fallback && !this.shared[fallback]) throw new Error(`defaultProvider ${fallback} is not configured`);
  }

  get #enabled(): boolean {
    return this.#config.userProviders.enabled && this.#custody !== "agent-only";
  }

  /** The user's own provider row when it may be used: an agent's always, one defined in Islet while they are enabled. */
  async #usable(owner: string, name: string): Promise<ProviderRow | undefined> {
    const row = await this.#store.getProvider(owner, name);
    return row && (row.kind === AGENT_KIND || this.#enabled) ? row : undefined;
  }

  /** The shared provider a create that names none uses. */
  get defaultName(): string | undefined {
    return this.#config.defaultProvider ?? Object.keys(this.shared)[0];
  }

  /** The user's own provider of that name first, then a shared one; no name means the default shared provider. */
  async resolve(user: Principal, name: string | undefined): Promise<ResolvedProvider> {
    if (name === undefined) {
      const fallback = this.defaultName;
      if (fallback) return { scope: "shared", owner: "", name: fallback, client: this.shared[fallback]! };
      // No operator provider: the caller's agent provider, when they have exactly one.
      const agents = (await this.#store.listProviders(user.id)).filter((row) => row.kind === AGENT_KIND);
      if (agents.length === 1) return { scope: "user", owner: agents[0]!.owner, name: agents[0]!.name, client: this.#instance(agents[0]!) };
      throw new IsletError("invalid_spec", agents.length ? `no provider given: choose one of your agents' providers (${agents.map((row) => row.name).join(", ")})` : "no provider given and this broker has no shared provider; start an agent with your providers (islet agent enroll)", { path: "provider" });
    }
    const own = await this.#usable(user.id, name);
    if (own) return { scope: "user", owner: own.owner, name, client: this.#instance(own) };
    const shared = this.shared[name];
    if (shared) return { scope: "shared", owner: "", name, client: shared };
    throw new IsletError("invalid_spec", `provider ${name} is not configured`, { path: "provider" });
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
    return !!(await this.#usable(key.owner, key.name));
  }

  async forEnv(row: EnvRow): Promise<ProviderClient> {
    this.scope([row]);
    if (row.providerScope === "shared") {
      const client = this.shared[row.provider];
      if (!client) throw new IsletError("backend_unavailable", `provider ${row.provider} is no longer configured`);
      return this.#guarded(client);
    }
    const own = await this.#usable(row.providerOwner, row.provider);
    if (!own) throw new IsletError("backend_unavailable", `provider ${row.providerOwner}/${row.provider} no longer exists`);
    // Its stored probe results may name its namespace and identity, before any call to it adds them.
    this.#identify(own);
    return this.#guarded(this.#instance(own));
  }

  /** A provider by its key (a stored probe's, a snapshot's environment's), whoever is asking. */
  async forKey(key: ProbeKey): Promise<ProviderClient> {
    if (key.providerScope === "shared") {
      const client = this.shared[key.provider];
      if (!client) throw new IsletError("backend_unavailable", `provider ${key.provider} is no longer configured`);
      return this.#guarded(client);
    }
    addPersonal([key.providerOwner]);
    addPersonal([key.provider], { idShaped: true });
    const own = await this.#usable(key.providerOwner, key.provider);
    if (!own) throw new IsletError("backend_unavailable", `provider ${key.providerOwner}/${key.provider} no longer exists`);
    this.#identify(own);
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
    const own = (await this.#store.listProviders(user.id)).filter((row) => row.kind === AGENT_KIND || this.#enabled);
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
    const own = await this.#usable(user.id, name);
    if (own) return this.#withProbes(this.#view(own, counts.get(`user/${own.owner}/${name}`) ?? 0), userKey(own));
    if (this.shared[name]) return this.#withProbes(this.#sharedView(name, counts.get(`shared//${name}`) ?? 0), sharedKey(name));
    throw new IsletError("not_found", `provider ${name} not found`);
  }

  /**
   * POST /v1/providers/{name}:check: probe a provider again now (`islet provider check`, the console's
   * Re-check), and store what it found. A user's own provider is its owner's to check; a shared one, whose
   * probe makes test objects on the operator's cluster, an admin's.
   */
  async check(user: Principal, name: string): Promise<ProbeResult | undefined> {
    const own = await this.#usable(user.id, name);
    if (own) return this.#probes?.run(userKey(own), this.#instance(own));
    const shared = this.shared[name];
    if (!shared) throw new IsletError("not_found", `provider ${name} not found`);
    if (!user.admin) throw new IsletError("forbidden", `only an admin can check shared provider ${name}; it is checked on its own once a day`);
    return this.#probes?.run(sharedKey(name), shared);
  }

  /** GET /v1/provider-kinds: the kinds a user may add here, each with the form and setup steps that describe it. */
  kinds(user: Principal): ProviderKindView[] {
    return this.#enabled ? [...this.#kinds.values()].map((kind) => kind.viewFor?.(user.id, this.#context) ?? kind.view) : [];
  }

  /**
   * The bucket a user-defined provider keeps its environments' snapshots in, when its kind has one
   * (next.md section 9, snapshot store routing): undefined for a shared provider or a kind without.
   */
  async snapshotBucket(owner: string, name: string): Promise<Omit<S3StoreOptions, "fetch" | "now"> | undefined> {
    const row = this.#enabled ? await this.#store.getProvider(owner, name) : undefined;
    if (!row || row.kind === AGENT_KIND) return undefined;
    this.#identify(row);
    return this.#kinds.get(row.kind)?.snapshotBucket?.(row, this.#context);
  }

  async create(user: Principal, body: unknown): Promise<ProviderListItem> {
    const input = parseOrThrow(ProviderInput, body, "provider");
    return this.#audited(user.id, `providers.create:${input.name}`, async () => {
      this.#requireEnabled();
      const definition = this.#definition(input, input.auth as ProviderAuthRow | undefined, user.id);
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
      const definition = this.#definition(input, mergedAuth(input.auth, current.auth), user.id);
      keepsItsCluster(current, definition, input.auth);
      if (input.gateway && input.gateway !== current.settings.gateway) await this.#attachGateway(user, input.gateway);
      const row = await this.#store.updateProvider({ owner: user.id, name, description: input.description, ...definition });
      if (!row) throw new IsletError("not_found", `provider ${name} not found`);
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
      if (live > 0) throw new IsletError("conflict", `provider ${name} still has ${live} environment${live === 1 ? "" : "s"}; delete them first`, { retryable: false });
      await this.#beforeDelete?.(user.id, name);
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
        const definition = this.#definition(input, mergedAuth(input.auth, row.auth), user.id);
        keepsItsCluster(row, definition, input.auth);
        const unsaved = { ...row, ...definition, updatedAt: `unsaved:${Date.now()}` };
        return this.#withProbe(await this.#test(unsaved), undefined, () => this.#instance(unsaved, { cache: false }));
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
    const definition = this.#definition(input, input.auth as ProviderAuthRow | undefined, user.id);
    const unsaved: ProviderRow = { owner: user.id, name: input.name, ...definition, description: undefined, lastTest: undefined, createdAt: "", updatedAt: `unsaved:${Date.now()}` };
    return this.#withProbe(await this.#test(unsaved), undefined, () => this.#instance(unsaved, { cache: false }));
  }

  /** A passing connection test, with what the probe finds: the wizard's capability table, before anyone commits. */
  async #withProbe(result: ProviderTestResult, key: ProbeKey | undefined, client: () => ProviderClient): Promise<ProviderTestResult> {
    if (!result.ok || !this.#probes) return result;
    const probe = await this.#probes.run(key, client()).catch(() => undefined);
    return probe ? { ...result, probe } : result;
  }

  #requireEnabled(): void {
    if (this.#custody === "agent-only") throw new IsletError("policy_denied", AGENT_ONLY_CUSTODY);
    if (!this.#enabled) throw new IsletError("forbidden", "user-defined providers are disabled on this broker");
  }

  async #own(user: Principal, name: string): Promise<ProviderRow> {
    const row = await this.#usable(user.id, name);
    if (!row) throw new IsletError("not_found", `provider ${name} not found`);
    return row;
  }

  /** What the broker gives a kind: its config, its clock, the cluster client, and the egress environments need. */
  get #context(): KindContext {
    const config = this.#config;
    return {
      config,
      now: this.#now,
      kubeClient: this.#kubeClient,
      brokerEgress: () => [...ipEgress(config.environmentBrokerUrl ?? config.publicUrl), ...(config.telemetry.environmentEndpoint ? ipEgress(config.telemetry.environmentEndpoint) : [])],
      secret: this.#secret,
      logger: this.#logger,
      identity: {
        issuer: this.#identity?.issuer() ?? config.identityIssuer ?? config.publicUrl,
        token: (subject, audience) => {
          if (!this.#identity) throw new IsletError("backend_unavailable", "this broker has no identity issuer");
          return this.#identity.token(subject, audience);
        },
      },
    };
  }

  #kind(name: string): ProviderKindDefinition {
    if (name === AGENT_KIND) throw new IsletError("invalid_spec", "an agent's providers are registered by the agent itself (its agent.yaml), not defined here", { path: "kind" });
    const kind = this.#kinds.get(name);
    if (!kind) throw new IsletError("invalid_spec", `this broker has no provider kind ${name}; it offers ${[...this.#kinds.keys()].join(", ")}`, { path: "kind" });
    return kind;
  }

  /** Adds what names the user behind a provider, and its credentials, to the caller's telemetry scope. */
  #identify(row: Pick<ProviderRow, "owner" | "name" | "kind" | "settings" | "auth">): void {
    const identity = providerIdentity(this.#kinds.get(row.kind), row);
    addPersonal(identity.personal);
    addSecrets(identity.secrets);
  }

  #test(row: ProviderRow): Promise<ProviderTestResult> {
    // In the caller's scope, like every user-provider call: whatever logs this test's failure still has them.
    this.#identify(row);
    return this.#kind(row.kind).test(row, this.#context);
  }

  /**
   * Validates input against its kind's fields (checkInput), then its kind and what this broker allows, and returns
   * what is stored. `auth` is what will be stored: the input's, or on an edit, the stored ones under it (mergedAuth).
   */
  #definition(input: Record<string, unknown>, auth: ProviderAuthRow | undefined, owner: string): KindDefinition {
    const { name: _name, kind: kindName, description: _description, gateway, auth: typed, ...rest } = input as Record<string, unknown> & { kind: string; gateway?: string };
    const kind = this.#kind(kindName);
    // What the user typed is kept out of telemetry before anything (a refusal's log, a define that throws) can name
    // it: every credential, however nested, as a secret; every other value they typed as personal.
    const values = formValues(kind, { settings: rest, auth: { ...(auth ?? {}), ...((typed as ProviderAuthRow | undefined) ?? {}) } });
    addSecrets(values.secrets);
    addPersonal(values.personal);
    // A value for a field that does not apply (`when`) is checked, then dropped: define never sees it.
    const checked = checkInput(kind.view, rest, auth, typed as Record<string, unknown> | undefined);
    const { settings, auth: stored } = kind.define(checked.settings, checked.auth as ProviderAuthRow | undefined, this.#context, owner);
    return { kind: kindName, settings: { ...(gateway ? { gateway } : {}), ...settings }, auth: stored };
  }

  #instance(row: ProviderRow, options: { cache?: boolean } = {}): ProviderClient {
    const key = `${row.owner}\0${row.name}`;
    const cached = options.cache === false ? undefined : this.#instances.get(key);
    if (cached?.updatedAt === row.updatedAt) return cached.client;
    if (row.kind === AGENT_KIND) {
      if (!this.#agentClient) throw new IsletError("backend_unavailable", `provider ${row.name} runs on an agent, and this broker does not take agents`);
      const client = labelledClient(this.#agentClient(row), "user:agent", this.#onCall);
      const scoped = scopedClient(client, { personal: [row.owner, row.name], secrets: [] });
      if (options.cache !== false) this.#instances.set(key, { updatedAt: row.updatedAt, client: scoped });
      return scoped;
    }
    const kind = this.#kind(row.kind);
    const provider = kind.provider(row, this.#context);
    const client = scopedClient(labelledClient(inProcessClient(provider), `user:${row.kind}`, this.#onCall), providerIdentity(kind, row));
    if (options.cache !== false) this.#instances.set(key, { updatedAt: row.updatedAt, client });
    return client;
  }

  #view(row: ProviderRow, environments: number): ProviderListItem {
    if (row.kind === AGENT_KIND) {
      const { capabilities: _, ...settings } = row.settings;
      return { ...settings, name: row.name, kind: AGENT_KIND, ...(row.description ? { description: row.description } : {}), scope: "user", createdAt: row.createdAt, updatedAt: row.updatedAt, environments } as ProviderListItem;
    }
    // Settings show; credentials never do, beyond how the provider signs in.
    return {
      ...row.settings,
      name: row.name,
      kind: row.kind,
      ...(row.description ? { description: row.description } : {}),
      scope: "user",
      ...(typeof row.auth.method === "string" ? { authMethod: row.auth.method } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      environments,
      ...(row.lastTest ? { lastTest: row.lastTest } : {}),
    } as ProviderListItem;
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
