import { parseAllDocuments } from "yaml";
import { HangarError, zoneLabels, type ZoneApp, type ComputeSize } from "@hangar/protocol";
import { parseSize } from "@hangar/core";
import type { KubernetesConfig } from "./config.ts";
import type { KubeClient, KubeObject } from "./kube.ts";

/**
 * Apps in a `namespace` zone. Hangar is the only writer: the zone's own credentials can read, follow logs,
 * exec and port-forward, nothing more. Every object an app deploys is applied by Hangar (server-side apply,
 * field manager `hangar`), labelled with its zone and app, and recorded in the app's inventory ConfigMap.
 * Removing the app, or the zone, deletes exactly that inventory, in a shared namespace too.
 */

const APPLY = { contentType: "application/apply-patch+yaml" };
export const inventoryName = (zoneId: string, app: string) => `hangar-app-${zoneId}-${app}`;

/**
 * Kinds an app may not bring: the zone's own limits and access are Hangar's, and a DaemonSet's (or an
 * autoscaler's) size is not the manifest's to state, so it could not be checked against the zone's.
 */
const REFUSED_KINDS = new Set(["Namespace", "ResourceQuota", "LimitRange", "NetworkPolicy", "Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding", "DaemonSet", "HorizontalPodAutoscaler"]);
const REFUSED_GROUPS = new Set(["rbac.authorization.k8s.io"]);

/** Workload kinds and where their pod template sits, so pods carry the zone's labels (its NetworkPolicy selects them). */
const POD_TEMPLATE: Record<string, string[]> = {
  Deployment: ["spec", "template"],
  StatefulSet: ["spec", "template"],
  DaemonSet: ["spec", "template"],
  ReplicaSet: ["spec", "template"],
  Job: ["spec", "template"],
  CronJob: ["spec", "jobTemplate", "spec", "template"],
};

/** Kubernetes quantities: `250m` CPUs, `512Mi` / `1G` / bytes of memory. */
export const cpuOf = (q: string) => (q.endsWith("m") ? Number(q.slice(0, -1)) / 1000 : Number(q));
export function memoryOf(q: string): number {
  const m = /^(\d+(?:\.\d+)?)([KMGTE]i?)?$/.exec(q.trim());
  if (!m) return parseSize(q);
  const unit = m[2] ?? "";
  const scale: Record<string, number> = { "": 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12, E: 1e18, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Ei: 1024 ** 6 };
  return Number(m[1]) * scale[unit]!;
}

/** What an object's pods may use at most: container limits times replicas (or parallelism). */
function footprintOf(object: Record<string, unknown>): { cpus: number; memory: number } {
  const templatePath = POD_TEMPLATE[String(object.kind)];
  const template = object.kind === "Pod" ? object : templatePath ? at(object, templatePath) : undefined;
  if (!isObject(template)) return { cpus: 0, memory: 0 };
  const spec = (template === object ? object.spec : template.spec) as { containers?: Record<string, unknown>[] } | undefined;
  const copies = object.kind === "Pod" ? 1 : Number(at(object, ["spec", "replicas"]) ?? at(object, ["spec", "parallelism"]) ?? at(object, ["spec", "jobTemplate", "spec", "parallelism"]) ?? 1);
  let cpus = 0;
  let memory = 0;
  for (const container of spec?.containers ?? []) {
    const limits = ((container.resources as { limits?: Record<string, string> } | undefined)?.limits ?? {}) as Record<string, string>;
    cpus += cpuOf(String(limits.cpu ?? "0"));
    memory += memoryOf(String(limits.memory ?? "0"));
  }
  return { cpus: cpus * copies, memory: memory * copies };
}

interface InventoryItem {
  apiVersion: string;
  kind: string;
  name: string;
  resource: string;
}

const base = (apiVersion: string) => (apiVersion.includes("/") ? `/apis/${apiVersion}` : `/api/${apiVersion}`);
const objectPath = (item: Pick<InventoryItem, "apiVersion" | "resource" | "name">, namespace: string) => `${base(item.apiVersion)}/namespaces/${namespace}/${item.resource}/${item.name}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (object: Record<string, unknown>, path: string[]) => path.reduce<unknown>((value, key) => (isObject(value) ? value[key] : undefined), object);

export function appsFor(kube: KubeClient, config: KubernetesConfig) {
  const discovery = new Map<string, Map<string, { resource: string; namespaced: boolean }>>();
  const remove = (path: string) => kube.request("DELETE", path, { propagationPolicy: "Background" }, { allow404: true });

  /** kind → resource for one API group version, from the API server's discovery document. */
  const resourceFor = async (apiVersion: string, kind: string) => {
    let kinds = discovery.get(apiVersion);
    if (!kinds) {
      const list = await kube.request<{ resources?: { name: string; kind: string; namespaced: boolean }[] } | undefined>("GET", base(apiVersion), undefined, { allow404: true });
      if (!list) throw new HangarError("invalid_spec", `the cluster does not serve ${apiVersion}`, { path: "manifest" });
      kinds = new Map(list.resources?.filter((r) => !r.name.includes("/")).map((r) => [r.kind, { resource: r.name, namespaced: r.namespaced }]) ?? []);
      discovery.set(apiVersion, kinds);
    }
    const found = kinds.get(kind);
    if (!found) throw new HangarError("invalid_spec", `the cluster has no ${kind} in ${apiVersion}`, { path: "manifest" });
    return found;
  };

  /** Parse, check and stamp every object of a manifest for this zone and app. */
  const prepare = (manifest: string, zoneId: string, envId: string, app: string, namespace: string): KubeObject[] => {
    const docs = parseAllDocuments(manifest);
    const objects: KubeObject[] = [];
    const labels = { ...zoneLabels(zoneId, envId), "hangar.dev/app": app, "hangar.dev/managed": "true" };
    for (const doc of docs) {
      if (doc.errors.length) throw new HangarError("invalid_spec", `manifest: ${doc.errors[0]!.message}`, { path: "manifest" });
      const value = doc.toJS() as unknown;
      if (value === null || value === undefined) continue;
      const list = isObject(value) && value.kind === "List" && Array.isArray(value.items) ? (value.items as unknown[]) : [value];
      for (const item of list) {
        if (!isObject(item) || typeof item.apiVersion !== "string" || typeof item.kind !== "string" || !isObject(item.metadata) || typeof item.metadata.name !== "string") {
          throw new HangarError("invalid_spec", "every manifest object needs apiVersion, kind and metadata.name", { path: "manifest" });
        }
        const group = item.apiVersion.includes("/") ? item.apiVersion.split("/")[0]! : "";
        if (REFUSED_KINDS.has(item.kind) || REFUSED_GROUPS.has(group)) {
          throw new HangarError("policy_denied", `${item.kind} ${item.metadata.name}: a zone's access, quota and network policy are Hangar's, not an app's`, { path: "manifest" });
        }
        const metadata = item.metadata as Record<string, unknown>;
        if (metadata.namespace !== undefined && metadata.namespace !== namespace) {
          throw new HangarError("invalid_spec", `${item.kind} ${String(metadata.name)} names namespace ${String(metadata.namespace)}; an app lives in its zone (${namespace})`, { path: "manifest" });
        }
        const stamped = structuredClone(item) as Record<string, unknown> & KubeObject;
        stamped.metadata = { ...(stamped.metadata as object), namespace, labels: { ...((stamped.metadata as { labels?: Record<string, string> }).labels ?? {}), ...labels } } as unknown as KubeObject["metadata"];
        const templatePath = POD_TEMPLATE[item.kind];
        const template = item.kind === "Pod" ? stamped : templatePath ? at(stamped, templatePath) : undefined;
        if (isObject(template)) {
          if (template !== stamped) {
            const meta = (template.metadata ??= {}) as Record<string, unknown>;
            meta.labels = { ...((meta.labels as Record<string, string> | undefined) ?? {}), ...labels };
          }
          // The zone's quota covers cpu and memory: containers that set none get the defaults, so they fit. A
          // request left out takes the container's own limit, as Kubernetes does, so it is never above it.
          const spec = template === stamped ? stamped.spec : template.spec;
          for (const container of [...(((spec as { containers?: unknown[] } | undefined)?.containers ?? []) as Record<string, unknown>[]), ...(((spec as { initContainers?: unknown[] } | undefined)?.initContainers ?? []) as Record<string, unknown>[])]) {
            const resources = (container.resources ??= {}) as Record<string, Record<string, string> | undefined>;
            const given = { limits: resources.limits ?? {}, requests: resources.requests ?? {} };
            resources.limits = { ...config.zones.containerDefaults, ...given.limits };
            resources.requests = {
              cpu: given.requests.cpu ?? given.limits.cpu ?? config.zones.containerDefaults.cpu,
              memory: given.requests.memory ?? given.limits.memory ?? config.zones.containerDefaults.memory,
              ...given.requests,
            };
          }
        }
        objects.push(stamped);
      }
    }
    if (!objects.length) throw new HangarError("invalid_spec", "the manifest has no objects", { path: "manifest" });
    return objects;
  };

  const readInventory = async (zoneId: string, app: string, namespace: string): Promise<{ items: InventoryItem[]; deployedAt: string; footprint: { cpus: number; memory: number } } | undefined> => {
    const cm = await kube.request<KubeObject | undefined>("GET", `/api/v1/namespaces/${namespace}/configmaps/${inventoryName(zoneId, app)}`, undefined, { allow404: true });
    if (!cm) return undefined;
    const data = (cm as { data?: Record<string, string> }).data ?? {};
    return {
      items: JSON.parse(data.objects ?? "[]") as InventoryItem[],
      deployedAt: data.deployedAt ?? cm.metadata.creationTimestamp ?? "",
      footprint: JSON.parse(data.footprint ?? '{"cpus":0,"memory":0}') as { cpus: number; memory: number },
    };
  };

  const appNames = async (zoneId: string, namespace: string): Promise<string[]> => {
    const maps = await kube.request<{ items?: KubeObject[] }>("GET", `/api/v1/namespaces/${namespace}/configmaps?labelSelector=${encodeURIComponent(`hangar.dev/zone=${zoneId},hangar.dev/role=app-inventory`)}`);
    return (maps.items ?? []).map((m) => m.metadata.labels?.["hangar.dev/app"]).filter((n): n is string => !!n).sort();
  };

  /** Everything the zone's apps may use together, from their inventories, optionally leaving one out. */
  const footprint = async (zoneId: string, namespace: string, except?: string) => {
    let cpus = 0;
    let memory = 0;
    for (const name of await appNames(zoneId, namespace)) {
      if (name === except) continue;
      const f = (await readInventory(zoneId, name, namespace))?.footprint ?? { cpus: 0, memory: 0 };
      cpus += f.cpus;
      memory += f.memory;
    }
    return { cpus: Math.round(cpus * 1000) / 1000, memory };
  };

  const statusOf = (kind: string, object: KubeObject | undefined): { ready?: boolean; status?: string } => {
    if (!object) return { ready: false, status: "missing" };
    const st = (object.status ?? {}) as Record<string, unknown>;
    const spec = (object.spec ?? {}) as Record<string, unknown>;
    if (["Deployment", "StatefulSet", "ReplicaSet"].includes(kind)) {
      const want = Number(spec.replicas ?? 1);
      const ready = Number(st.readyReplicas ?? 0);
      return { ready: ready >= want, status: `${ready}/${want} ready` };
    }
    if (kind === "DaemonSet") return { ready: st.numberReady === st.desiredNumberScheduled, status: `${String(st.numberReady ?? 0)}/${String(st.desiredNumberScheduled ?? 0)} ready` };
    if (kind === "Job") return Number(st.succeeded ?? 0) > 0 ? { ready: true, status: "succeeded" } : Number(st.failed ?? 0) > 0 ? { ready: false, status: "failed" } : { ready: false, status: "running" };
    if (kind === "Pod") {
      const waiting = ((st.containerStatuses as { state?: { waiting?: { reason?: string } } }[] | undefined) ?? []).map((c) => c.state?.waiting?.reason).find(Boolean);
      const ready = ((st.conditions as { type: string; status: string }[] | undefined) ?? []).some((c) => c.type === "Ready" && c.status === "True");
      return { ready, status: waiting ?? String(st.phase ?? "Pending") };
    }
    return { ready: true, status: "applied" };
  };

  const view = async (zoneId: string, app: string, namespace: string): Promise<ZoneApp | undefined> => {
    const inventory = await readInventory(zoneId, app, namespace);
    if (!inventory) return undefined;
    const objects = await Promise.all(
      inventory.items.map(async (item) => {
        const live = await kube.request<KubeObject | undefined>("GET", objectPath(item, namespace), undefined, { allow404: true }).catch(() => undefined);
        return { kind: item.kind, name: item.name, ...statusOf(item.kind, live) };
      }),
    );
    // Pods of the app's workloads tell crash loops and image errors apart from still starting.
    const pods = await kube
      .request<{ items?: KubeObject[] }>("GET", `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`hangar.dev/zone=${zoneId},hangar.dev/app=${app}`)}`)
      .then((list) => list.items ?? [], () => [] as KubeObject[]);
    const broken = pods.map((p) => statusOf("Pod", p).status).find((s) => s && /BackOff|Err|Invalid|Failed/.test(s));
    const ready = objects.every((o) => o.ready !== false);
    return {
      name: app,
      state: broken ? "degraded" : ready ? "ready" : "deploying",
      objects,
      deployedAt: inventory.deployedAt,
      ...(broken ? { message: `a pod is ${broken}` } : {}),
    };
  };

  return {
    footprint,

    async deploy(zoneId: string, envId: string, app: string, manifest: string, namespace: string, now: string, size: ComputeSize): Promise<ZoneApp> {
      const objects = prepare(manifest, zoneId, envId, app, namespace);
      // The zone's size holds because Hangar is the only writer: it adds up every app before applying one.
      const mine = objects.reduce((sum, o) => {
        const f = footprintOf(o as unknown as Record<string, unknown>);
        return { cpus: sum.cpus + f.cpus, memory: sum.memory + f.memory };
      }, { cpus: 0, memory: 0 });
      const others = await footprint(zoneId, namespace, app);
      const cpus = Math.round((others.cpus + mine.cpus) * 1000) / 1000;
      const memory = others.memory + mine.memory;
      if (cpus > size.cpus || memory > parseSize(size.memory)) {
        throw new HangarError(
          "quota_exceeded",
          `the zone holds ${size.cpus} CPUs and ${size.memory}; with this app its apps would need ${cpus} CPUs and ${Math.ceil(memory / 1e6)}MB (limits × replicas). Lower the app's limits or replicas, or resize the zone`,
          { path: "manifest" },
        );
      }
      const items: InventoryItem[] = [];
      for (const object of objects) {
        const { resource, namespaced } = await resourceFor(object.apiVersion as string, object.kind as string);
        if (!namespaced) throw new HangarError("policy_denied", `${String(object.kind)} ${object.metadata.name} is cluster-scoped; an app lives in its zone's namespace`, { path: "manifest" });
        items.push({ apiVersion: object.apiVersion as string, kind: object.kind as string, name: object.metadata.name, resource });
      }
      const seen = new Set<string>();
      for (const item of items) {
        const key = `${item.kind}/${item.name}`;
        if (seen.has(key)) throw new HangarError("invalid_spec", `${key} appears twice in the manifest`, { path: "manifest" });
        seen.add(key);
      }
      // The inventory is written before anything is applied: an object is never live without being on it.
      const previous = (await readInventory(zoneId, app, namespace))?.items ?? [];
      const union = [...items, ...previous.filter((p) => !seen.has(`${p.kind}/${p.name}`))];
      const inventory = (list: InventoryItem[]) => ({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: inventoryName(zoneId, app), namespace, labels: { ...zoneLabels(zoneId, envId), "hangar.dev/app": app, "hangar.dev/role": "app-inventory" } },
        data: { objects: JSON.stringify(list), deployedAt: now, footprint: JSON.stringify(mine) },
      });
      await kube.request("PATCH", `/api/v1/namespaces/${namespace}/configmaps/${inventoryName(zoneId, app)}?fieldManager=hangar&force=true`, inventory(union), APPLY);
      for (const [i, object] of objects.entries()) {
        await kube.request("PATCH", `${objectPath(items[i]!, namespace)}?fieldManager=hangar&force=true`, object, APPLY);
      }
      // What the new manifest no longer lists goes, then the inventory is exactly what is live.
      for (const gone of previous.filter((p) => !seen.has(`${p.kind}/${p.name}`))) await remove(objectPath(gone, namespace));
      await kube.request("PATCH", `/api/v1/namespaces/${namespace}/configmaps/${inventoryName(zoneId, app)}?fieldManager=hangar&force=true`, inventory(items), APPLY);
      return (await view(zoneId, app, namespace))!;
    },

    async list(zoneId: string, namespace: string): Promise<ZoneApp[]> {
      const names = await appNames(zoneId, namespace);
      return (await Promise.all(names.map((name) => view(zoneId, name, namespace)))).filter((a): a is ZoneApp => !!a);
    },

    async remove(zoneId: string, app: string, namespace: string): Promise<string[]> {
      const inventory = await readInventory(zoneId, app, namespace);
      if (!inventory) return [];
      for (const item of inventory.items) await remove(objectPath(item, namespace));
      await remove(`/api/v1/namespaces/${namespace}/configmaps/${inventoryName(zoneId, app)}`);
      return inventory.items.map((item) => `${item.kind}/${item.name}`);
    },

    async logs(zoneId: string, app: string, namespace: string, tail: number) {
      const pods = (await kube.request<{ items?: KubeObject[] }>("GET", `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`hangar.dev/zone=${zoneId},hangar.dev/app=${app}`)}`)).items ?? [];
      const sources: { source: string; lines: string[] }[] = [];
      for (const pod of pods.filter((p) => !p.metadata.deletionTimestamp).slice(0, 5)) {
        for (const container of ((pod.spec as { containers?: { name: string }[] } | undefined)?.containers ?? []).slice(0, 4)) {
          const text = await kube
            .request<string>("GET", `/api/v1/namespaces/${namespace}/pods/${pod.metadata.name}/log?${new URLSearchParams({ container: container.name, tailLines: String(tail) })}`, undefined, { raw: true })
            .catch((error: unknown) => `(no logs: ${(error as Error).message})`);
          sources.push({ source: `${pod.metadata.name}/${container.name}`, lines: text.split("\n").filter((l) => l !== "") });
        }
      }
      return { sources };
    },
  };
}
