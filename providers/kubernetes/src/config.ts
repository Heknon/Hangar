import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { Arch, HangarError, Region } from "@hangar/protocol";

const LabelMap = z.record(z.string(), z.string());
const Selector = z.strictObject({ namespaceSelector: LabelMap.optional(), podSelector: LabelMap.optional() });

const CIDR = /^[0-9a-fA-F:.]+\/\d{1,3}$/;

/**
 * One egress rule. NetworkPolicy matches IP blocks only, so a hostname needs the operator to
 * supply the CIDRs it resolves to: `{ host: "github.com", cidrs: ["140.82.112.0/20"], ports: [443] }`.
 * The string form is `CIDR` or `CIDR:port[,port]`.
 */
const EgressRule = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const match = /^([0-9a-fA-F:.]+\/\d{1,3})(?::(\d+(?:,\d+)*))?$/.exec(value);
    return match ? { cidrs: [match[1]], ports: match[2] ? match[2].split(",").map(Number) : [] } : { host: value, cidrs: [] };
  },
  z.strictObject({
    host: z.string().optional(),
    cidrs: z.array(z.string().regex(CIDR, "expected a CIDR like 10.0.0.0/8")).min(1, "NetworkPolicy matches IPs only: give a CIDR, or { host, cidrs, ports } for a hostname"),
    ports: z.array(z.number().int().min(1).max(65535)).default([]),
  }),
);
export type EgressRule = z.output<typeof EgressRule>;

export const KubernetesConfig = z.strictObject({
  /** Kubeconfig path; omitted means the in-cluster service account, then $KUBECONFIG / ~/.kube/config. */
  kubeconfig: z.string().optional(),
  context: z.string().optional(),
  namespace: z.string().default("hangar"),
  /** Where the cluster is, as a portable region (`eu-de`); environments asking for another are refused. */
  region: Region.optional(),
  /**
   * Environment networks (next.md section 19): a name for the cluster's pod network, so the broker lets two
   * environments here (or on another provider naming the same network) dial each other's control runtime at its
   * Service instead of through the gateway. Each environment's NetworkPolicy then lets the namespace's other
   * environments in on the control port alone (Noise and the broker's peer token guard it, as through the
   * gateway). Unset: always relayed, and no pod-to-pod rule.
   */
  directNetwork: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/).optional(),
  /**
   * The architectures of the cluster's nodes. A spec asking for one of these gets a `kubernetes.io/arch` node
   * selector; one asking for another is refused. Empty (the default): the provider cannot promise one.
   */
  architectures: z.array(Arch).default([]),
  bundleImage: z.string().min(1),
  bundleImagePullPolicy: z.enum(["Always", "IfNotPresent", "Never"]).default("IfNotPresent"),
  /**
   * How the bundle init container copies the bundle into the shared emptyDir (mounted at /mnt/hangar).
   * Default: the bundle's core plus only the components the image probe found missing (/mnt/hangar/.image).
   */
  bundleCopyCommand: z.array(z.string()).optional(),
  imagePullPolicy: z.enum(["Always", "IfNotPresent", "Never"]).default("IfNotPresent"),
  imagePullSecrets: z.array(z.string()).default([]),
  storageClass: z.string().optional(),
  /** Disk size when the spec has no hostRequirements.storage. */
  defaultStorage: z.string().default("10gb"),
  /** OpenShift restricted SCC / PSA restricted: run as the image (or assigned) user, no root. */
  restricted: z.boolean().default(false),
  /** With `restricted`, the uid to run as on clusters that do not assign one (vanilla PSA). */
  runAsUser: z.number().int().optional(),
  /** Capabilities init keeps when running as root (all others are dropped). */
  rootCapabilities: z.array(z.string()).default(["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"]),
  /** policy runtime.isolation: "sandboxed" sets runtimeClassName. */
  isolation: z.enum(["standard", "sandboxed"]).default("standard"),
  runtimeClassName: z.string().default("gvisor"),
  gpuResource: z.string().default("nvidia.com/gpu"),
  /** Hangar template name → warm pool size. Environments of those templates claim an idle pod (and its disk) when one is ready. */
  warmPools: z.record(z.string(), z.strictObject({ replicas: z.number().int().min(0) })).default({}),
  /** Network profile name → egress allowlist. DNS is always allowed. */
  networkProfiles: z.record(z.string(), z.strictObject({ egress: z.array(EgressRule).default([]) })).default({}),
  /** Profile for specs that name none; unset means DNS only. */
  defaultNetworkProfile: z.string().optional(),
  /** Who may reach environments (the gateway). */
  gateway: Selector.default({
    namespaceSelector: { "kubernetes.io/metadata.name": "hangar" },
    podSelector: { "app.kubernetes.io/name": "hangar-gateway" },
  }),
  /** Where DNS lives; OpenShift: openshift-dns / dns.operator.openshift.io/daemonset-dns=default, port 5353. */
  dns: Selector.extend({ ports: z.array(z.number().int()).default([53]) }).default({
    namespaceSelector: { "kubernetes.io/metadata.name": "kube-system" },
    podSelector: { "k8s-app": "kube-dns" },
    ports: [53],
  }),
  /** How long resume waits for a paused environment's old pod to go before creating the new one. */
  suspendTimeoutSeconds: z.number().positive().default(120),
  suspendPollMs: z.number().int().positive().default(1000),
  /** Egress every environment gets regardless of network profile, e.g. the broker for forge tokens. */
  brokerEgress: z.array(z.strictObject({ cidr: z.string().regex(CIDR, "expected a CIDR like 10.0.0.0/8"), ports: z.array(z.number().int().min(1).max(65535)).default([]) })).default([]),
  /** Zones (`namespace` kind): extra namespaces environments may request, within broker policy. Off unless configured. */
  zones: z
    .strictObject({
      /** `namespace` needs a ClusterRole that creates namespaces and binds `dynamicRole` in them; `projectrequest` is OpenShift self-provisioning. */
      dynamic: z.enum(["off", "namespace", "projectrequest"]).default("off"),
      namespacePrefix: z.string().regex(/^[a-z0-9-]*$/).default("hangar-z-"),
      /** Pre-existing namespaces zones may use (policy picks among them); the provider must be admin there. */
      fixedNamespaces: z.array(z.string()).default([]),
      /** Pod Security level for namespaces made for zones; `off` leaves it to the cluster. */
      podSecurity: z.enum(["off", "baseline", "restricted"]).default("baseline"),
      /** The API server as environments reach it, and its CA (PEM or a path; defaults to the in-cluster CA). */
      apiServer: z.string().default("https://kubernetes.default.svc"),
      apiServerCa: z.string().optional(),
      /** Environments with a zone may reach the API server here (NetworkPolicy matches IPs only). */
      apiServerEgress: z.array(z.strictObject({ cidr: z.string().regex(CIDR), ports: z.array(z.number().int()).default([443, 6443]) })).default([]),
      /** Where zone pods may connect besides DNS and their own zone. */
      egress: z.array(z.strictObject({ cidr: z.string().regex(CIDR), ports: z.array(z.number().int()).default([]) })).default([]),
      containerDefaults: z.strictObject({ cpu: z.string(), memory: z.string() }).default({ cpu: "250m", memory: "256Mi" }),
      tokenTtlSeconds: z.number().int().min(600).max(86_400).default(3600),
    })
    .default({ dynamic: "off", namespacePrefix: "hangar-z-", fixedNamespaces: [], podSecurity: "baseline", apiServer: "https://kubernetes.default.svc", apiServerEgress: [], egress: [], containerDefaults: { cpu: "250m", memory: "256Mi" }, tokenTtlSeconds: 3600 }),
  /** Fallback ws ports by runtime name, used when bootstrap.json cannot be read. */
  runtimePorts: z.record(z.string(), z.number().int()).default({}),
});
export type KubernetesConfig = z.output<typeof KubernetesConfig>;
export type KubernetesConfigInput = z.input<typeof KubernetesConfig>;

/** What `kind: openshift` means on top of the plain Kubernetes defaults: the restricted SCC and OpenShift's DNS. */
export const OPENSHIFT_DEFAULTS = {
  restricted: true,
  dns: {
    namespaceSelector: { "kubernetes.io/metadata.name": "openshift-dns" },
    podSelector: { "dns.operator.openshift.io/daemonset-dns": "default" },
    ports: [5353],
  },
} satisfies Partial<KubernetesConfigInput>;

export function parseConfig(value: unknown, source = "kubernetes provider config"): KubernetesConfig {
  const parsed = KubernetesConfig.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HangarError("invalid_spec", `${source}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  return parsed.data;
}

/** YAML or JSON file; `HANGAR_K8S_*` env vars fill in the common fields. */
export function loadConfig(path: string | undefined, env: NodeJS.ProcessEnv = process.env): KubernetesConfig {
  const file = path ? (parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
  const fromEnv = Object.fromEntries(
    (
      [
        ["kubeconfig", env.HANGAR_K8S_KUBECONFIG],
        ["context", env.HANGAR_K8S_CONTEXT],
        ["namespace", env.HANGAR_K8S_NAMESPACE],
        ["bundleImage", env.HANGAR_K8S_BUNDLE_IMAGE],
        ["storageClass", env.HANGAR_K8S_STORAGE_CLASS],
        ["directNetwork", env.HANGAR_K8S_DIRECT_NETWORK],
      ] as const
    ).filter(([, v]) => v),
  );
  return parseConfig({ ...fromEnv, ...file }, path ?? "environment");
}
