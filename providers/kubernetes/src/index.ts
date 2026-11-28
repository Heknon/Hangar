import {
  BootstrapReport,
  HangarError,
  OPTIONAL_FIELDS,
  REQUIRED_FIELDS,
  type DiagnosticEvent,
  type Diagnostics,
  type ResolvedSpec,
  type RuntimeRequest,
  type Status,
} from "@hangar/protocol";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256 } from "@hangar/core";
import { boundDiagnostics, defineProvider, latest, MAX_LOG_LINES, type Provider } from "@hangar/provider-kit";
import { explain, logTargets, newestFirst, podSummary, toEvent, type KubeEvent } from "./diagnose.ts";
import { parseConfig, type KubernetesConfig, type KubernetesConfigInput } from "./config.ts";
import { kubeClient, loadKubeAuth, type KubeClient, type KubeObject } from "./kube.ts";
import {
  ANNOTATION,
  CLAIM_UID_LABEL,
  DELIVERED,
  DISK,
  LABEL,
  MAIN,
  RUN_DIR,
  inputsSecret,
  inputsSecretName,
  networkPolicy,
  objectName,
  ownerHash,
  paths,
  sandbox as sandboxManifest,
  sandboxClaim,
  sandboxTemplate,
  service as serviceManifest,
  shapeHash,
  templateObjectName,
  warmPool,
  type EnvIdentity,
  type InputsFile,
} from "./manifests.ts";
import { conditions, lastActiveAt, observe, withBootstrap, withFallbackProblem, type Observed } from "./status.ts";

export { parseConfig, loadConfig, KubernetesConfig, OPENSHIFT_DEFAULTS, type KubernetesConfigInput } from "./config.ts";
export { kubeAuthFromValues, kubeClient, loadKubeAuth, parseKubeconfig, type KubeAuth, type KubeAuthValues, type KubeClient, type KubeObject } from "./kube.ts";
export { SANDBOX_API } from "./manifests.ts";

const VERSION = "0.1.0";
const MERGE = { contentType: "application/merge-patch+json" };
const SUPPORTED: string[] = [...REQUIRED_FIELDS];
/** Pending or provisioning longer than this is worth explaining. */
const SLOW_MS = 20_000;
/** Diagnostics are a handful of API calls; reuse them across the console's once-a-second polls. */
const DIAGNOSTICS_TTL_MS = 5_000;

interface Env {
  envId: string;
  warm: boolean;
  /** The Sandbox (cold) or SandboxClaim (warm) carrying the environment's identity. */
  anchor: KubeObject;
  sandbox: KubeObject | undefined;
}

export interface KubernetesProviderOptions {
  config: KubernetesConfigInput | KubernetesConfig;
  /** Defaults to credentials from the config's kubeconfig or the in-cluster service account. */
  client?: KubeClient;
  now?: () => number;
}

export function kubernetesProvider(options: KubernetesProviderOptions): Provider {
  const config = parseConfig(options.config);
  const kube = options.client ?? kubeClient(() => loadKubeAuth({ ...(config.kubeconfig ? { kubeconfig: config.kubeconfig } : {}), ...(config.context ? { context: config.context } : {}) }));
  const ns = config.namespace;
  const now = options.now ?? Date.now;
  const diagnosticsCache = new Map<string, { at: number; key: string; value: { observed: Observed; diagnostics: Diagnostics } }>();

  const get = (path: string) => kube.request(`GET`, path, undefined, { allow404: true }) as Promise<KubeObject | undefined>;
  const remove = (path: string) => kube.request("DELETE", path, { propagationPolicy: "Background" }, { allow404: true });
  const createOrKeep = async (path: string, object: KubeObject) => {
    try {
      // Strict: a field the CRD does not know fails loudly instead of being pruned.
      return await kube.request("POST", `${path}?fieldValidation=Strict`, object);
    } catch (error) {
      if (error instanceof HangarError && error.code === "conflict") return undefined;
      throw error;
    }
  };

  const findEnv = async (envId: string): Promise<Env | undefined> => {
    const name = objectName(envId);
    const sandbox = await get(`${paths.sandboxes(ns)}/${name}`);
    if (sandbox?.metadata.labels?.[LABEL.envId] === envId) return { envId, warm: false, anchor: sandbox, sandbox };
    const claim = await get(`${paths.claims(ns)}/${name}`);
    if (claim?.metadata.labels?.[LABEL.envId] !== envId) return undefined;
    const bound = (claim.status?.sandbox as { name?: string } | undefined)?.name;
    return { envId, warm: true, anchor: claim, sandbox: bound ? await get(`${paths.sandboxes(ns)}/${bound}`) : undefined };
  };
  const mustFind = async (envId: string) => {
    const env = await findEnv(envId);
    if (!env || env.anchor.metadata.deletionTimestamp) throw new HangarError("not_found", `environment ${envId} not found`);
    return env;
  };

  const podOf = async (env: Env) => {
    if (!env.sandbox) return undefined;
    const name = env.sandbox.metadata.annotations?.["agents.x-k8s.io/pod-name"] ?? env.sandbox.metadata.name;
    return get(`${paths.pods(ns)}/${name}`);
  };

  const readBootstrap = async (pod: KubeObject): Promise<BootstrapReport | undefined> => {
    const result = await kube.exec(ns, pod.metadata.name, MAIN, ["/bin/sh", "-c", `cat ${RUN_DIR}/bootstrap.json 2>/dev/null || true`]);
    if (!result.stdout.trim()) return undefined;
    const parsed = BootstrapReport.safeParse(JSON.parse(result.stdout));
    return parsed.success ? parsed.data : undefined;
  };

  /** Warm pods start without inputs; copy them from the env's Secret. Idempotent through a marker file. */
  const deliverInputs = async (envId: string, pod: KubeObject) => {
    const secret = await get(`${paths.secrets(ns)}/${inputsSecretName(envId)}`);
    const data = secret?.data?.["inputs.json"];
    if (!data) throw new HangarError("internal", `inputs Secret for ${envId} is missing`);
    const json = Buffer.from(data, "base64");
    const script = `set -e; umask 077; [ -e ${DELIVERED} ] && exit 0; head -c ${json.length} > ${RUN_DIR}/.inputs.tmp; mv ${RUN_DIR}/.inputs.tmp ${RUN_DIR}/inputs.json; touch ${DELIVERED}`;
    const result = await kube.exec(ns, pod.metadata.name, MAIN, ["/bin/sh", "-c", script], json.toString("utf8"));
    if (result.exitCode !== 0) throw new HangarError("backend_unavailable", `delivering inputs to ${envId} failed: ${result.stderr.trim()}`);
  };

  const identity = (env: Env) => {
    const a = env.anchor.metadata.annotations ?? {};
    const json = <T>(value: string | undefined, fallback: T): T => (value ? (JSON.parse(value) as T) : fallback);
    return {
      owner: a[ANNOTATION.owner] ?? "",
      specHash: a[ANNOTATION.specHash] ?? "",
      labels: json<Record<string, string>>(a[ANNOTATION.labels], {}),
      runtimes: json<RuntimeRequest[]>(a[ANNOTATION.runtimes], []),
    };
  };

  const observeEnv = async (env: Env): Promise<{ observed: Observed; pod?: KubeObject; report?: BootstrapReport }> => {
    const pod = await podOf(env);
    const observed = observe(env.anchor, env.sandbox, pod, env.warm);
    if (!observed.readBootstrap || !pod) return { observed, ...(pod ? { pod } : {}) };
    try {
      const report = await readBootstrap(pod);
      if (!report && env.warm) await deliverInputs(env.envId, pod);
      return { observed: withBootstrap(observed, report, env.warm), pod, ...(report ? { report } : {}) };
    } catch (error) {
      if (error instanceof HangarError && (error.code === "forbidden" || error.code === "backend_unavailable")) {
        if (observed.state === "ready") return { observed: { state: "ready" }, pod };
        return { observed: { state: "bootstrapping", phase: "init", message: `cannot read bootstrap state: ${error.message}` }, pod };
      }
      throw error;
    }
  };

  const listEvents = async (name: string): Promise<DiagnosticEvent[]> => {
    const selector = encodeURIComponent(`involvedObject.name=${name}`);
    const list = await kube.request<{ items?: KubeEvent[] } | undefined>("GET", `/api/v1/namespaces/${ns}/events?fieldSelector=${selector}`, undefined, { allow404: true });
    return (list?.items ?? []).map(toEvent);
  };
  const note = (what: string, error: unknown): DiagnosticEvent => ({
    type: "Warning",
    reason: "DiagnosticsUnavailable",
    message: `cannot read ${what}: ${error instanceof HangarError && error.code === "forbidden" ? "forbidden" : error instanceof Error ? error.message : String(error)}`,
    object: `Namespace/${ns}`,
  });
  const secretValues = async (envId: string): Promise<string[]> => {
    const secret = await get(`${paths.secrets(ns)}/${inputsSecretName(envId)}`).catch(() => undefined);
    const data = secret?.data?.["inputs.json"];
    if (!data) return [];
    try {
      return Object.values((JSON.parse(Buffer.from(data, "base64").toString("utf8")) as InputsFile).secrets ?? {});
    } catch {
      return [];
    }
  };

  /** Events, logs and the pod and PVC status, gathered only for environments that are not healthy. Missing RBAC leaves a note, not an error. */
  const diagnose = async (env: Env, observed: Observed, pod: KubeObject | undefined): Promise<{ observed: Observed; diagnostics: Diagnostics }> => {
    const key = JSON.stringify([observed, pod?.status ?? null, env.sandbox?.status ?? null]);
    const cached = diagnosticsCache.get(env.envId);
    if (cached && cached.key === key && now() - cached.at < DIAGNOSTICS_TTL_MS) return cached.value;

    const sandboxName = env.sandbox?.metadata.name;
    const pvcName = sandboxName ? `${DISK}-${sandboxName}` : undefined;
    const names = [...new Set([env.anchor.metadata.name, sandboxName, pod?.metadata.name, pvcName, inputsSecretName(env.envId)].filter((n): n is string => !!n))];
    const notes: DiagnosticEvent[] = [];
    const [eventLists, pvc, secrets] = await Promise.all([
      Promise.all(names.map(listEvents)).catch((error: unknown) => (notes.push(note("events", error)), [] as DiagnosticEvent[][])),
      pvcName ? get(`${paths.pvcs(ns)}/${pvcName}`).catch(() => undefined) : undefined,
      secretValues(env.envId),
    ]);
    let logsDenied: unknown;
    const logs = pod
      ? await Promise.all(
          logTargets(pod).map(async ({ container, previous }) => {
            const query = new URLSearchParams({ container, tailLines: String(MAX_LOG_LINES), ...(previous ? { previous: "true" } : {}) });
            try {
              const text = await kube.request<string>("GET", `${paths.pods(ns)}/${pod.metadata.name}/log?${query}`, undefined, { raw: true });
              return [{ source: `${pod.metadata.name}/${container}${previous ? " (previous)" : ""}`, lines: text.split("\n").filter((line) => line !== "") }];
            } catch (error) {
              if (error instanceof HangarError && (error.code === "forbidden" || error.code === "unauthorized")) logsDenied ??= error;
              return [];
            }
          }),
        ).then((sources) => sources.flat())
      : [];
    if (logsDenied) notes.push(note("logs", logsDenied));
    const events = [...notes, ...newestFirst(eventLists.flat())];
    const final = conditions(env.sandbox).some((c) => c.type === "Finished" && c.status === "True");
    const explained = explain(observed, { pod, pvc, events, logs, final });
    const diagnostics = boundDiagnostics({ ...(pod ? { pod: podSummary(pod) } : {}), events, logs }, secrets);
    const value = { observed: explained, diagnostics };
    diagnosticsCache.set(env.envId, { at: now(), key, value });
    return value;
  };

  const unhealthy = (env: Env, observed: Observed, pod: KubeObject | undefined) => {
    if (observed.state === "failed" || observed.phase === "degraded") return true;
    if (!["pending", "provisioning", "bootstrapping"].includes(observed.state)) return false;
    const since = Date.parse(lastActiveAt(env.anchor, env.sandbox, pod) ?? "");
    return Number.isFinite(since) && now() - since > SLOW_MS;
  };

  const toStatus = (env: Env, observed: Observed, extra: { pod?: KubeObject; report?: BootstrapReport; diagnostics?: Diagnostics } = {}): Status => {
    const created = env.anchor.metadata.creationTimestamp ?? new Date(0).toISOString();
    return {
      envId: env.envId,
      ...identity(env),
      state: observed.state,
      ...(observed.phase ? { phase: observed.phase } : {}),
      ...(observed.message ? { message: observed.message } : {}),
      ...(observed.problem ? { problem: observed.problem } : {}),
      ...(extra.diagnostics ? { diagnostics: extra.diagnostics } : {}),
      createdAt: created,
      lastActiveAt: latest(lastActiveAt(env.anchor, env.sandbox, extra.pod), extra.report?.activeAt) ?? created,
    };
  };

  const status = async (envId: string) => {
    const env = await mustFind(envId);
    const { observed, pod, report } = await observeEnv(env);
    if (!unhealthy(env, observed, pod)) {
      diagnosticsCache.delete(envId);
      return toStatus(env, observed, { ...(pod ? { pod } : {}), ...(report ? { report } : {}) });
    }
    const { observed: explained, diagnostics } = await diagnose(env, observed, pod);
    return toStatus(env, withFallbackProblem(explained), { ...(pod ? { pod } : {}), ...(report ? { report } : {}), diagnostics });
  };

  const setMode = async (env: Env, operatingMode: "Running" | "Suspended") => {
    if (!env.sandbox) throw new HangarError("conflict", `environment ${env.envId} has no sandbox bound yet`);
    await kube.request("PATCH", `${paths.sandboxes(ns)}/${env.sandbox.metadata.name}`, { spec: { operatingMode } }, MERGE);
  };

  /**
   * A restart is Suspended then Running. If agent-sandbox has not deleted the pod in between, flipping
   * back to Running is a no-op and the old pod (with its old inputs) keeps running, so wait for it to go.
   */
  const untilSuspended = async (env: Env): Promise<Env> => {
    if ((env.sandbox?.spec as { operatingMode?: string } | undefined)?.operatingMode !== "Suspended") return env;
    const deadline = now() + config.suspendTimeoutSeconds * 1000;
    let current = env;
    for (;;) {
      const suspended = conditions(current.sandbox).some((c) => c.type === "Suspended" && c.status === "True");
      if (suspended || !(await podOf(current))) return current;
      if (now() > deadline) throw new HangarError("backend_unavailable", `environment ${env.envId} did not finish stopping within ${config.suspendTimeoutSeconds}s; try again`);
      await sleep(config.suspendPollMs);
      current = await mustFind(env.envId);
    }
  };

  return defineProvider("kubernetes", {
    capabilities: () => ({
      provider: { name: "kubernetes", version: VERSION },
      protocols: ["hangar/1"],
      supportedFields: SUPPORTED,
      connectKinds: ["ws"],
      maxResources: {},
      persistentDisk: true,
    }),

    async create({ requestId, owner, spec, specHash, labels, runtimes, secrets, assertion, git, hangar }) {
      for (const field of OPTIONAL_FIELDS) {
        if (spec[field] !== undefined) throw new HangarError("unsupported_field", `the kubernetes provider does not support ${field}`, { path: field });
      }
      const requested = spec as ResolvedSpec;
      if (!requested.customizations?.hangar) throw new HangarError("invalid_spec", "create needs a resolved spec with customizations.hangar");
      // The pod ships only the components of the runtimes this request names.
      const resolved: ResolvedSpec = {
        ...requested,
        customizations: { ...requested.customizations, hangar: { ...requested.customizations.hangar, runtimes: runtimes.map((r) => r.name) } },
      };
      const envId = `env-${sha256(`${owner}\n${requestId}`).slice(0, 12)}`;
      const existing = await findEnv(envId);
      if (existing) {
        if (existing.anchor.metadata.annotations?.[ANNOTATION.requestId] !== requestId) throw new HangarError("conflict", `${envId} belongs to another request`);
        return { envId, state: (await observeEnv(existing)).observed.state };
      }
      const id: EnvIdentity = { envId, owner, requestId, specHash, labels, runtimes };
      const template = resolved.customizations.hangar.template;
      const pool = template === undefined ? undefined : config.warmPools[template];
      const shape = shapeHash(resolved, config);
      const childLabels = { [LABEL.managed]: "true", [LABEL.envId]: envId, [LABEL.ownerHash]: ownerHash(owner) };
      const inputs: InputsFile = { envId, owner, spec: resolved, runtimes, secrets, ...(assertion ? { assertion } : {}), ...(git ? { git } : {}), ...(hangar ? { hangar } : {}) };

      const secretPath = `${paths.secrets(ns)}/${inputsSecretName(envId)}`;
      const secret = inputsSecret(envId, inputs, config, childLabels);
      if (!(await createOrKeep(paths.secrets(ns), secret))) await kube.request("PUT", `${secretPath}?fieldValidation=Strict`, secret);

      if (template !== undefined && pool) {
        const name = templateObjectName(template, shape);
        await createOrKeep(paths.templates(ns), sandboxTemplate(name, shape, resolved, config));
        await createOrKeep(paths.warmPools(ns), warmPool(name, pool.replicas, config));
        await createOrKeep(paths.claims(ns), sandboxClaim(id, name, config));
      } else {
        await createOrKeep(paths.networkPolicies(ns), networkPolicy(envId, resolved, config, { labels: childLabels }));
        await createOrKeep(paths.sandboxes(ns), sandboxManifest(id, resolved, config));
      }
      return { envId, state: "pending" };
    },

    async start({ envId, secrets, assertion, git, hangar }) {
      let env = await mustFind(envId);
      const fresh = { ...(secrets ? { secrets } : {}), ...(assertion ? { assertion } : {}), ...(git ? { git } : {}), ...(hangar ? { hangar } : {}) };
      if (Object.keys(fresh).length) {
        const path = `${paths.secrets(ns)}/${inputsSecretName(envId)}`;
        const current = await get(path);
        const inputs = JSON.parse(Buffer.from(current?.data?.["inputs.json"] ?? "", "base64").toString("utf8") || "{}") as InputsFile;
        await kube.request("PATCH", path, { data: { "inputs.json": Buffer.from(JSON.stringify({ ...inputs, ...fresh })).toString("base64") } }, MERGE);
      }
      env = await untilSuspended(env);
      await setMode(env, "Running");
      return { state: (await status(envId)).state };
    },

    async stop({ envId }) {
      const env = await mustFind(envId);
      await setMode(env, "Suspended");
      return { state: (await status(envId)).state };
    },

    async delete({ envId, keepDisk }) {
      const env = await findEnv(envId);
      if (env?.sandbox && keepDisk) {
        // agent-sandbox owns the PVC; dropping the owner reference keeps it past the Sandbox.
        const pvc = `${paths.pvcs(ns)}/${DISK}-${env.sandbox.metadata.name}`;
        if (await get(pvc)) await kube.request("PATCH", pvc, { metadata: { ownerReferences: null } }, MERGE);
      }
      if (env) await remove(`${env.warm ? paths.claims(ns) : paths.sandboxes(ns)}/${objectName(envId)}`);
      await Promise.all([
        remove(`${paths.secrets(ns)}/${inputsSecretName(envId)}`),
        remove(`${paths.services(ns)}/${objectName(envId)}`),
        remove(`${paths.networkPolicies(ns)}/${objectName(envId)}`),
      ]);
      return { state: "deleted" as const };
    },

    status: ({ envId }) => status(envId),

    async connect({ envId }) {
      const env = await mustFind(envId);
      const { observed, pod, report: seen } = await observeEnv(env);
      if (observed.state !== "ready") throw new HangarError("conflict", `environment ${envId} is ${observed.state}, not ready`);
      const report = seen ?? (pod ? await readBootstrap(pod).catch(() => undefined) : undefined);
      const { runtimes } = identity(env);
      const ports = new Map<string, number>();
      for (const runtime of report?.runtimes ?? []) if (runtime.kind === "ws" && runtime.port) ports.set(runtime.name, runtime.port);
      for (const runtime of runtimes) {
        const fallback = config.runtimePorts[runtime.name];
        if (!ports.has(runtime.name) && fallback && runtime.name !== "agents") ports.set(runtime.name, fallback);
      }
      if (ports.size === 0) return { endpoints: [] };

      const selector: Record<string, string> = env.warm ? { [CLAIM_UID_LABEL]: env.anchor.metadata.uid ?? "" } : { [LABEL.envId]: envId };
      const labels = { [LABEL.managed]: "true", [LABEL.envId]: envId };
      const desired = serviceManifest(envId, selector, [...ports.values()], config, labels);
      const path = `${paths.services(ns)}/${objectName(envId)}`;
      const current = await get(path);
      if (!current) await createOrKeep(paths.services(ns), desired);
      else if (JSON.stringify((current.spec?.ports as { port: number }[]).map((p) => p.port)) !== JSON.stringify((desired.spec!.ports as { port: number }[]).map((p) => p.port))) {
        await kube.request("PATCH", path, { spec: { ports: desired.spec!.ports, selector } }, MERGE);
      }
      const host = `${objectName(envId)}.${ns}.svc.cluster.local`;
      return { endpoints: [...ports].map(([runtime, port]) => ({ runtime, kind: "ws" as const, url: `http://${host}:${port}` })) };
    },

    async list({ owner, labels }) {
      const selector = [`${LABEL.managed}=true`, `${LABEL.envId}`, ...(owner ? [`${LABEL.ownerHash}=${ownerHash(owner)}`] : [])].join(",");
      const query = `?labelSelector=${encodeURIComponent(selector)}`;
      const [sandboxes, claims] = await Promise.all([
        kube.request("GET", `${paths.sandboxes(ns)}${query}`),
        kube.request("GET", `${paths.claims(ns)}${query}`),
      ]);
      const envIds = [...(sandboxes.items ?? []), ...(claims.items ?? [])].map((o) => o.metadata.labels?.[LABEL.envId]!).filter(Boolean);
      const items = await Promise.all(
        [...new Set(envIds)].map((envId) =>
          status(envId).catch((error: unknown) => {
            if (error instanceof HangarError && error.code === "not_found") return undefined;
            throw error;
          }),
        ),
      );
      return {
        items: items
          .filter((item): item is Status => item !== undefined && item.state !== "deleted")
          .filter((item) => !owner || item.owner === owner)
          .filter((item) => Object.entries(labels ?? {}).every(([k, v]) => item.labels[k] === v)),
      };
    },
  });
}
