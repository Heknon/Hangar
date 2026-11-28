import { HangarError, type AssertionConfig, type GitCredential, type HangarAccess, type ResolvedSpec, type RuntimeRequest } from "@hangar/protocol";
import { COMPONENT_COMMANDS, canonicalJson, componentsScript, neededComponents, parseSize, sha256 } from "@hangar/core";
import type { KubernetesConfig } from "./config.ts";
import type { KubeObject } from "./kube.ts";

/** kubernetes-sigs/agent-sandbox v1.0.12. */
export const SANDBOX_API = "agents.x-k8s.io/v1beta1";
export const EXTENSIONS_API = "extensions.agents.x-k8s.io/v1beta1";

export const paths = {
  sandboxes: (ns: string) => `/apis/${SANDBOX_API}/namespaces/${ns}/sandboxes`,
  claims: (ns: string) => `/apis/${EXTENSIONS_API}/namespaces/${ns}/sandboxclaims`,
  templates: (ns: string) => `/apis/${EXTENSIONS_API}/namespaces/${ns}/sandboxtemplates`,
  warmPools: (ns: string) => `/apis/${EXTENSIONS_API}/namespaces/${ns}/sandboxwarmpools`,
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
} as const;
export const ANNOTATION = {
  owner: "hangar.dev/owner",
  requestId: "hangar.dev/request-id",
  specHash: "hangar.dev/spec-hash",
  labels: "hangar.dev/labels",
  runtimes: "hangar.dev/runtimes",
} as const;
/** Set by agent-sandbox on pods of claimed sandboxes. */
export const CLAIM_UID_LABEL = "agents.x-k8s.io/claim-uid";

export const MAIN = "workspace";
export const PROBE = "hangar-probe";
export const RUN_DIR = "/run/hangar";
export const INPUTS_MOUNT = `${RUN_DIR}/inputs`;
export const DISK = "hangar-disk";
/** Marker the provider writes next to inputs.json when it delivers them through exec. */
export const DELIVERED = `${RUN_DIR}/.inputs-delivered`;

export const objectName = (envId: string) => `hangar-${envId}`;
export const inputsSecretName = (envId: string) => `hangar-${envId}-inputs`;
export const ownerHash = (owner: string) => sha256(owner).slice(0, 16);

export interface EnvIdentity {
  envId: string;
  owner: string;
  requestId: string;
  specHash: string;
  labels: Record<string, string>;
  runtimes: RuntimeRequest[];
}

export function identityMetadata(id: EnvIdentity) {
  return {
    labels: { [LABEL.managed]: "true", [LABEL.envId]: id.envId, [LABEL.ownerHash]: ownerHash(id.owner) },
    annotations: {
      [ANNOTATION.owner]: id.owner,
      [ANNOTATION.requestId]: id.requestId,
      [ANNOTATION.specHash]: id.specHash,
      [ANNOTATION.labels]: JSON.stringify(id.labels),
      [ANNOTATION.runtimes]: JSON.stringify(id.runtimes),
    },
  };
}

const quantity = (size: string) => `${Math.ceil(parseSize(size) / 1e6)}M`;

/** Fields the pod is built from; anything else in the spec is handled by bootstrap. */
function podInputs(spec: ResolvedSpec, config: KubernetesConfig) {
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
    // Persistent unless the spec opts out: an idle stop must not wipe the workspace and the harness's state.
    persistent: hangar.lifecycle?.persistent !== false,
    network: profileName,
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

/** The pod shape hash: one SandboxTemplate (and warm pool) per Hangar template × shape. */
export function shapeHash(spec: ResolvedSpec, config: KubernetesConfig): string {
  const { bundleImage, restricted, runAsUser, isolation, runtimeClassName, storageClass, defaultStorage } = config;
  // The script is in the hash so a change to how components are chosen rolls new pod templates.
  return sha256(canonicalJson({ pod: podInputs(spec, config), bundleImage, bundleCopyCommand: bundleCopyCommand(spec, config), components: sha256(componentsScript()), restricted, runAsUser, isolation, runtimeClassName, storageClass, defaultStorage })).slice(0, 10);
}

export interface PodOptions {
  /** Mount this Secret as the inputs; without it the provider delivers inputs.json through exec (warm pools). */
  inputsSecret?: string;
  podLabels: Record<string, string>;
}

export function sandboxBlueprint(spec: ResolvedSpec, config: KubernetesConfig, options: PodOptions) {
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

  const volumes: Record<string, unknown>[] = [
    { name: "hangar-bundle", emptyDir: {} },
    { name: "hangar-run", emptyDir: { medium: "Memory" } },
    ...(options.inputsSecret ? [{ name: "hangar-inputs", secret: { secretName: options.inputsSecret, defaultMode: 0o400 } }] : []),
    // With persistence, agent-sandbox adds the volume for the claim template of the same name.
    ...(pod.persistent ? [] : [{ name: DISK, emptyDir: {} }]),
  ];

  const podSpec = {
    ...(config.isolation === "sandboxed" ? { runtimeClassName: config.runtimeClassName } : {}),
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    terminationGracePeriodSeconds: 10,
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
        command: ["/opt/hangar/bin/hangar-init"],
        env,
        resources,
        securityContext: containerSecurity,
        // Readiness mirrors bootstrap, so the Sandbox Ready condition and Service endpoints follow it.
        // A warm pod waiting for its inputs counts as ready, or the pool would replace it as stuck.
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
          { name: DISK, mountPath: pod.workspaceFolder, subPath: "workspace" },
          { name: DISK, mountPath: home, subPath: "home" },
        ],
      },
    ],
    volumes,
  };

  const storage = host.storage ?? config.defaultStorage;
  const volumeClaimTemplates = pod.persistent
    ? [
        {
          metadata: { name: DISK },
          spec: {
            accessModes: ["ReadWriteOnce"],
            ...(config.storageClass ? { storageClassName: config.storageClass } : {}),
            resources: { requests: { storage: quantity(storage) } },
          },
        },
      ]
    : undefined;

  return {
    podTemplate: { metadata: { labels: options.podLabels }, spec: podSpec },
    ...(volumeClaimTemplates ? { volumeClaimTemplates } : {}),
    service: false,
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
  return { ingress: [{ from: [peer(config.gateway)] }], egress: [dns, ...broker, ...allow] };
}

export function networkPolicy(envId: string, spec: ResolvedSpec, config: KubernetesConfig, metadata: { labels: Record<string, string> }): KubeObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: objectName(envId), namespace: config.namespace, labels: metadata.labels },
    spec: { podSelector: { matchLabels: { [LABEL.envId]: envId } }, policyTypes: ["Ingress", "Egress"], ...networkRules(spec, config) },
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
}

export function inputsSecret(envId: string, inputs: InputsFile, config: KubernetesConfig, labels: Record<string, string>): KubeObject {
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: inputsSecretName(envId), namespace: config.namespace, labels },
    data: { "inputs.json": Buffer.from(JSON.stringify(inputs)).toString("base64") },
  };
}

/** Cold path: one Sandbox per environment with the pod template inline. */
export function sandbox(id: EnvIdentity, spec: ResolvedSpec, config: KubernetesConfig): KubeObject {
  const metadata = identityMetadata(id);
  return {
    apiVersion: SANDBOX_API,
    kind: "Sandbox",
    metadata: { name: objectName(id.envId), namespace: config.namespace, ...metadata },
    spec: {
      ...sandboxBlueprint(spec, config, { inputsSecret: inputsSecretName(id.envId), podLabels: { [LABEL.managed]: "true", [LABEL.envId]: id.envId } }),
      operatingMode: "Running",
    },
  };
}

export const templateObjectName = (template: string, shape: string) =>
  `hangar-${template.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)}-${shape}`;

/** Warm path: a SandboxTemplate per Hangar template × pod shape. Inputs arrive through exec. */
export function sandboxTemplate(name: string, shape: string, spec: ResolvedSpec, config: KubernetesConfig): KubeObject {
  const labels = { [LABEL.managed]: "true", [LABEL.shape]: shape };
  return {
    apiVersion: EXTENSIONS_API,
    kind: "SandboxTemplate",
    metadata: { name, namespace: config.namespace, labels },
    spec: {
      ...sandboxBlueprint(spec, config, { podLabels: labels }),
      // agent-sandbox applies this policy to every pod of the template, warm ones included.
      networkPolicyManagement: "Managed",
      networkPolicy: networkRules(spec, config),
    },
  };
}

export function warmPool(name: string, replicas: number, config: KubernetesConfig): KubeObject {
  return {
    apiVersion: EXTENSIONS_API,
    kind: "SandboxWarmPool",
    metadata: { name, namespace: config.namespace, labels: { [LABEL.managed]: "true" } },
    spec: { replicas, sandboxTemplateRef: { name } },
  };
}

export function sandboxClaim(id: EnvIdentity, pool: string, config: KubernetesConfig): KubeObject {
  return {
    apiVersion: EXTENSIONS_API,
    kind: "SandboxClaim",
    metadata: { name: objectName(id.envId), namespace: config.namespace, ...identityMetadata(id) },
    spec: { warmPoolRef: { name: pool } },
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
