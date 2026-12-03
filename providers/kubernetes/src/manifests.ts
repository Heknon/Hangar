import { CONTROL_PORT, HangarError, type AssertionConfig, type EnvironmentTelemetry, type GitCredential, type HangarAccess, type ResolvedSpec, type RuntimeRequest } from "@hangar/protocol";
import { COMPONENT_COMMANDS, canonicalJson, componentsScript, neededComponents, parseSize, sha256 } from "@hangar/core";
import type { KubernetesConfig } from "./config.ts";
import type { KubeObject } from "./kube.ts";

/**
 * Plain, namespaced Kubernetes objects only: Pods, PersistentVolumeClaims, Secrets, Services and
 * NetworkPolicies. No CRDs and no cluster-scoped rights, so a namespace admin can run Hangar.
 */
export const paths = {
  secrets: (ns: string) => `/api/v1/namespaces/${ns}/secrets`,
  services: (ns: string) => `/api/v1/namespaces/${ns}/services`,
  pods: (ns: string) => `/api/v1/namespaces/${ns}/pods`,
  pvcs: (ns: string) => `/api/v1/namespaces/${ns}/persistentvolumeclaims`,
  networkPolicies: (ns: string) => `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`,
};

export const LABEL = {
  managed: "hangar.dev/managed",
  envId: "hangar.dev/env-id",
  ownerHash: "hangar.dev/owner-hash",
  shape: "hangar.dev/shape",
  /** On warm pods and their disks until an environment claims them. */
  pool: "hangar.dev/pool",
  /** `environment`, `disk`, `volume`, `pool` or `cleanup`: what a managed object is for. */
  role: "hangar.dev/role",
  /** On an environment's pod: the claim it mounts, so exclusive volumes can tell they are busy. */
  volume: "hangar.dev/volume",
  /** On a cleanup pod: the environment whose directory it removes from a shared volume. */
  cleanupOf: "hangar.dev/cleanup-of",
} as const;

export const ANNOTATION = {
  owner: "hangar.dev/owner",
  requestId: "hangar.dev/request-id",
  specHash: "hangar.dev/spec-hash",
  labels: "hangar.dev/labels",
  runtimes: "hangar.dev/runtimes",
  /** The environment's pod, when it has one (a claimed warm pod keeps its pool name). */
  pod: "hangar.dev/pod",
  /** The environment's PersistentVolumeClaim, when it is persistent. */
  disk: "hangar.dev/disk",
  /** The environment's directory on a shared volume, e.g. `envs/env-abc/`. */
  diskPrefix: "hangar.dev/disk-prefix",
  /** `running` or `paused`: what the last resume or pause asked for. */
  desired: "hangar.dev/desired",
  /** `exec` when the current pod receives inputs.json through exec (a claimed warm pod). */
  delivery: "hangar.dev/delivery",
  /** Why the API server refused the environment's last pod (quota, SCC, PodSecurity), until the next start. */
  podError: "hangar.dev/pod-error",
  /** Where it runs (region, arch, capacity), as JSON: what status reports. */
  placement: "hangar.dev/placement",
} as const;

export const MAIN = "workspace";
export const PROBE = "hangar-probe";
export const RUN_DIR = "/run/hangar";
export const INPUTS_MOUNT = `${RUN_DIR}/inputs`;
export const DISK = "hangar-disk";
/** Marker the provider writes next to inputs.json when it delivers them through exec. */
export const DELIVERED = `${RUN_DIR}/.inputs-delivered`;

export const objectName = (envId: string) => `hangar-${envId}`;
export const inputsSecretName = (envId: string) => `hangar-${envId}-inputs`;
export const diskName = (podName: string) => `${podName}-disk`;
export const ownerHash = (owner: string) => sha256(owner).slice(0, 16);

export interface EnvIdentity {
  envId: string;
  owner: string;
  requestId: string;
  specHash: string;
  labels: Record<string, string>;
  runtimes: RuntimeRequest[];
}

export const envLabels = (envId: string, owner: string) => ({ [LABEL.managed]: "true", [LABEL.envId]: envId, [LABEL.ownerHash]: ownerHash(owner) });

export function identityMetadata(id: EnvIdentity) {
  return {
    labels: { ...envLabels(id.envId, id.owner), [LABEL.role]: "environment" },
    annotations: {
      [ANNOTATION.owner]: id.owner,
      [ANNOTATION.requestId]: id.requestId,
      [ANNOTATION.specHash]: id.specHash,
      [ANNOTATION.labels]: JSON.stringify(id.labels),
      [ANNOTATION.runtimes]: JSON.stringify(id.runtimes),
    },
  };
}

/** Bytes in a Kubernetes quantity (`1Gi`, `500M`, `1000000000`). */
export function quantityBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([KMGTPE]i?|k)?$/.exec(value.trim());
  if (!match) return 0;
  const units: Record<string, number> = { k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
  return Number(match[1]) * (match[2] ? units[match[2]]! : 1);
}

const quantity = (size: string) => `${Math.ceil(parseSize(size) / 1e6)}M`;

/** Fields the pod is built from; anything else in the spec is handled by bootstrap. */
export function podInputs(spec: ResolvedSpec, config: KubernetesConfig) {
  if (!spec.image) throw new HangarError("unsupported_field", "the kubernetes provider runs prebuilt images; build an image and set `image`", { path: "build" });
  if (spec.features && Object.keys(spec.features).length > 0) {
    throw new HangarError("unsupported_field", "the kubernetes provider cannot install features at start; bake them into the image", { path: "features" });
  }
  const hangar = spec.customizations.hangar;
  const profileName = hangar.network ?? config.defaultNetworkProfile;
  if (profileName !== undefined && !config.networkProfiles[profileName]) {
    throw new HangarError("unsupported_field", `network profile ${profileName} is not configured on this provider`, { path: "customizations.hangar.network" });
  }
  return {
    image: spec.image,
    containerEnv: spec.containerEnv ?? {},
    hostRequirements: spec.hostRequirements ?? {},
    workspaceFolder: spec.workspaceFolder ?? "/workspace",
    remoteUser: spec.remoteUser,
    // The environment contract's architecture, held by a node selector so the pod lands on such a node.
    arch: hangar.arch,
    // Persistent unless the spec opts out: an idle stop must not wipe the workspace and the harness's state.
    persistent: hangar.lifecycle?.persistent !== false || hangar.volume !== undefined,
    network: profileName,
    volume: hangar.volume,
    // create puts the requested runtimes here, so a pod template (and warm pool) is per runtime set.
    components: neededComponents(hangar, hangar.runtimes ?? []).map((name) => (hangar.tools?.[name] ? `${name}=${hangar.tools[name]}` : name)),
  };
}

const BUNDLE_MOUNT = "/mnt/hangar";

/** The image probe: which components the environment image already has, as its user sees them in a login shell. */
const probeCommand = (components: readonly string[]) => [
  "/bin/sh",
  "-c",
  componentsScript(),
  "hangar-components",
  "detect",
  `${BUNDLE_MOUNT}/.image`,
  ...components.map((entry) => entry.split("=")[0]!).map((name) => `${name}=${COMPONENT_COMMANDS[name as keyof typeof COMPONENT_COMMANDS]}`),
];

/** The bundle's core, then only the components the probe did not find at a compatible version. */
export function bundleCopyCommand(spec: ResolvedSpec, config: KubernetesConfig): string[] {
  return config.bundleCopyCommand ?? ["/bin/sh", "-c", componentsScript(), "hangar-components", "copy", "/opt/hangar", BUNDLE_MOUNT, ...podInputs(spec, config).components];
}

/** A shared volume's claim: one per volume name and scope key. */
export const volumeClaimName = (name: string, key: string) => `hangar-vol-${name}-${sha256(key).slice(0, 10)}`;
export const envPrefix = (envId: string) => `envs/${envId}/`;

/** Where an environment's disk lives: a claim of its own, or its directory on a shared volume. */
export function diskPlan(spec: ResolvedSpec, podName: string, envId: string): { claim: string; prefix?: string; shared: boolean; exclusive: boolean } | undefined {
  const hangar = spec.customizations.hangar;
  if (hangar.lifecycle?.persistent === false && hangar.volume) {
    throw new HangarError("invalid_spec", "a storage volume keeps the workspace across stops; it cannot be combined with lifecycle.persistent: false", { path: "customizations.hangar.storage" });
  }
  const volume = hangar.volume;
  if (volume && volume.scope !== "environment") {
    return { claim: volumeClaimName(volume.name, volume.key ?? ""), prefix: envPrefix(envId), shared: true, exclusive: volume.access === "exclusive" };
  }
  if (hangar.lifecycle?.persistent === false) return undefined;
  return { claim: diskName(podName), shared: false, exclusive: false };
}

/** The pod shape hash: one warm pool per Hangar template × shape. */
export function shapeHash(spec: ResolvedSpec, config: KubernetesConfig): string {
  const { bundleImage, restricted, runAsUser, isolation, runtimeClassName, storageClass, defaultStorage } = config;
  // The script is in the hash so a change to how components are chosen rolls new pod templates.
  return sha256(canonicalJson({ pod: podInputs(spec, config), bundleImage, bundleCopyCommand: bundleCopyCommand(spec, config), components: sha256(componentsScript()), restricted, runAsUser, isolation, runtimeClassName, storageClass, defaultStorage })).slice(0, 10);
}

/** Where the workspace and home directory live: a PersistentVolumeClaim (optionally a sub-directory of it), or an emptyDir. */
export interface DiskMount {
  claimName: string;
  /** Prefix for the `workspace` and `home` sub-paths, e.g. `envs/env-abc/` on a shared volume. */
  subPathPrefix?: string;
}

export interface PodOptions {
  /** Mount this Secret as the inputs; without it the provider delivers inputs.json through exec (warm pools). */
  inputsSecret?: string;
  /** Omitted: an emptyDir, wiped with the pod. */
  disk?: DiskMount;
}

export function podSpec(spec: ResolvedSpec, config: KubernetesConfig, options: PodOptions) {
  const pod = podInputs(spec, config);
  const resources: { requests: Record<string, string>; limits: Record<string, string> } = { requests: {}, limits: {} };
  const host = pod.hostRequirements;
  if (host.cpus) resources.requests.cpu = resources.limits.cpu = String(host.cpus);
  if (host.memory) resources.requests.memory = resources.limits.memory = quantity(host.memory);
  if (host.gpu === true) resources.limits[config.gpuResource] = "1";

  const asRoot = !config.restricted;
  const home = pod.remoteUser && pod.remoteUser !== "root" ? `/home/${pod.remoteUser}` : asRoot ? "/root" : "/home/hangar";
  const env = [
    ...Object.entries(pod.containerEnv)
      .filter((entry): entry is [string, string] => entry[1] !== null && !entry[1].includes("${secret:"))
      .map(([name, value]) => ({ name, value })),
    { name: "HANGAR_HOME", value: "/opt/hangar" },
    ...(options.inputsSecret ? [{ name: "HANGAR_INPUTS", value: `${INPUTS_MOUNT}/inputs.json` }] : []),
    ...(asRoot ? [] : [{ name: "HOME", value: home }]),
  ];
  const containerSecurity = asRoot
    ? { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: config.rootCapabilities } }
    : { runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } };
  const initSecurity = asRoot
    ? { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }
    : { runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } };
  const podSecurity = asRoot
    ? { seccompProfile: { type: "RuntimeDefault" } }
    : {
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
        ...(config.runAsUser === undefined ? {} : { runAsUser: config.runAsUser, fsGroup: config.runAsUser }),
      };

  const prefix = options.disk?.subPathPrefix ?? "";
  const volumes: Record<string, unknown>[] = [
    { name: "hangar-bundle", emptyDir: {} },
    { name: "hangar-run", emptyDir: { medium: "Memory" } },
    ...(options.inputsSecret ? [{ name: "hangar-inputs", secret: { secretName: options.inputsSecret, defaultMode: 0o400 } }] : []),
    options.disk ? { name: DISK, persistentVolumeClaim: { claimName: options.disk.claimName } } : { name: DISK, emptyDir: {} },
  ];

  return {
    ...(config.isolation === "sandboxed" ? { runtimeClassName: config.runtimeClassName } : {}),
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    restartPolicy: "Always",
    ...(pod.arch ? { nodeSelector: { "kubernetes.io/arch": pod.arch } } : {}),
    // With snapshots, stopping runs one before the pod exits (runtimes down, then up to 20 s to upload).
    terminationGracePeriodSeconds: spec.customizations.hangar.snapshots ? 40 : 10,
    securityContext: podSecurity,
    ...(config.imagePullSecrets.length ? { imagePullSecrets: config.imagePullSecrets.map((name) => ({ name })) } : {}),
    initContainers: [
      // Runs in the environment image as its user, so the copy below skips what the image already has.
      {
        name: PROBE,
        image: pod.image,
        imagePullPolicy: config.imagePullPolicy,
        command: probeCommand(pod.components),
        env: env.filter((entry) => entry.name !== "HANGAR_INPUTS"),
        securityContext: containerSecurity,
        volumeMounts: [{ name: "hangar-bundle", mountPath: BUNDLE_MOUNT }],
      },
      {
        name: "hangar-bundle",
        image: config.bundleImage,
        imagePullPolicy: config.bundleImagePullPolicy,
        command: bundleCopyCommand(spec, config),
        securityContext: initSecurity,
        volumeMounts: [{ name: "hangar-bundle", mountPath: BUNDLE_MOUNT }],
      },
    ],
    containers: [
      {
        name: MAIN,
        image: pod.image,
        imagePullPolicy: config.imagePullPolicy,
        command: ["/opt/hangar/bin/hangar", "environment", "boot"],
        env,
        resources,
        securityContext: containerSecurity,
        // Readiness mirrors bootstrap, so the pod's Ready condition and Service endpoints follow it.
        // A warm pod waiting for its inputs counts as ready: it is ready to be claimed.
        readinessProbe: {
          exec: {
            command: [
              "/bin/sh",
              "-c",
              `${options.inputsSecret ? "" : `test ! -e ${DELIVERED} || `}grep -q '"state": *"ready"' ${RUN_DIR}/bootstrap.json`,
            ],
          },
          periodSeconds: 2,
          failureThreshold: 1,
        },
        volumeMounts: [
          { name: "hangar-bundle", mountPath: "/opt/hangar", readOnly: true },
          { name: "hangar-run", mountPath: RUN_DIR },
          ...(options.inputsSecret ? [{ name: "hangar-inputs", mountPath: INPUTS_MOUNT, readOnly: true }] : []),
          { name: DISK, mountPath: pod.workspaceFolder, subPath: `${prefix}workspace` },
          { name: DISK, mountPath: home, subPath: `${prefix}home` },
        ],
      },
    ],
    volumes,
  };
}

/** An environment's pod (cold path, and every start after a stop). */
export function pod(name: string, labels: Record<string, string>, spec: ResolvedSpec, config: KubernetesConfig, options: PodOptions): KubeObject {
  return { apiVersion: "v1", kind: "Pod", metadata: { name, namespace: config.namespace, labels }, spec: podSpec(spec, config, options) };
}

/**
 * An environment's disk. `from`: a copy of another disk (a clone or a VolumeSnapshot), in the source's storage
 * class and never smaller than it.
 */
export function diskClaim(
  name: string,
  spec: ResolvedSpec,
  config: KubernetesConfig,
  labels: Record<string, string>,
  from?: { dataSource: { apiGroup?: string; kind: string; name: string }; storageClassName?: string | undefined; minStorage?: string | undefined },
): KubeObject {
  const volume = spec.customizations.hangar.volume;
  const wanted = volume?.size ?? spec.hostRequirements?.storage ?? config.defaultStorage;
  const storageClass = from?.storageClassName ?? volume?.class ?? config.storageClass;
  const size = quantity(wanted);
  const floor = from?.minStorage;
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name, namespace: config.namespace, labels: { ...labels, [LABEL.role]: "disk" } },
    spec: {
      accessModes: [volume?.access === "shared" ? "ReadWriteMany" : "ReadWriteOnce"],
      ...(storageClass ? { storageClassName: storageClass } : {}),
      resources: { requests: { storage: floor && quantityBytes(floor) > quantityBytes(size) ? floor : size } },
      ...(from ? { dataSource: from.dataSource } : {}),
    },
  };
}

/** A volume shared by every environment of a template or a user. It outlives them: operators remove it. */
export function volumeClaim(name: string, spec: ResolvedSpec, config: KubernetesConfig): KubeObject {
  const volume = spec.customizations.hangar.volume!;
  const claim = diskClaim(name, spec, config, { [LABEL.managed]: "true" });
  return {
    ...claim,
    metadata: {
      ...claim.metadata,
      labels: { [LABEL.managed]: "true", [LABEL.role]: "volume", [LABEL.volume]: volume.name, "hangar.dev/scope": volume.scope },
      annotations: { "hangar.dev/scope-key": volume.key ?? "" },
    },
  };
}

/** Removes one environment's directory from a shared volume, then exits. Uses the bundle image, which has a shell. */
export function cleanupPod(envId: string, claim: string, config: KubernetesConfig): KubeObject {
  const restricted = config.restricted;
  const security = restricted
    ? { runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } }
    : { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["DAC_OVERRIDE", "FOWNER"] } };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: `${objectName(envId)}-cleanup`, namespace: config.namespace, labels: { [LABEL.managed]: "true", [LABEL.role]: "cleanup", [LABEL.cleanupOf]: envId } },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: "OnFailure",
      securityContext: { seccompProfile: { type: "RuntimeDefault" }, ...(restricted && config.runAsUser !== undefined ? { runAsUser: config.runAsUser } : {}) },
      ...(config.imagePullSecrets.length ? { imagePullSecrets: config.imagePullSecrets.map((n) => ({ name: n })) } : {}),
      containers: [
        {
          name: "cleanup",
          image: config.bundleImage,
          imagePullPolicy: config.bundleImagePullPolicy,
          command: ["/bin/sh", "-c", `rm -rf /volume/${envPrefix(envId)}`],
          securityContext: security,
          volumeMounts: [{ name: "volume", mountPath: "/volume" }],
        },
      ],
      volumes: [{ name: "volume", persistentVolumeClaim: { claimName: claim } }],
    },
  };
}

function networkRules(spec: ResolvedSpec, config: KubernetesConfig) {
  const { network } = podInputs(spec, config);
  const peer = (selector: { namespaceSelector?: Record<string, string>; podSelector?: Record<string, string> }) => ({
    ...(selector.namespaceSelector ? { namespaceSelector: { matchLabels: selector.namespaceSelector } } : {}),
    ...(selector.podSelector ? { podSelector: { matchLabels: selector.podSelector } } : {}),
  });
  const dns = {
    to: [peer(config.dns)],
    ports: config.dns.ports.flatMap((port) => [
      { protocol: "UDP", port },
      { protocol: "TCP", port },
    ]),
  };
  const allow = (network === undefined ? [] : config.networkProfiles[network]!.egress).map((rule) => ({
    to: rule.cidrs.map((cidr) => ({ ipBlock: { cidr } })),
    ...(rule.ports.length ? { ports: rule.ports.map((port) => ({ protocol: "TCP", port })) } : {}),
  }));
  const broker = config.brokerEgress.map((rule) => ({
    to: [{ ipBlock: { cidr: rule.cidr } }],
    ...(rule.ports.length ? { ports: rule.ports.map((port) => ({ protocol: "TCP", port })) } : {}),
  }));
  // Environment networks' direct path: the namespace's other environments, on the control port only.
  const environments = { podSelector: { matchLabels: { [LABEL.managed]: "true", [LABEL.role]: "environment" } } };
  const control = [{ protocol: "TCP", port: CONTROL_PORT }];
  const direct = config.directNetwork ? { ingress: [{ from: [environments], ports: control }], egress: [{ to: [environments], ports: control }] } : { ingress: [], egress: [] };
  return { ingress: [{ from: [peer(config.gateway)] }, ...direct.ingress], egress: [dns, ...broker, ...allow, ...direct.egress] };
}

/** Default deny for one environment's pod: DNS, the broker, its network profile, and the gateway in. */
export function networkPolicy(envId: string, spec: ResolvedSpec, config: KubernetesConfig, metadata: { labels: Record<string, string> }): KubeObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: objectName(envId), namespace: config.namespace, labels: metadata.labels },
    spec: { podSelector: { matchLabels: { [LABEL.envId]: envId } }, policyTypes: ["Ingress", "Egress"], ...networkRules(spec, config) },
  };
}

/** The same rules for a warm pool's unclaimed pods. */
export function poolNetworkPolicy(pool: string, spec: ResolvedSpec, config: KubernetesConfig): KubeObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: pool, namespace: config.namespace, labels: { [LABEL.managed]: "true", [LABEL.role]: "pool" } },
    spec: { podSelector: { matchLabels: { [LABEL.pool]: pool } }, policyTypes: ["Ingress", "Egress"], ...networkRules(spec, config) },
  };
}

export interface InputsFile {
  envId: string;
  owner: string;
  spec: ResolvedSpec;
  runtimes: RuntimeRequest[];
  secrets: Record<string, string>;
  assertion?: AssertionConfig;
  git?: GitCredential;
  hangar?: HangarAccess;
  telemetry?: EnvironmentTelemetry;
  context?: { name?: string; url?: string; region?: string };
}

/** The inputs Secret is also the environment's anchor: it carries the identity, and outlives every pod. */
export function inputsSecret(id: EnvIdentity, inputs: InputsFile, config: KubernetesConfig, annotations: Record<string, string>): KubeObject {
  const metadata = identityMetadata(id);
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: inputsSecretName(id.envId), namespace: config.namespace, labels: metadata.labels, annotations: { ...metadata.annotations, ...annotations } },
    data: { "inputs.json": Buffer.from(JSON.stringify(inputs)).toString("base64") },
  };
}

export const poolName = (template: string, shape: string) =>
  `hangar-pool-${template.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36)}-${shape}`;

/** A warm pod: bundle copied, image pulled, waiting for inputs through exec. */
export function warmPod(name: string, pool: string, shape: string, template: string, spec: ResolvedSpec, config: KubernetesConfig, persistent: boolean): KubeObject {
  const labels = { [LABEL.managed]: "true", [LABEL.pool]: pool, [LABEL.shape]: shape, [LABEL.role]: "pool" };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: config.namespace, labels, annotations: { "hangar.dev/template": template } },
    spec: podSpec(spec, config, persistent ? { disk: { claimName: diskName(name) } } : {}),
  };
}

export function service(envId: string, selector: Record<string, string>, ports: number[], config: KubernetesConfig, labels: Record<string, string>): KubeObject {
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: objectName(envId), namespace: config.namespace, labels },
    spec: {
      type: "ClusterIP",
      selector,
      ports: [...new Set(ports)].sort((a, b) => a - b).map((port) => ({ name: `p${port}`, port, targetPort: port, protocol: "TCP" })),
    },
  };
}
