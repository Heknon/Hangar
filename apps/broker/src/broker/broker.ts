import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  CreateEnvironmentRequest,
  HangarError,
  HelloRequest,
  PROTOCOL,
  parseRuntimeRef,
  type ConnectResponse,
  type Endpoint,
  type Environment,
  type HelloResponse,
  type Policy,
  type ResolvedSpec,
  type RuntimeRequest,
  type Spec,
  type State,
  type Status,
  type Template,
  type WellKnown,
} from "@hangar/protocol";
import {
  checkPolicy,
  checkUserLayer,
  loadPolicy,
  parseDuration,
  parseOrThrow,
  parseSpecText,
  permissivePolicy,
  resolveSecrets,
  resolveSpec,
  secretNames,
  sha256,
  specHash,
  validateSpec,
} from "@hangar/core";
import { cliClient, httpClient, type ProviderClient } from "@hangar/provider-kit";
import type { BrokerConfig } from "../config.ts";
import { fileAuditLog, type AuditLog } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { loadSigner, type Signer } from "./keys.ts";
import { gitRepoReader, repoHost, type RepoReader } from "./repo.ts";
import { Store, type EnvRow } from "./store.ts";
import { loadTemplates } from "./templates.ts";

export const SHARE_LABEL = "hangar.dev/share-with";
const TOKEN_TTL_MS = 15 * 60_000;
const ACTIVE: ReadonlySet<State> = new Set(["pending", "provisioning", "bootstrapping", "ready"]);
/** Lowercase DNS-label-safe, and no `--` so `<envId>--<runtime>` host routing splits unambiguously. */
export const ENV_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const CREDENTIAL_NAME = /^[A-Za-z0-9_.-]+$/;

export interface BrokerOptions {
  config: BrokerConfig;
  /** Provider clients by name; defaults to clients built from `config.providers`. */
  providers?: Record<string, ProviderClient>;
  repoReader?: RepoReader;
  policy?: Policy;
  templates?: Map<string, Template>;
  audit?: AuditLog;
  now?: () => number;
  /** For `env:` secrets. */
  env?: NodeJS.ProcessEnv;
}

function providerClients(config: BrokerConfig): Record<string, ProviderClient> {
  return Object.fromEntries(
    Object.entries(config.providers).map(([name, p]) => [
      name,
      "cli" in p ? cliClient(p.cli, { env: { ...process.env, ...p.env } }) : httpClient(p.http, p.token),
    ]),
  );
}

export async function createBroker(options: BrokerOptions): Promise<Broker> {
  const signer = await loadSigner(options.config.dataDir, options.config.publicUrl);
  return new Broker(options, signer);
}

/** The Hangar API as a service: HTTP handlers, the CLI and MCP tools all call these methods. */
const GIT_SECRET = "hangar-git";

export class Broker {
  readonly config: BrokerConfig;
  readonly store: Store;
  readonly signer: Signer;
  readonly policy: Policy;
  readonly templates: Map<string, Template>;
  readonly #providers: Record<string, ProviderClient>;
  readonly #repoReader: RepoReader;
  readonly #audit: AuditLog;
  readonly #now: () => number;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: BrokerOptions, signer: Signer) {
    const { config } = options;
    this.config = config;
    this.signer = signer;
    this.store = new Store(config.dataDir);
    this.policy = options.policy ?? (config.policy ? loadPolicy(config.policy) : permissivePolicy());
    this.templates = options.templates ?? loadTemplates(config.templates);
    this.#providers = options.providers ?? providerClients(config);
    this.#repoReader = options.repoReader ?? gitRepoReader();
    this.#audit = options.audit ?? fileAuditLog(join(config.dataDir, "audit.jsonl"));
    this.#now = options.now ?? Date.now;
    this.#env = options.env ?? process.env;
    const defaultProvider = config.defaultProvider;
    if (defaultProvider && !this.#providers[defaultProvider]) throw new Error(`defaultProvider ${defaultProvider} is not configured`);
  }

  get issuer(): string {
    return this.config.publicUrl;
  }

  get jwksUrl(): string {
    return `${this.config.publicUrl.replace(/\/$/, "")}/.well-known/jwks.json`;
  }

  close(): void {
    this.store.close();
  }

  wellKnown(): WellKnown {
    const { auth } = this.config;
    return {
      name: "hangar",
      instanceName: this.config.instanceName,
      protocols: [PROTOCOL],
      apiBase: `${this.config.publicUrl.replace(/\/$/, "")}/v1`,
      auth: auth.kind === "oidc" ? { kind: "oidc", issuer: auth.oidc.issuer, clientId: auth.oidc.clientId } : { kind: "token" },
    };
  }

  hello(user: Principal, body: unknown): HelloResponse {
    const request = parseOrThrow(HelloRequest, body, "hello");
    if (!request.protocols.includes(PROTOCOL)) {
      throw new HangarError("unsupported_protocol", `this broker speaks ${PROTOCOL}; client offered ${request.protocols.join(", ")}`);
    }
    const wanted = request.runtimes.map((ref) => parseRuntimeRef(ref));
    const runtimes = wanted.length
      ? this.config.runtimes.filter((r) => wanted.some((w) => w.name === r.name && versionSatisfies(r.version, w.version)))
      : this.config.runtimes;
    return {
      protocol: PROTOCOL,
      user: { id: user.id, ...(user.name ? { name: user.name } : {}) },
      quotas: { ...this.policy.limits.perUser, used: this.#usage(user.id) },
      runtimes,
    };
  }

  listTemplates(): Template[] {
    return [...this.templates.values()];
  }

  async create(user: Principal, body: unknown): Promise<Environment> {
    const request = parseOrThrow(CreateEnvironmentRequest, body, "request");
    const requestId = request.requestId ?? randomUUID();
    const existing = this.store.findByRequest(user.id, requestId);
    if (existing) return this.#view(existing);

    let specHashForAudit: string | null = null;
    return this.#audited(user.id, "create", null, () => specHashForAudit, async () => {
      const providerName = request.provider ?? this.config.defaultProvider ?? Object.keys(this.#providers)[0]!;
      const provider = this.#providers[providerName];
      if (!provider) throw new HangarError("invalid_spec", `provider ${providerName} is not configured`, { path: "provider" });

      const repoSpec = request.spec ?? (request.repo && request.useRepoConfig !== false ? await this.#readRepo(user.id, request.repo) : undefined);
      const { defaults, template } = this.#templateLayers(request.template ?? repoSpec?.customizations?.hangar?.template);
      const requestLayer: Spec = {
        customizations: {
          hangar: {
            ...(request.repo ? { repo: { url: request.repo.url, ...(request.repo.ref ? { ref: request.repo.ref } : {}) } } : {}),
            ...(request.runtimes.length ? { runtimes: request.runtimes.map((r) => runtimeRef(parseRuntimeRef(r))) } : {}),
          },
        },
      };
      const resolved = resolveSpec({ defaults, template, repo: repoSpec, user: this.store.getOverrides(user.id), request: requestLayer });
      const runtimes = this.#runtimes(resolved.spec);
      const spec = checkPolicy(resolved.spec, this.policy, { user: user.id, runtimes });
      const hash = specHash(spec);
      specHashForAudit = hash;

      const used = this.#usage(user.id);
      const limits = this.policy.limits.perUser;
      if (used.total >= limits.total) throw new HangarError("quota_exceeded", `user ${user.id} already has ${used.total} of ${limits.total} environments`);
      if (used.running >= limits.running) throw new HangarError("quota_exceeded", `user ${user.id} already has ${used.running} of ${limits.running} running environments`);

      const { secrets, git } = await this.#secrets(user.id, spec);
      const created = await provider.call("create", {
        requestId: sha256(`${user.id}\0${requestId}`).slice(0, 32),
        owner: user.id,
        spec,
        specHash: hash,
        labels: request.labels,
        runtimes,
        secrets,
        assertion: { issuer: this.issuer, jwksUrl: this.jwksUrl },
        ...(git ? { git } : {}),
      });
      if (!ENV_ID.test(created.envId)) throw new HangarError("internal", `provider ${providerName} returned an invalid envId ${created.envId}`);
      const at = new Date(this.#now()).toISOString();
      const lifecycle = spec.customizations.hangar.lifecycle;
      this.store.insertEnv({
        envId: created.envId,
        provider: providerName,
        owner: user.id,
        template: template?.name,
        requestId,
        specHash: hash,
        spec,
        runtimes,
        labels: request.labels,
        state: created.state,
        createdAt: at,
        lastActiveAt: at,
        idleTimeout: lifecycle?.idleTimeout,
        maxLifetime: lifecycle?.maxLifetime,
      });
      const row = this.store.findByRequest(user.id, requestId)!;
      return { result: this.#toEnvironment(row, { state: row.state }), envId: row.envId };
    });
  }

  async list(user: Principal, all = false): Promise<Environment[]> {
    const rows = this.store.liveEnvs().filter((row) => (all && user.admin) || row.owner === user.id || sharedWith(row, user.id));
    const byProvider = new Map<string, EnvRow[]>();
    for (const row of rows) byProvider.set(row.provider, [...(byProvider.get(row.provider) ?? []), row]);
    const out: Environment[] = [];
    for (const [name, group] of byProvider) {
      const items = await this.#providers[name]?.call("list", {}).then((r) => r.items).catch(() => undefined);
      const statuses = new Map(items?.map((s) => [s.envId, s]));
      for (const row of group) {
        const status = statuses.get(row.envId) ?? (items ? { state: "deleted" as const } : undefined);
        if (status) this.#observe(row, status.state);
        out.push(this.#toEnvironment(row, status ?? { state: row.state }));
      }
    }
    return out.filter((env) => env.state !== "deleted");
  }

  async get(user: Principal, envId: string): Promise<Environment> {
    return this.#view(this.#access(user, envId));
  }

  async start(user: Principal, envId: string): Promise<Environment> {
    return this.#verb(user, "start", envId, async (row) => {
      if (!ACTIVE.has(row.state)) {
        const used = this.#usage(row.owner);
        if (used.running >= this.policy.limits.perUser.running) {
          throw new HangarError("quota_exceeded", `user ${row.owner} already has ${used.running} running environments`);
        }
      }
      const { secrets, git } = await this.#secrets(row.owner, row.spec);
      const { state } = await this.#provider(row).call("start", { envId, secrets, assertion: { issuer: this.issuer, jwksUrl: this.jwksUrl }, ...(git ? { git } : {}) });
      this.store.setState(envId, state);
      this.store.touch(envId, new Date(this.#now()).toISOString());
      return this.#toEnvironment(this.store.getEnv(envId)!, { state });
    });
  }

  async stop(user: Principal | "system", envId: string): Promise<Environment> {
    return this.#verb(user, "stop", envId, async (row) => {
      const { state } = await this.#provider(row).call("stop", { envId });
      this.store.setState(envId, state);
      return this.#toEnvironment(row, { state });
    });
  }

  async delete(user: Principal, envId: string, keepDisk = false): Promise<Environment> {
    return this.#verb(user, "delete", envId, async (row) => {
      await this.#provider(row).call("delete", { envId, ...(keepDisk ? { keepDisk } : {}) });
      this.store.setState(envId, "deleted");
      return this.#toEnvironment(row, { state: "deleted" });
    });
  }

  async connect(user: Principal, envId: string): Promise<ConnectResponse> {
    return this.#verb(user, "connect", envId, async (row) => {
      const { endpoints } = await this.#provider(row).call("connect", { envId });
      const expiresAt = new Date(this.#now() + TOKEN_TTL_MS);
      const out: Endpoint[] = [];
      for (const endpoint of endpoints) {
        if (endpoint.kind === "ssh") {
          out.push(endpoint);
          continue;
        }
        const token = await this.signer.sign({ envId, user: user.id, upstream: endpoint.url, runtime: endpoint.runtime }, expiresAt);
        out.push({ runtime: endpoint.runtime, kind: "ws", url: this.#gatewayUrl(envId, endpoint.runtime), token, expiresAt: expiresAt.toISOString() });
      }
      this.store.touch(envId, new Date(this.#now()).toISOString());
      return { endpoints: out };
    });
  }

  /**
   * Calls `onChange` with the environment whenever it changes, polling the provider, until it is
   * deleted or `signal` aborts. Access is checked by the caller's preceding `get`.
   */
  async watch(user: Principal, envId: string, onChange: (env: Environment) => void, signal: AbortSignal, pollMs = 1000): Promise<void> {
    let last = "";
    while (!signal.aborted) {
      let env: Environment;
      try {
        env = await this.get(user, envId);
      } catch {
        return;
      }
      const json = JSON.stringify(env);
      if (json !== last) {
        last = json;
        onChange(env);
      }
      if (env.state === "deleted") return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }

  getOverrides(user: Principal): Spec {
    return this.store.getOverrides(user.id) ?? {};
  }

  putOverrides(user: Principal, body: unknown): Spec {
    return this.#auditedSync(user.id, "overrides.put", () => {
      const spec = validateSpec(body, "overrides");
      checkUserLayer(spec);
      this.store.setOverrides(user.id, spec);
      return spec;
    });
  }

  deleteOverrides(user: Principal): void {
    this.#auditedSync(user.id, "overrides.delete", () => this.store.setOverrides(user.id, undefined));
  }

  credentialNames(user: Principal): string[] {
    return this.store.credentialNames(user.id);
  }

  putCredential(user: Principal, name: string, body: unknown): void {
    this.#auditedSync(user.id, `credentials.put:${name}`, () => {
      if (!CREDENTIAL_NAME.test(name)) throw new HangarError("invalid_spec", `invalid credential name ${name}`, { path: "name" });
      const value = (body as { value?: unknown } | null)?.value;
      if (typeof value !== "string" || !value) throw new HangarError("invalid_spec", "body must be { value: string }", { path: "value" });
      this.store.setCredential(user.id, name, value);
    });
  }

  deleteCredential(user: Principal, name: string): void {
    this.#auditedSync(user.id, `credentials.delete:${name}`, () => this.store.setCredential(user.id, name, undefined));
  }

  /** From the gateway: these environments had traffic. */
  recordActivity(envIds: readonly string[]): void {
    const at = new Date(this.#now()).toISOString();
    for (const envId of envIds) this.store.touch(envId, at);
  }

  /** Stop environments past their idle timeout or max lifetime. Returns the envIds stopped. */
  async reap(): Promise<string[]> {
    const now = this.#now();
    const stopped: string[] = [];
    for (const row of this.store.liveEnvs()) {
      if (!ACTIVE.has(row.state)) continue;
      const idle = row.idleTimeout && now - Date.parse(row.lastActiveAt) > parseDuration(row.idleTimeout);
      const expired = row.maxLifetime && now - Date.parse(row.createdAt) > parseDuration(row.maxLifetime);
      if (!idle && !expired) continue;
      await this.stop("system", row.envId).then(
        () => stopped.push(row.envId),
        () => undefined,
      );
    }
    return stopped;
  }

  #gatewayUrl(envId: string, runtime: string): string {
    const base = new URL(this.config.gatewayUrl);
    const suffix = this.config.gatewayHostSuffix;
    if (suffix) return `${base.protocol}//${envId}--${runtime}.${suffix}${base.port ? `:${base.port}` : ""}/`;
    return `${this.config.gatewayUrl.replace(/\/$/, "")}/e/${envId}/${runtime}/`;
  }

  #templateLayers(name: string | undefined): { defaults: Spec; template: { name: string; spec: Spec } | undefined } {
    const fallback = this.templates.get(this.config.defaultTemplate);
    if (name === undefined || name === this.config.defaultTemplate) {
      return { defaults: {}, template: fallback && { name: fallback.name, spec: fallback.spec } };
    }
    const named = this.templates.get(name);
    if (!named) throw new HangarError("invalid_spec", `template ${name} does not exist`, { path: "template" });
    return { defaults: fallback?.spec ?? {}, template: { name: named.name, spec: named.spec } };
  }

  async #readRepo(user: string, repo: { url: string; ref?: string | undefined }): Promise<Spec | undefined> {
    const host = repoHost(repo.url);
    const credential = host ? this.store.getCredential(user, host) : undefined;
    const file = await this.#repoReader.read(repo, credential);
    return file && parseSpecText(file.text, `${repo.url}:${file.path}`);
  }

  #runtimes(spec: ResolvedSpec): RuntimeRequest[] {
    const byName = new Map<string, RuntimeRequest>();
    for (const ref of spec.customizations.hangar.runtimes ?? []) {
      const runtime = parseRuntimeRef(ref);
      if (!this.config.runtimes.some((r) => r.name === runtime.name)) {
        throw new HangarError("invalid_spec", `runtime ${runtime.name} is not available on this broker`, { path: "runtimes" });
      }
      byName.set(runtime.name, runtime);
    }
    return [...byName.values()];
  }

  async #secrets(user: string, spec: ResolvedSpec): Promise<{ secrets: Record<string, string>; git?: { username: string; secret: string } }> {
    const secrets = await resolveSecrets(secretNames(spec), this.policy, user, {
      env: this.#env,
      userCredential: async (owner, name) => this.store.getCredential(owner, name),
    });
    // The user's credential for the repo's host clones it, under a reserved name specs cannot declare.
    const repo = spec.customizations.hangar.repo;
    const host = repo ? repoHost(repo.url) : undefined;
    const credential = host ? this.store.getCredential(user, host) : undefined;
    if (!credential) return { secrets };
    return { secrets: { ...secrets, [GIT_SECRET]: credential }, git: { username: "oauth2", secret: GIT_SECRET } };
  }

  #usage(user: string): { running: number; total: number } {
    const rows = this.store.liveEnvs().filter((row) => row.owner === user);
    return { running: rows.filter((row) => ACTIVE.has(row.state)).length, total: rows.length };
  }

  #access(user: Principal, envId: string): EnvRow {
    const row = this.store.getEnv(envId);
    if (!row || row.state === "deleted" || !(user.admin || row.owner === user.id || sharedWith(row, user.id))) {
      throw new HangarError("not_found", `environment ${envId} not found`);
    }
    return row;
  }

  #provider(row: EnvRow): ProviderClient {
    const provider = this.#providers[row.provider];
    if (!provider) throw new HangarError("backend_unavailable", `provider ${row.provider} is no longer configured`);
    return provider;
  }

  async #view(row: EnvRow): Promise<Environment> {
    if (row.state === "deleted") return this.#toEnvironment(row, { state: "deleted" });
    let status: Pick<Status, "state" | "phase" | "message">;
    try {
      status = await this.#provider(row).call("status", { envId: row.envId });
    } catch (error) {
      if (!(error instanceof HangarError && error.code === "not_found")) throw error;
      status = { state: "deleted", message: "the provider no longer has this environment" };
    }
    this.#observe(row, status.state);
    return this.#toEnvironment(this.store.getEnv(row.envId) ?? row, status);
  }

  #observe(row: EnvRow, state: State): void {
    if (state !== row.state) this.store.setState(row.envId, state);
  }

  #toEnvironment(row: EnvRow, status: Pick<Status, "state" | "phase" | "message">): Environment {
    return {
      envId: row.envId,
      owner: row.owner,
      state: status.state,
      ...(status.phase ? { phase: status.phase } : {}),
      ...(status.message ? { message: status.message } : {}),
      createdAt: row.createdAt,
      lastActiveAt: row.lastActiveAt,
      specHash: row.specHash,
      labels: row.labels,
      runtimes: row.runtimes,
      provider: row.provider,
      ...(row.template ? { template: row.template } : {}),
    };
  }

  async #verb<T>(user: Principal | "system", action: string, envId: string, fn: (row: EnvRow) => Promise<T>): Promise<T> {
    let hash: string | null = null;
    return this.#audited(user === "system" ? "system" : user.id, action, envId, () => hash, async () => {
      const row = user === "system" ? this.store.getEnv(envId) : this.#access(user, envId);
      if (!row) throw new HangarError("not_found", `environment ${envId} not found`);
      hash = row.specHash;
      return { result: await fn(row), envId };
    });
  }

  async #audited<T>(
    user: string,
    action: string,
    envId: string | null,
    hash: () => string | null,
    fn: () => Promise<{ result: T; envId: string }>,
  ): Promise<T> {
    const entry = (result: string, id: string | null) =>
      this.#audit({ ts: new Date(this.#now()).toISOString(), user, action, envId: id, specHash: hash(), result });
    try {
      const out = await fn();
      entry("ok", out.envId);
      return out.result;
    } catch (error) {
      entry(HangarError.wrap(error).code, envId);
      throw error;
    }
  }

  #auditedSync<T>(user: string, action: string, fn: () => T): T {
    const entry = (result: string) => this.#audit({ ts: new Date(this.#now()).toISOString(), user, action, envId: null, specHash: null, result });
    try {
      const out = fn();
      entry("ok");
      return out;
    } catch (error) {
      entry(HangarError.wrap(error).code);
      throw error;
    }
  }
}

function sharedWith(row: EnvRow, user: string): boolean {
  return (row.labels[SHARE_LABEL] ?? "").split(",").some((name) => name.trim() === user);
}

function runtimeRef(runtime: RuntimeRequest): string {
  return runtime.version ? `${runtime.name}@${runtime.version}` : runtime.name;
}

/** Exact versions and `>=x.y.z`; any other range is treated as satisfied. */
export function versionSatisfies(version: string, range: string | undefined): boolean {
  if (!range || range === "*" || range === "latest") return true;
  const parts = (v: string) => v.replace(/^v/, "").split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0);
  const compare = (a: string, b: string) => {
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  };
  if (range.startsWith(">=")) return compare(version, range.slice(2).trim()) >= 0;
  if (/^=?v?\d/.test(range)) return compare(version, range.replace(/^=/, "")) === 0;
  return true;
}
