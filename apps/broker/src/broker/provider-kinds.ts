import type { Logger } from "@hangar/telemetry";
import { X509Certificate } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { ClusterAuth, fieldShown, HangarError, KubernetesProviderSettings, type ProviderFormField, type ProviderKindView, type ProviderTestResult } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { Provider } from "@hangar/provider-kit";
import { clusterRoleYaml, kubeAuthFromValues, kubernetesProvider, OPENSHIFT_DEFAULTS, permissionViews, roleYaml, type KubeAuth, type KubeClient } from "@hangar/provider-kubernetes";
import type { BrokerConfig } from "../config.ts";
import { awsKind } from "./aws-kind.ts";
import { hetznerKind } from "./hetzner-kind.ts";
import { testCluster } from "./provider-test.ts";
import type { ProviderAuthRow, ProviderRow, ProviderSettingsRow } from "./store.ts";
import type { S3StoreOptions } from "./snapshot-store.ts";

/**
 * Provider kinds as data (next.md section 9). A kind says what its settings are (the form clients render,
 * ProviderKindView), checks and stores them, tests a connection, and builds the provider. The broker knows no
 * kind beyond this list: Providers, the routes and the clients work from it, so a kind is one entry here
 * (or one passed to the broker in its options) with no other change.
 */

/** What a kind's definition needs from the broker. */
export interface KindContext {
  config: BrokerConfig;
  now: () => number;
  kubeClient: (auth: KubeAuth) => KubeClient;
  /** The IP egress environments always need (the broker, the OTLP endpoint), for providers with egress control. */
  brokerEgress: () => { cidr: string; ports: number[] }[];
  /** A key of the broker's for one purpose (an ExternalId binding), derived from its encryption key: never logged. */
  secret: (purpose: string) => Buffer;
  /** The broker's logger, for providers that log (their background work): its redaction covers what they write. */
  logger: Logger;
  /**
   * The broker's workload identity issuer, for signing in to a user's cloud keyless: its URL (what the cloud
   * trusts), and a short-lived token for a subject and audience. The token is a credential: never logged.
   */
  identity: { issuer: string; token: (subject: string, audience: string) => Promise<string> };
}

/** A provider's definition as stored: its kind, its settings, and its credentials. */
export type KindDefinition = Pick<ProviderRow, "kind" | "settings" | "auth"> & Partial<Pick<ProviderRow, "owner" | "name">>;

export interface ProviderKindDefinition {
  view: ProviderKindView;
  /**
   * Checks the kind's own fields of an input (everything but name, kind, description and gateway) and returns
   * what is stored: the settings, and the credentials (`auth`: the input's, or on an edit without one, the stored
   * ones). Throws an `invalid_spec` HangarError naming the field (`path`) that is wrong.
   */
  define(input: Record<string, unknown>, auth: ProviderAuthRow | undefined, ctx: KindContext, owner: string): { settings: ProviderSettingsRow; auth: ProviderAuthRow };
  /**
   * The view for one user, where it holds something of theirs (the ExternalId their role must require); absent,
   * `view` is everyone's.
   */
  viewFor?(owner: string, ctx: KindContext): ProviderKindView;
  /** Names (beyond the form's own values) that identify the user behind it: kept out of telemetry. */
  identity?(row: Pick<ProviderRow, "owner" | "name" | "settings" | "auth">): string[];
  /** Tests a connection: reachable, signed in, and allowed what the provider needs. */
  test(definition: KindDefinition, ctx: KindContext): Promise<ProviderTestResult>;
  /** The provider itself. */
  provider(row: KindDefinition, ctx: KindContext): Provider;
  /** The provider's own bucket for its environments' snapshots, when it has one (next.md section 9). */
  snapshotBucket?(row: KindDefinition, ctx: KindContext): Omit<S3StoreOptions, "fetch" | "now"> | undefined | Promise<Omit<S3StoreOptions, "fetch" | "now"> | undefined>;
}

/** Every string in a value, however deep: a list's items, an object's values. */
const leaves = (value: unknown): string[] =>
  typeof value === "string" ? (value ? [value] : []) : Array.isArray(value) ? value.flatMap(leaves) : value && typeof value === "object" ? Object.values(value).flatMap(leaves) : [];

/**
 * Names and secrets in a definition, from its kind's form: every credential value is a secret (lists and nested
 * values too, and credentials no field names), and every other value a person typed (a namespace, a URL, a
 * project) is personal, however deep. Choices and switches are the form's own words.
 */
export function formValues(kind: ProviderKindDefinition | undefined, row: Pick<ProviderRow, "settings" | "auth">): { personal: string[]; secrets: string[] } {
  const fields = kind?.view.fields ?? [];
  const own = (field: ProviderFormField) => field.type === "choice" || field.type === "boolean";
  const personal = fields.filter((field) => !own(field) && !field.key.startsWith("auth.")).flatMap((field) => leaves(row.settings[field.key]));
  const words = new Set(fields.filter((field) => own(field) && field.key.startsWith("auth.")).map((field) => field.key.slice(5)));
  const secrets = Object.entries(row.auth ?? {}).flatMap(([key, value]) => (words.has(key) ? [] : leaves(value)));
  return { personal, secrets };
}

/** The most a field's value may hold, by type: a kubeconfig or a certificate chain, a token, a line, a list's item. */
const FIELD_MAX: Record<ProviderFormField["type"], number> = { multiline: 64 * 1024, secret: 16 * 1024, url: 2048, text: 1024, list: 1024, choice: 256, boolean: 0 };
/** The most items a list field may hold. */
const LIST_MAX = 64;

/**
 * Checks a kind's own input (its settings, and its credentials under `auth`) against the fields its form declares,
 * before its `define` sees it: each value's type, the required ones that apply (`when`), patterns, choices, list
 * items, and a size per field; a setting no field declares is refused, as is a credential typed (`typed`, the
 * input's own `auth`) that no field declares. `auth` is what will be stored: on an edit, the stored credentials
 * with the typed ones over them. Its messages name the field, never its value.
 */
export function checkInput(
  view: ProviderKindView,
  input: Record<string, unknown>,
  auth: Record<string, unknown> | undefined,
  typed: Record<string, unknown> | undefined,
): { settings: Record<string, unknown>; auth: Record<string, unknown> | undefined } {
  const invalid = (path: string, message: string) => new HangarError("invalid_spec", message, { path });
  const value = (key: string) => (key.startsWith("auth.") ? auth?.[key.slice(5)] : input[key]);
  const values: Record<string, unknown> = {};
  for (const field of view.fields) values[field.key] = value(field.key) ?? field.default;
  const settings = new Set(view.fields.filter((f) => !f.key.startsWith("auth.")).map((f) => f.key));
  const credentials = new Set(view.fields.filter((f) => f.key.startsWith("auth.")).map((f) => f.key.slice(5)));
  for (const key of Object.keys(input)) if (!settings.has(key)) throw invalid(key, `${key} is not a setting of ${view.label} providers`);
  for (const key of Object.keys(typed ?? {})) if (!credentials.has(key)) throw invalid(`auth.${key}`, `${key} is not a credential of ${view.label} providers`);
  const kept = { settings: { ...input }, auth: auth && { ...auth } };
  for (const field of view.fields) {
    const given = value(field.key);
    const shown = fieldShown(field, values);
    const empty = given === undefined || given === null || given === "" || (Array.isArray(given) && given.length === 0);
    if (empty) {
      if (shown && field.required) throw invalid(field.key, `${field.label} is needed`);
      continue;
    }
    // Every value given is checked, shown or not; one for a field that does not apply then goes no further.
    checkValue(field, given, invalid);
    if (!shown) {
      if (field.key.startsWith("auth.")) delete kept.auth?.[field.key.slice(5)];
      else delete kept.settings[field.key];
    }
  }
  return kept;
}

function checkValue(field: ProviderKindView["fields"][number], given: unknown, invalid: (path: string, message: string) => HangarError): void {
  const max = FIELD_MAX[field.type];
  const matches = (text: string) => !field.pattern || new RegExp(field.pattern.regex).test(text);
  if (field.type === "boolean") {
    if (typeof given !== "boolean") throw invalid(field.key, `${field.label} must be true or false`);
  } else if (field.type === "list") {
    if (!Array.isArray(given) || !given.every((item) => typeof item === "string")) throw invalid(field.key, `${field.label} must be a list of text`);
    if (given.length > LIST_MAX) throw invalid(field.key, `${field.label} can hold at most ${LIST_MAX} items`);
    for (const item of given as string[]) {
      if (item.length > max) throw invalid(field.key, `each of ${field.label} can be at most ${max} characters`);
      if (!matches(item)) throw invalid(field.key, field.pattern!.message);
    }
  } else {
    if (typeof given !== "string") throw invalid(field.key, `${field.label} must be text`);
    if (given.length > max) throw invalid(field.key, `${field.label} can be at most ${max} characters`);
    if (field.type === "choice" && !field.options?.some((option) => option.value === given)) throw invalid(field.key, `${field.label} must be one of ${(field.options ?? []).map((o) => o.value).join(", ")}`);
    if (!matches(given)) throw invalid(field.key, field.pattern!.message);
  }
}

/**
 * The credentials an edit stores: the ones typed over the stored ones while the method is the same (a rotated
 * token, a new kubeconfig keeps its chosen context), or only the typed ones for another method; the stored ones
 * when none were typed.
 */
export function mergedAuth(typed: Record<string, unknown> | undefined, stored: ProviderAuthRow): ProviderAuthRow {
  if (!typed) return stored;
  const method = (auth: Record<string, unknown>) => auth.method;
  if (method(typed) !== undefined && method(typed) !== method(stored)) return typed as ProviderAuthRow;
  // An empty list is left out like empty text (review 6a N5): what is stored stays. A context of "" is a choice, though:
  // the kubeconfig's current one.
  const given = Object.fromEntries(Object.entries(typed).filter(([, v]) => !(Array.isArray(v) && v.length === 0)));
  return { ...stored, ...given } as ProviderAuthRow;
}

/**
 * The context a kubeconfig is used with: the one chosen, or (none, or "") its current one, by name, so a rotated
 * kubeconfig whose current context moved does not move the provider to another cluster.
 */
function resolvedContext(kubeconfig: string | undefined, chosen: string | undefined): string | undefined {
  if (chosen) return chosen;
  try {
    const current = (parseYaml(kubeconfig ?? "") as { "current-context"?: unknown } | null)?.["current-context"];
    return typeof current === "string" && current ? current : undefined;
  } catch {
    return undefined;
  }
}

// ---- Kubernetes and OpenShift ----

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

type KubeSettings = ReturnType<typeof KubernetesProviderSettings.parse>;

function kubeAuth(settings: ProviderSettingsRow, auth: ProviderAuthRow): KubeAuth {
  const s = settings as Partial<KubeSettings>;
  const a = auth as ClusterAuth;
  return kubeAuthFromValues({
    ...(a.method === "kubeconfig" ? { kubeconfig: a.kubeconfig, context: a.context } : { server: s.apiServer }),
    ca: s.caCertificate,
    insecureSkipTlsVerify: s.insecureSkipTlsVerify,
    ...(a.method === "token" ? { token: a.token } : {}),
    ...(a.method === "clientCertificate" ? { certificate: a.certificate, key: a.key } : {}),
  });
}

const NAMESPACE = { regex: "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", message: "A namespace name: lowercase letters, digits and dashes." };

function kubeFields(cli: "kubectl" | "oc"): ProviderKindView["fields"] {
  return [
    {
      key: "auth.method",
      label: "Authentication",
      type: "choice",
      default: "token",
      options: [
        { value: "token", label: "Service account token" },
        { value: "clientCertificate", label: "Client certificate" },
        { value: "kubeconfig", label: "Kubeconfig" },
      ],
    },
    { key: "auth.token", label: "Token", type: "secret", required: true, code: true, when: { key: "auth.method", in: ["token"] }, hint: `From ${cli} create token, see the steps beside the form.`, placeholder: "eyJhbGciOiJSUzI1NiIsImtpZCI6…" },
    { key: "auth.certificate", label: "Client certificate", type: "multiline", required: true, code: true, file: true, when: { key: "auth.method", in: ["clientCertificate"] }, placeholder: "-----BEGIN CERTIFICATE-----" },
    { key: "auth.key", label: "Private key", type: "multiline", required: true, code: true, file: true, masked: true, when: { key: "auth.method", in: ["clientCertificate"] }, placeholder: "-----BEGIN EC PRIVATE KEY-----" },
    {
      key: "auth.kubeconfig",
      label: "Kubeconfig",
      type: "multiline",
      required: true,
      code: true,
      file: true,
      masked: true,
      when: { key: "auth.method", in: ["kubeconfig"] },
      hint: "Prefer a kubeconfig for a service account: personal ones expire, and the broker cannot run sign-in plugins (exec, auth-provider).",
      placeholder: "apiVersion: v1\nkind: Config\nclusters: …",
    },
    {
      key: "auth.context",
      label: "Context",
      type: "text",
      code: true,
      when: { key: "auth.method", in: ["kubeconfig"] },
      hint: "Empty is the kubeconfig's current context. The context used is kept by name, so a rotated kubeconfig never moves the provider to another cluster.",
      choicesFrom: { key: "auth.kubeconfig", read: "kubeconfigContexts" },
    },
    {
      key: "apiServer",
      label: "API server",
      type: "url",
      required: true,
      code: true,
      when: { key: "auth.method", in: ["token", "clientCertificate"] },
      // http:// only where broker.yaml allows insecure TLS: define says so; the form asks for https.
      pattern: { regex: "^https?://.+", message: "An https:// URL, e.g. https://api.cluster.example:6443" },
      hint: `${cli} cluster-info shows it`,
      placeholder: "https://api.cluster.example:6443",
    },
    { key: "namespace", label: "Namespace", type: "text", required: true, code: true, pattern: NAMESPACE, hint: "Environments, their secrets and disks live here", placeholder: "hangar-envs" },
    { key: "caCertificate", label: "CA certificate", type: "multiline", code: true, file: true, hint: "For clusters with a private CA. Leave empty to use the system trust store (and the kubeconfig's CA, if any).", placeholder: "-----BEGIN CERTIFICATE-----" },
    {
      key: "insecureSkipTlsVerify",
      label: "Skip TLS verification",
      type: "boolean",
      hint: "Not recommended.",
      caution: { title: "Credentials can be intercepted", text: "Without verification, anyone between the broker and the cluster can impersonate the API server and capture the token. Paste the cluster's CA certificate instead." },
    },
    {
      key: "bundleImage",
      label: "Bundle image",
      type: "text",
      code: true,
      advanced: true,
      hint: "Where the cluster pulls Hangar's runtime bundle; defaults to the broker's. On an air-gapped cluster, mirror it into your own registry.",
      placeholder: "registry.internal/hangar/bundle:0.1.0",
    },
    { key: "storageClass", label: "Storage class", type: "text", code: true, advanced: true, hint: "For persistent disks; the cluster's default when empty", placeholder: "gp3" },
    { key: "runtimeClassName", label: "Runtime class", type: "text", code: true, advanced: true, hint: "e.g. gvisor or kata for sandboxed isolation", placeholder: "gvisor" },
    {
      key: "imagePullSecrets",
      label: "Image pull secrets",
      type: "list",
      code: true,
      advanced: true,
      hint: "Secret names in the namespace, comma separated, for images from a private registry; the test checks that each exists.",
      placeholder: "artifactory-pull",
    },
  ];
}

function kubeSetup(cli: "kubectl" | "oc"): NonNullable<ProviderKindView["setup"]> {
  const account = `apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: hangar\n  namespace: {{namespace}}\n---\n`;
  const binding = `---\napiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata:\n  name: hangar\n  namespace: {{namespace}}\nsubjects:\n  - kind: ServiceAccount\n    name: hangar\n    namespace: {{namespace}}\nroleRef:\n  apiGroup: rbac.authorization.k8s.io\n  kind: Role\n  name: hangar\n`;
  const reads = "hangar-{{namespace}}-reads";
  const clusterBinding = `---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata:\n  name: ${reads}\nsubjects:\n  - kind: ServiceAccount\n    name: hangar\n    namespace: {{namespace}}\nroleRef:\n  apiGroup: rbac.authorization.k8s.io\n  kind: ClusterRole\n  name: ${reads}\n`;
  return {
    title: "Create a service account",
    defaults: { namespace: "hangar-envs" },
    steps: [
      {
        text: "Hangar needs an identity of its own in one namespace, not yours. Save this as hangar-rbac.yaml: a service account, and a Role with exactly what Hangar uses there (pods, their disks, secrets, services and network policies, and exec into pods).",
        code: `${account}${roleYaml("{{namespace}}", "hangar")}${binding}`,
        copy: "Copy YAML",
      },
      {
        text: "Then create the namespace, apply it, and mint a token to paste here:",
        code: `${cli === "oc" ? "oc new-project {{namespace}}" : "kubectl create namespace {{namespace}}"}\n${cli} apply -f hangar-rbac.yaml\n${cli} create token hangar -n {{namespace}} --duration=8760h`,
        copy: "Copy commands",
      },
      {
        text: "Optional, by a cluster admin: these cluster-wide reads let the test tell why a disk cannot be copied, without a test copy. The ClusterRole, and its binding to the service account:",
        code: `${clusterRoleYaml(reads)}${clusterBinding}`,
        copy: "Copy YAML",
      },
    ],
    note:
      cli === "oc"
        ? "Nothing needs installing on the cluster. On OpenShift the default restricted-v2 SCC is enough. The Helm chart and Terraform module hangar-kubernetes create the same objects."
        : "Nothing needs installing on the cluster and no cluster admin is needed for the Role. The Helm chart and Terraform module hangar-kubernetes create the same objects.",
  };
}

/** The kubernetes and openshift kinds: one namespace of a cluster, reached with the user's own credentials. */
function kubernetesKind(kind: "kubernetes" | "openshift"): ProviderKindDefinition {
  const openshift = kind === "openshift";
  const cli = openshift ? "oc" : "kubectl";
  return {
    view: {
      kind,
      label: openshift ? "OpenShift" : "Kubernetes",
      description: openshift
        ? "An OpenShift project. Environments run under the restricted security context: a random non-root user, no privilege escalation. Images must work without root; remoteUser is ignored and root-only runtimes like sshd are skipped."
        : "A namespace of any conformant Kubernetes cluster (EKS, GKE, AKS, k3s and others). Environments run as the template's remoteUser.",
      fields: kubeFields(cli),
      setup: kubeSetup(cli),
      permissions: permissionViews(),
    },
    define(input, given, ctx) {
      const { allowInsecureTls } = ctx.config.userProviders;
      const s = parseOrThrow(KubernetesProviderSettings, input, "provider");
      if (!given) throw new HangarError("invalid_spec", "a provider needs credentials (auth)", { path: "auth" });
      const chosen = (given as { context?: unknown }).context;
      const auth = parseOrThrow(ClusterAuth, chosen === "" ? { ...given, context: undefined } : given, "auth");
      if (auth.method === "kubeconfig") {
        const context = resolvedContext(auth.kubeconfig, auth.context);
        if (context) (auth as { context?: string }).context = context;
      }
      if (s.insecureSkipTlsVerify && !allowInsecureTls) throw new HangarError("invalid_spec", "this broker does not allow skipping TLS verification", { path: "insecureSkipTlsVerify" });
      const settings: ProviderSettingsRow = {
        namespace: s.namespace,
        insecureSkipTlsVerify: s.insecureSkipTlsVerify,
        imagePullSecrets: s.imagePullSecrets,
        ...(s.apiServer ? { apiServer: s.apiServer.replace(/\/$/, "") } : {}),
        ...(s.caCertificate ? { caCertificate: s.caCertificate } : {}),
        ...(s.bundleImage ? { bundleImage: s.bundleImage } : {}),
        ...(s.storageClass ? { storageClass: s.storageClass } : {}),
        ...(s.runtimeClassName ? { runtimeClassName: s.runtimeClassName } : {}),
      };
      const kubeconfig = auth.method === "kubeconfig";
      let resolved: KubeAuth;
      try {
        resolved = kubeAuth(settings, auth);
      } catch (error) {
        if (!(error instanceof HangarError)) throw error;
        throw new HangarError("invalid_spec", error.message, { path: kubeconfig ? "auth.kubeconfig" : (error.path ?? "auth") });
      }
      let url: URL;
      try {
        url = new URL(resolved.server);
      } catch {
        throw new HangarError("invalid_spec", `${resolved.server} is not a URL`, { path: kubeconfig ? "auth.kubeconfig" : "apiServer" });
      }
      if (url.protocol !== "https:" && !(allowInsecureTls && url.protocol === "http:")) {
        throw new HangarError("invalid_spec", "the API server must be an https:// URL", { path: kubeconfig ? "auth.kubeconfig" : "apiServer" });
      }
      if (resolved.insecureSkipTlsVerify && !allowInsecureTls) throw new HangarError("invalid_spec", "this broker does not allow skipping TLS verification", { path: "auth.kubeconfig" });
      if (kubeconfig) settings.apiServer = resolved.server;
      return { settings, auth };
    },
    identity: kubeIdentity,
    test(definition, ctx) {
      const s = definition.settings as KubeSettings;
      return testCluster(ctx.kubeClient(kubeAuth(definition.settings, definition.auth)), s.namespace, ctx.now, s.imagePullSecrets ?? []);
    },
    provider(row, ctx) {
      const s = row.settings as KubeSettings;
      const up = ctx.config.userProviders;
      return kubernetesProvider({
        config: {
          namespace: s.namespace,
          bundleImage: s.bundleImage ?? up.bundleImage,
          imagePullSecrets: s.imagePullSecrets ?? [],
          gateway: up.gateway,
          networkProfiles: up.networkProfiles,
          // Environments reach the broker and, when set, the OTLP endpoint they send bootstrap traces to.
          brokerEgress: [...up.brokerEgress, ...ctx.brokerEgress()],
          ...(s.storageClass ? { storageClass: s.storageClass } : {}),
          ...(s.runtimeClassName ? { isolation: "sandboxed", runtimeClassName: s.runtimeClassName } : {}),
          ...(openshift ? OPENSHIFT_DEFAULTS : {}),
        },
        client: ctx.kubeClient(kubeAuth(row.settings, row.auth)),
      });
    },
  };
}

/** The kinds every broker offers. Tests and embedders add their own through BrokerOptions.providerKinds. */
export const BUILT_IN_KINDS: readonly ProviderKindDefinition[] = [kubernetesKind("kubernetes"), kubernetesKind("openshift"), awsKind(), hetznerKind()];
