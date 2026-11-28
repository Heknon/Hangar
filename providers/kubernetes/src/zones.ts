import { existsSync, readFileSync } from "node:fs";
import { HangarError, zoneLabels, type ParsedRequest, type VerbResponseInput, computeSize, type ComputeSize, type ZoneSize, type ZoneTarget } from "@hangar/protocol";
import { parseSize } from "@hangar/core";
import type { KubernetesConfig } from "./config.ts";
import type { KubeClient, KubeObject } from "./kube.ts";
import { LABEL, objectName, ownerHash, paths } from "./manifests.ts";
import { appsFor } from "./zone-apps.ts";

/**
 * What a zone's own credentials may do in its namespace: look, follow logs, exec and port-forward. Writing
 * goes through Hangar (zoneDeploy), so Hangar's inventory is everything there is to remove.
 */
export const DEBUG_RULES = [
  {
    apiGroups: [""],
    resources: ["pods", "services", "endpoints", "configmaps", "secrets", "persistentvolumeclaims", "events", "serviceaccounts", "replicationcontrollers"],
    verbs: ["get", "list", "watch"],
  },
  { apiGroups: ["apps"], resources: ["deployments", "replicasets", "statefulsets", "daemonsets"], verbs: ["get", "list", "watch"] },
  { apiGroups: ["batch"], resources: ["jobs", "cronjobs"], verbs: ["get", "list", "watch"] },
  { apiGroups: ["networking.k8s.io"], resources: ["ingresses"], verbs: ["get", "list", "watch"] },
  { apiGroups: ["autoscaling"], resources: ["horizontalpodautoscalers"], verbs: ["get", "list", "watch"] },
  { apiGroups: ["discovery.k8s.io"], resources: ["endpointslices"], verbs: ["get", "list", "watch"] },
  { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
  { apiGroups: [""], resources: ["pods/exec", "pods/portforward"], verbs: ["create", "get"] },
];

/**
 * `namespace` zones. Dynamic: a namespace (or, on OpenShift, a project) made for the zone and deleted with
 * it. Fixed: a namespace that already exists, where only the zone's own objects (labelled) are cleaned up.
 * Either way the zone gets a ServiceAccount bound to a ClusterRole in that namespace only, a ResourceQuota
 * (its size), NetworkPolicies, and the environment's pod an extra egress policy to reach it and the API server.
 */

const MERGE = { contentType: "application/merge-patch+json" };
const IN_CLUSTER_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";

export const zoneObjectName = (zoneId: string) => `hangar-zone-${zoneId}`;
export const zoneNamespaceName = (config: KubernetesConfig, zoneId: string) => `${config.zones.namespacePrefix}${zoneId.replace(/^z-/, "")}`;
export const envZonePolicyName = (envId: string, zoneId: string) => `${objectName(envId)}-${zoneId}`;

/** What a fixed namespace's sweep looks at: everything a zone usually creates. Kinds the cluster lacks are skipped. */
const SWEPT: { path: (ns: string) => string; kind: string }[] = [
  { kind: "Deployment", path: (ns) => `/apis/apps/v1/namespaces/${ns}/deployments` },
  { kind: "StatefulSet", path: (ns) => `/apis/apps/v1/namespaces/${ns}/statefulsets` },
  { kind: "DaemonSet", path: (ns) => `/apis/apps/v1/namespaces/${ns}/daemonsets` },
  { kind: "ReplicaSet", path: (ns) => `/apis/apps/v1/namespaces/${ns}/replicasets` },
  { kind: "Job", path: (ns) => `/apis/batch/v1/namespaces/${ns}/jobs` },
  { kind: "CronJob", path: (ns) => `/apis/batch/v1/namespaces/${ns}/cronjobs` },
  { kind: "Pod", path: (ns) => `/api/v1/namespaces/${ns}/pods` },
  { kind: "Service", path: (ns) => `/api/v1/namespaces/${ns}/services` },
  { kind: "ConfigMap", path: (ns) => `/api/v1/namespaces/${ns}/configmaps` },
  { kind: "Secret", path: (ns) => `/api/v1/namespaces/${ns}/secrets` },
  { kind: "PersistentVolumeClaim", path: (ns) => `/api/v1/namespaces/${ns}/persistentvolumeclaims` },
  { kind: "Ingress", path: (ns) => `/apis/networking.k8s.io/v1/namespaces/${ns}/ingresses` },
  { kind: "Route", path: (ns) => `/apis/route.openshift.io/v1/namespaces/${ns}/routes` },
];

const quantity = (size: string) => `${Math.ceil(parseSize(size) / 1e6)}M`;

export function quotaSpec(size: ComputeSize) {
  return {
    hard: {
      "requests.cpu": String(size.cpus),
      "limits.cpu": String(size.cpus),
      "requests.memory": quantity(size.memory),
      "limits.memory": quantity(size.memory),
      ...(size.pods !== undefined ? { pods: String(size.pods) } : {}),
    },
  };
}

export interface ZoneDeps {
  kube: KubeClient;
  config: KubernetesConfig;
  now: () => number;
}

export function zoneHandlers({ kube, config, now }: ZoneDeps) {
  const ns = config.namespace;
  const z = config.zones;
  const get = (path: string) => kube.request("GET", path, undefined, { allow404: true }) as Promise<KubeObject | undefined>;
  const remove = (path: string) => kube.request("DELETE", path, { propagationPolicy: "Background" }, { allow404: true });
  const createOrKeep = async (collection: string, object: KubeObject) => {
    try {
      return await kube.request("POST", collection, object);
    } catch (error) {
      if (error instanceof HangarError && error.code === "conflict") return undefined;
      throw error;
    }
  };

  /** The zone's record lives on its ServiceAccount: target, environment and namespace, so every later verb can find it. */
  const findZone = async (zoneId: string): Promise<{ namespace: string; target: ZoneTarget; envId: string; size: ZoneSize } | undefined> => {
    const candidates = [zoneNamespaceName(config, zoneId), ...z.fixedNamespaces];
    for (const namespace of candidates) {
      const sa = await get(`/api/v1/namespaces/${namespace}/serviceaccounts/${zoneObjectName(zoneId)}`).catch(() => undefined);
      const a = sa?.metadata.annotations;
      if (sa && a?.["hangar.dev/zone-target"]) {
        return { namespace, target: JSON.parse(a["hangar.dev/zone-target"]) as ZoneTarget, envId: a["hangar.dev/zone-env"] ?? "", size: JSON.parse(a["hangar.dev/zone-size"] ?? '{"cpus":1,"memory":"1gb"}') as ZoneSize };
      }
    }
    return undefined;
  };
  const mustFind = async (zoneId: string) => {
    const found = await findZone(zoneId);
    if (!found) throw new HangarError("not_found", `zone ${zoneId} not found`);
    return found;
  };

  const caPem = (): string => {
    if (z.apiServerCa) return z.apiServerCa.includes("-----BEGIN") ? z.apiServerCa : readFileSync(z.apiServerCa, "utf8");
    if (existsSync(IN_CLUSTER_CA)) return readFileSync(IN_CLUSTER_CA, "utf8");
    throw new HangarError("backend_unavailable", "zones need the API server's CA for environments: set zones.apiServerCa in the kubernetes provider config");
  };

  const apps = appsFor(kube, config);

  const dnsRule = {
    to: [{ ...(config.dns.namespaceSelector ? { namespaceSelector: { matchLabels: config.dns.namespaceSelector } } : {}), ...(config.dns.podSelector ? { podSelector: { matchLabels: config.dns.podSelector } } : {}) }],
    ports: config.dns.ports.flatMap((port) => [
      { protocol: "UDP", port },
      { protocol: "TCP", port },
    ]),
  };

  return {
    async zoneCreate({ zoneId, envId, owner, target, size: asked, env }: ParsedRequest<"zoneCreate">): Promise<VerbResponseInput<"zoneCreate">> {
      const size = computeSize(asked, "namespace");
      const labels = { ...zoneLabels(zoneId, envId), [LABEL.managed]: "true", [LABEL.ownerHash]: ownerHash(owner) };
      // A namespace made for the zone: no privileged pods, host paths or host networking in it.
      const podSecurity: Record<string, string> = z.podSecurity === "off" ? {} : { "pod-security.kubernetes.io/enforce": z.podSecurity };
      const warnings: string[] = [];
      let namespace: string;
      if (target.mode === "dynamic") {
        if (z.dynamic === "off") throw new HangarError("unsupported_field", "this kubernetes provider does not make namespaces for zones (zones.dynamic is off)", { path: "zones" });
        namespace = zoneNamespaceName(config, zoneId);
        if (z.dynamic === "projectrequest") {
          // OpenShift: any user may request a project (unless self-provisioning is off) and becomes its admin.
          await createOrKeep("/apis/project.openshift.io/v1/projectrequests", {
            apiVersion: "project.openshift.io/v1",
            kind: "ProjectRequest",
            metadata: { name: namespace },
            displayName: `Hangar zone ${zoneId}`,
            description: `Zone for environment ${envId}`,
          } as KubeObject);
          await kube.request("PATCH", `/api/v1/namespaces/${namespace}`, { metadata: { labels: { ...labels, ...podSecurity } } }, MERGE).catch(() => warnings.push("could not label the project's namespace; it is tracked by name"));
        } else {
          await createOrKeep("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, ...podSecurity } } });
        }
      } else {
        if (!z.fixedNamespaces.includes(target.namespace)) {
          throw new HangarError("policy_denied", `namespace ${target.namespace} is not one this provider may put zones in (zones.fixedNamespaces)`, { path: "zones" });
        }
        namespace = target.namespace;
      }

      const name = zoneObjectName(zoneId);
      const at = `/api/v1/namespaces/${namespace}`;
      await createOrKeep(`${at}/serviceaccounts`, {
        apiVersion: "v1",
        kind: "ServiceAccount",
        metadata: { name, labels, annotations: { "hangar.dev/zone-target": JSON.stringify(target), "hangar.dev/zone-env": envId, "hangar.dev/zone-size": JSON.stringify(size) } },
        automountServiceAccountToken: false,
      } as KubeObject);
      await createOrKeep(`/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/roles`, { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: { name, labels }, rules: DEBUG_RULES } as KubeObject);
      await createOrKeep(`/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings`, {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: { name, labels },
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name },
        subjects: [{ kind: "ServiceAccount", name, namespace }],
      } as KubeObject);
      // A backstop only: Hangar checks every deploy against the zone's size itself. Namespace admins may not set
      // their own quota (Kubernetes' admin role has no resourcequotas create), so a fixed zone often has none.
      await createOrKeep(`${at}/resourcequotas`, { apiVersion: "v1", kind: "ResourceQuota", metadata: { name, labels }, spec: quotaSpec(size) }).catch((error: unknown) => {
        if (!(error instanceof HangarError && error.code === "forbidden")) throw error;
      });
      if (target.mode === "dynamic") {
        // A quota on cpu and memory refuses pods that set no resources; give them modest defaults.
        await createOrKeep(`${at}/limitranges`, {
          apiVersion: "v1",
          kind: "LimitRange",
          metadata: { name, labels },
          spec: { limits: [{ type: "Container", default: z.containerDefaults, defaultRequest: z.containerDefaults }] },
        });
      }
      // Inside the zone: its own pods, and the environment's pod, may reach it; out: DNS, itself and zones.egress.
      const zonePods = target.mode === "dynamic" ? {} : { matchLabels: { "hangar.dev/zone": zoneId } };
      const fromEnv = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": ns } }, podSelector: { matchLabels: { [LABEL.envId]: envId } } };
      await createOrKeep(`/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`, {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name, labels },
        spec: {
          podSelector: zonePods,
          policyTypes: ["Ingress", "Egress"],
          ingress: [{ from: [{ podSelector: zonePods }, fromEnv] }],
          egress: [dnsRule, { to: [{ podSelector: zonePods }] }, ...z.egress.map((rule) => ({ to: [{ ipBlock: { cidr: rule.cidr } }], ...(rule.ports.length ? { ports: rule.ports.map((port) => ({ protocol: "TCP", port })) } : {}) }))],
        },
      });
      // The environment's pod: egress to the zone and to the API server, as long as the zone lives. An environment
      // somewhere else (SSH, Docker, another cluster) reaches the zone through the API server, so none is needed.
      if (env?.local !== false) await createOrKeep(paths.networkPolicies(ns), {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: envZonePolicyName(envId, zoneId), namespace: ns, labels: { [LABEL.managed]: "true", "hangar.dev/zone": zoneId, "hangar.dev/zone-env": envId } },
        spec: {
          podSelector: { matchLabels: { [LABEL.envId]: envId } },
          policyTypes: ["Egress"],
          egress: [
            { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } }, ...(target.mode === "fixed" ? { podSelector: zonePods } : {}) }] },
            ...z.apiServerEgress.map((rule) => ({ to: [{ ipBlock: { cidr: rule.cidr } }], ...(rule.ports.length ? { ports: rule.ports.map((port) => ({ protocol: "TCP", port })) } : {}) })),
          ],
        },
      });
      return { zoneId, handle: namespace, state: "ready", warnings };
    },

    async zoneDeploy({ zoneId, app, manifest }: ParsedRequest<"zoneDeploy">): Promise<VerbResponseInput<"zoneDeploy">> {
      const { namespace, envId, size } = await mustFind(zoneId);
      return apps.deploy(zoneId, envId, app, manifest, namespace, new Date(now()).toISOString(), computeSize(size, "namespace"));
    },

    async zoneApps({ zoneId }: ParsedRequest<"zoneApps">): Promise<VerbResponseInput<"zoneApps">> {
      const { namespace } = await mustFind(zoneId);
      return { items: await apps.list(zoneId, namespace) };
    },

    async zoneRemoveApp({ zoneId, app }: ParsedRequest<"zoneRemoveApp">): Promise<VerbResponseInput<"zoneRemoveApp">> {
      const { namespace } = await mustFind(zoneId);
      return { removed: await apps.remove(zoneId, app, namespace) };
    },

    async zoneLogs({ zoneId, app, tail }: ParsedRequest<"zoneLogs">): Promise<VerbResponseInput<"zoneLogs">> {
      const { namespace } = await mustFind(zoneId);
      return apps.logs(zoneId, app, namespace, tail);
    },

    async zoneResize({ zoneId, size: asked }: ParsedRequest<"zoneResize">): Promise<VerbResponseInput<"zoneResize">> {
      const size = computeSize(asked, "namespace");
      const { namespace } = await mustFind(zoneId);
      const used = await apps.footprint(zoneId, namespace);
      if (used.cpus > size.cpus || used.memory > parseSize(size.memory)) {
        throw new HangarError("conflict", `the zone's apps already use ${used.cpus} CPUs and ${Math.ceil(used.memory / 1e6)}MB; remove or shrink apps before making it smaller`, { path: "size" });
      }
      await kube.request("PATCH", `/api/v1/namespaces/${namespace}/serviceaccounts/${zoneObjectName(zoneId)}`, { metadata: { annotations: { "hangar.dev/zone-size": JSON.stringify(size) } } }, MERGE);
      await kube.request("PATCH", `/api/v1/namespaces/${namespace}/resourcequotas/${zoneObjectName(zoneId)}`, { spec: quotaSpec(size) }, MERGE).catch(() => undefined);
      return { state: "ready" };
    },

    async zoneDelete({ zoneId }: ParsedRequest<"zoneDelete">): Promise<VerbResponseInput<"zoneDelete">> {
      const found = await findZone(zoneId);
      if (!found) return { state: "deleted" };
      const { namespace, target, envId } = found;
      // Every app first, by its inventory: that is the promise, in a shared namespace as in its own.
      const removed: string[] = [];
      for (const app of await apps.list(zoneId, namespace)) {
        await apps.remove(zoneId, app.name, namespace);
        removed.push(app.name);
      }
      await remove(`${paths.networkPolicies(ns)}/${envZonePolicyName(envId, zoneId)}`);
      if (target.mode === "dynamic") {
        if (z.dynamic === "projectrequest") await remove(`/apis/project.openshift.io/v1/projects/${namespace}`);
        else await remove(`/api/v1/namespaces/${namespace}`);
        return { state: "deleted", removed };
      }
      // A backstop after the inventory: anything still carrying the zone's label (only Hangar writes it).
      const selector = encodeURIComponent(`hangar.dev/zone=${zoneId}`);
      for (const kind of SWEPT) {
        const list = await kube.request<{ items?: KubeObject[] } | undefined>("GET", `${kind.path(namespace)}?labelSelector=${selector}`, undefined, { allow404: true }).catch(() => undefined);
        for (const item of list?.items ?? []) await remove(`${kind.path(namespace)}/${item.metadata.name}`);
      }
      const name = zoneObjectName(zoneId);
      await Promise.all([
        remove(`/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies/${name}`),
        // Forbidden here means the provider could not have made one (namespace admins cannot set quotas).
        remove(`/api/v1/namespaces/${namespace}/resourcequotas/${name}`).catch((error: unknown) => {
          if (!(error instanceof HangarError && error.code === "forbidden")) throw error;
        }),
        remove(`/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${name}`),
        remove(`/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/roles/${name}`),
      ]);
      await remove(`/api/v1/namespaces/${namespace}/serviceaccounts/${name}`);
      return { state: "deleted", removed };
    },

    async zoneStatus({ zoneId }: ParsedRequest<"zoneStatus">): Promise<VerbResponseInput<"zoneStatus">> {
      const found = await findZone(zoneId);
      if (!found) return { zoneId, state: "deleted" };
      const quota = await get(`/api/v1/namespaces/${found.namespace}/resourcequotas/${zoneObjectName(zoneId)}`);
      const used = (quota?.status as { used?: Record<string, string> } | undefined)?.used ?? {};
      const cpu = used["requests.cpu"];
      return {
        zoneId,
        state: "ready",
        handle: found.namespace,
        used: {
          ...(cpu ? { cpus: cpu.endsWith("m") ? Number(cpu.slice(0, -1)) / 1000 : Number(cpu) } : {}),
          ...(used["requests.memory"] ? { memory: used["requests.memory"] } : {}),
          ...(used.pods ? { pods: Number(used.pods) } : {}),
        },
      };
    },

    /** A short-lived token for the zone's ServiceAccount (TokenRequest), as a kubeconfig for that namespace only. */
    async zoneCredentials({ zoneId }: ParsedRequest<"zoneCredentials">): Promise<VerbResponseInput<"zoneCredentials">> {
      const { namespace } = await mustFind(zoneId);
      const name = zoneObjectName(zoneId);
      const response = await kube.request<{ status?: { token?: string; expirationTimestamp?: string } }>("POST", `/api/v1/namespaces/${namespace}/serviceaccounts/${name}/token`, {
        apiVersion: "authentication.k8s.io/v1",
        kind: "TokenRequest",
        spec: { expirationSeconds: z.tokenTtlSeconds },
      });
      const token = response.status?.token;
      if (!token) throw new HangarError("backend_unavailable", `the API server returned no token for zone ${zoneId}`);
      const expiresAt = response.status?.expirationTimestamp ?? new Date(now() + z.tokenTtlSeconds * 1000).toISOString();
      const ca = Buffer.from(caPem()).toString("base64");
      const kubeconfig = [
        "apiVersion: v1",
        "kind: Config",
        `current-context: ${name}`,
        "clusters:",
        `  - name: ${name}`,
        "    cluster:",
        `      server: ${z.apiServer}`,
        `      certificate-authority-data: ${ca}`,
        "users:",
        `  - name: ${name}`,
        "    user:",
        `      token: ${token}`,
        "contexts:",
        `  - name: ${name}`,
        "    context:",
        `      cluster: ${name}`,
        `      user: ${name}`,
        `      namespace: ${namespace}`,
        "",
      ].join("\n");
      return { kind: "kubeconfig", kubeconfig, namespace, expiresAt };
    },
  };
}
