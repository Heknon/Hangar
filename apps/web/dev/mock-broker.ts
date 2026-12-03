/**
 * An in-memory stand-in for the broker's console API, for developing and screenshotting the web
 * console without a cluster. It implements the contract in packages/protocol (console.ts, api.ts)
 * with realistic data, and uses the real resolver and policy checks from @hangar/core for
 * `POST /v1/specs:preview`, so builder errors look exactly like the broker's.
 *
 *   bun apps/web/dev/mock-broker.ts             # listens on 127.0.0.1:8787 (MOCK_BROKER_PORT)
 *
 * Sign in as alice / hangar. Username `ldap-down` simulates an unreachable LDAP server; five bad
 * passwords in a minute trigger the rate limit.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { text } from "node:stream/consumers";
import { checkPolicy, fillPlaceholders, INSTRUCTIONS_TITLE, operatorInstructions, parseSpecText, resolveSpec, specHash } from "@hangar/core";
import {
  HangarError,
  Policy,
  sortStorage,
  StorageSort,
  type StoreView,
  type ApiToken,
  type Environment,
  type ImageView,
  type ProviderKindView,
  type ProviderTestResult,
  type ProviderView,
  type Spec,
  type State,
  type TemplateView,
} from "@hangar/protocol";

const PORT = Number(process.env.MOCK_BROKER_PORT ?? 8787);
const HOST = process.env.MOCK_BROKER_HOST ?? "127.0.0.1";
/** Scale all simulated delays (0.2 makes state changes 5× faster). */
const SPEED = Number(process.env.MOCK_SPEED ?? 1);

const now = () => new Date().toISOString();
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const id = (prefix: string) => `${prefix}-${randomBytes(3).toString("hex")}`;

// ---------------------------------------------------------------------------------------------
// Data

const USERS: Record<string, { password: string; name: string; email: string; admin: boolean }> = {
  alice: { password: "hangar", name: "Alice Varga", email: "alice@corp.example", admin: false },
  admin: { password: "hangar", name: "Hangar operator", email: "platform@corp.example", admin: true },
  bob: { password: "hangar", name: "Bob Okafor", email: "bob@corp.example", admin: false },
  dana: { password: "", name: "Dana Ito", email: "dana@corp.example", admin: false },
};

/** Sign-in methods (GET /v1/auth/providers): an identity provider, the directory, and Hangar's own accounts. */
const SIGN_IN = [
  { id: "corp", kind: "oidc", label: "Corp SSO" },
  { id: "ldap", kind: "ldap", label: "Corporate directory" },
  { id: "local", kind: "password", label: "Hangar account" },
] as const;
/** One-time invite links: /invite#demo-invite sets dana's password. */
const invites = new Map<string, string>([["demo-invite", "dana"]]);

type ShareRow = { with: string; kind: "user" | "org"; role: "viewer" | "user" | "admin"; grantedBy: string; createdAt: string };
const shares = new Map<string, ShareRow[]>([
  ["env-7f3a2c", [{ with: "bob", kind: "user", role: "viewer", grantedBy: "alice", createdAt: "2026-11-30T10:00:00Z" }, { with: "org:platform", kind: "org", role: "user", grantedBy: "alice", createdAt: "2026-12-01T10:00:00Z" }]],
  ["env-b0b512", [{ with: "alice", kind: "user", role: "user", grantedBy: "bob", createdAt: "2026-12-02T08:00:00Z" }]],
  ["env-p1a7f0", [{ with: "alice", kind: "user", role: "admin", grantedBy: "admin", createdAt: "2026-12-02T09:00:00Z" }]],
]);
const SHARE_NOTES: Record<string, string[]> = {
  viewer: ["A viewer sees its status, events and ports, and opens nothing: no preview, no runtime."],
  user: ["A user can run commands as the environment's Linux user, so they can read your secrets on its disk and your shells there."],
  admin: ["An admin can also pause, resume, snapshot, share (up to user) and delete it.", "An admin can run commands as the environment's Linux user, so they can read your secrets on its disk and your shells there."],
};
type OrgRow = { slug: string; name: string; createdAt: string; members: Map<string, { role: "owner" | "admin" | "member"; joinedAt: string }>; retention: Record<string, number> };
const orgs = new Map<string, OrgRow>([
  ["platform", { slug: "platform", name: "Platform team", createdAt: "2026-09-01T09:00:00Z", members: new Map([["admin", { role: "owner", joinedAt: "2026-09-01T09:00:00Z" }], ["alice", { role: "admin", joinedAt: "2026-09-02T09:00:00Z" }], ["bob", { role: "member", joinedAt: "2026-10-12T09:00:00Z" }]]), retention: { deletedDays: 14 } }],
]);
const retentionByUser = new Map<string, Record<string, number>>();
/** Environment networks (next.md section 19): members by envId, the ports each exposes, and pairs that talked. */
type NetworkRow = { id: string; name: string; owner: string; org?: string; createdAt: string; members: { envId: string; addedAt: string; joined: boolean; names?: "hosts" | "file" }[]; pairs: { from: string; to: string; path: "direct" | "relay"; latencyMs?: number; reason?: string; at: string }[] };
const networks = new Map<string, NetworkRow>([
  [
    "staging",
    {
      id: "net-5a1e0c7b2d9f4e01",
      name: "staging",
      owner: "alice",
      createdAt: "2026-12-01T09:30:00Z",
      members: [
        { envId: "env-7f3a2c", addedAt: "2026-12-01T09:31:00Z", joined: true, names: "hosts" },
        { envId: "env-4a77e1", addedAt: "2026-12-01T09:32:00Z", joined: true, names: "hosts" },
        { envId: "env-c2e810", addedAt: "2026-12-02T14:00:00Z", joined: true, names: "file" },
      ],
      pairs: [
        { from: "env-7f3a2c", to: "env-4a77e1", path: "relay", latencyMs: 18.4, at: "2026-12-03T08:58:00Z" },
        { from: "env-7f3a2c", to: "env-c2e810", path: "relay", latencyMs: 41.2, reason: "direct ws://10.42.0.17:7022/ timed out after 2s; the clusters' pod networks are not routed to each other", at: "2026-12-03T08:59:00Z" },
        { from: "env-c2e810", to: "env-7f3a2c", path: "relay", latencyMs: 39.9, at: "2026-12-03T08:59:30Z" },
      ],
    },
  ],
  ["perf-lab", { id: "net-0c3b44e19a7d2f55", name: "perf-lab", owner: "alice", createdAt: "2026-11-20T09:30:00Z", members: [], pairs: [] }],
]);
/** Ports exposed to one network, by `${networkId} ${envId}`: the environment's other networks do not get them. */
const networkPorts = new Map<string, number[]>([
  ["net-5a1e0c7b2d9f4e01 env-4a77e1", [5432]],
  ["net-5a1e0c7b2d9f4e01 env-c2e810", [6379, 9092]],
]);
const RETENTION_BOUNDS = { deletedDays: { min: 1, max: 90, default: 30 }, costLedgerDays: { default: 400 }, auditDays: { min: 30, default: 365 } } as const;
const retentionView = (settings: Record<string, number>) => ({
  settings,
  effective: Object.fromEntries(Object.entries(RETENTION_BOUNDS).map(([key, b]) => [key, settings[key] ?? b.default])),
  bounds: RETENTION_BOUNDS,
});

const POLICY = Policy.parse({
  apiVersion: "hangar/1",
  kind: "Policy",
  images: { allow: ["mirror.gcr.io/**", "docker.io/library/**", "registry.internal/**", "ghcr.io/corp/**", "nvcr.io/nvidia/**"] },
  features: { allow: ["ghcr.io/devcontainers/features/**"] },
  networkProfiles: { open: { egress: ["**"], default: true }, restricted: { egress: ["*.corp.example", "registry.internal"] } },
  secrets: {
    "llm-key": { from: "user:anthropic" },
    "openai-key": { from: "user:openai" },
    "gitlab-token": { from: "user:gitlab" },
    "github-token": { from: "user:github" },
  },
  mcp: { allowHttp: ["https://**"], allowStdio: ["/opt/**", "npx:@modelcontextprotocol/*", "uvx:*"] },
  skills: { allow: ["oci://registry.internal/**", "git+https://git.corp.example/**", "file:///opt/**"] },
  limits: { perEnv: { cpus: 8, memory: "32gb", storage: "200gb" }, perUser: { running: 4, total: 20 } },
  osPackages: "allow",
  artifactory: {
    url: "https://artifactory.corp.example/artifactory",
    allowRepos: ["pypi-*", "npm-*", "docker-*", "debian-*"],
    ecosystems: {
      pypi: { default: "pypi-official" },
      npm: { default: "npm-official" },
      docker: { default: "docker-official" },
      apt: { default: { "debian-12": "debian-bookworm", "ubuntu-24.04": "ubuntu-noble" } },
    },
  },
});

const ARTIFACTORY_REPOS = [
  { key: "pypi-official", type: "VIRTUAL", packageType: "pypi" },
  { key: "pypi-ml", type: "LOCAL", packageType: "pypi" },
  { key: "pypi-remote", type: "REMOTE", packageType: "pypi" },
  { key: "npm-official", type: "VIRTUAL", packageType: "npm" },
  { key: "npm-internal", type: "LOCAL", packageType: "npm" },
  { key: "docker-official", type: "VIRTUAL", packageType: "docker" },
  { key: "debian-bookworm", type: "REMOTE", packageType: "debian" },
];
const artifactoryAccounts = new Map<string, { username: string; connectedAt: string }>();

const DEFAULTS: Spec = {
  image: "mirror.gcr.io/library/buildpack-deps:bookworm-scm",
  remoteUser: "dev",
  hostRequirements: { cpus: 2, memory: "4gb", storage: "20gb" },
  customizations: { hangar: { schemaVersion: 1, agents: ["claude-code"], lifecycle: { idleTimeout: "2h", persistent: true } } },
};

const RUNTIMES = [
  { name: "control", version: "0.1.0", kind: "ws" as const, hidden: true, always: true },
  { name: "agents", version: "0.1.0", kind: "none" as const, description: "Claude Code, Codex and OpenCode, set up with the environment's MCP servers and skills.", default: true },
  { name: "t3-server", version: "0.0.40", kind: "ws" as const, description: "T3 Code's server: connect from the T3 Code app." },
  { name: "code-server", version: "4.146.0", kind: "ws" as const, description: "VS Code in the browser, opened on the workspace." },
  { name: "echo", version: "0.1.0", kind: "ws" as const, hidden: true },
  { name: "sshd", version: "0.1.0", kind: "ssh" as const, description: "The image's OpenSSH server, for hangar ssh and editors' Remote-SSH.", root: true },
];

const src = (lines: string) => lines.trim() + "\n";

const templates: (TemplateView & { owner?: string })[] = [
  {
    name: "default",
    description: "Debian with git, as a non-root user",
    scope: "shared",
    ref: "default",
    tags: ["debian"],
    uses: 412,
    source: src(`
// Debian with git, as a non-root user
{
  "image": "mirror.gcr.io/library/buildpack-deps:bookworm-scm",
  "remoteUser": "dev",
  "customizations": {
    "hangar": {
      "schemaVersion": 1,
      "agents": ["claude-code", "codex", "opencode"],
      "lifecycle": { "idleTimeout": "2h", "persistent": true },
      "locked": []
    }
  }
}`),
  },
  {
    name: "gpu-pytorch",
    description: "CUDA 12 + PyTorch on a GPU node",
    scope: "shared",
    ref: "gpu-pytorch",
    tags: ["gpu", "python", "ml"],
    uses: 57,
    source: src(`
// CUDA 12 + PyTorch on a GPU node
{
  "image": "nvcr.io/nvidia/pytorch:24.10-py3",
  "hostRequirements": { "cpus": 8, "memory": "32gb", "gpu": true },
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["claude-code"], "network": "restricted" } }
}`),
  },
  {
    name: "python-uv",
    description: "Python 3.12 with uv, GitLab MCP and our review skills",
    scope: "user",
    author: "alice",
    owner: "alice",
    ref: "alice/python-uv",
    visibility: "public",
    tags: ["python", "uv", "gitlab"],
    uses: 38,
    createdAt: ago(60 * 24 * 12),
    updatedAt: ago(60 * 5),
    source: src(`
// Python 3.12 with uv, GitLab MCP and our review skills
{
  "image": "registry.internal/python:3.12",
  "hostRequirements": { "cpus": 4, "memory": "8gb" },
  "postCreateCommand": "uv sync",
  "containerEnv": {
    "UV_CACHE_DIR": "/workspace/.cache/uv", // keep the cache on the persistent disk
    "GITLAB_TOKEN": "\${secret:gitlab-token}"
  },
  "customizations": {
    "vscode": { "extensions": ["ms-python.python"] },
    "hangar": {
      "schemaVersion": 1,
      "agents": ["claude-code", "opencode"],
      "secrets": ["llm-key", "gitlab-token"],
      "network": "restricted",
      "lifecycle": { "idleTimeout": "2h", "persistent": true },
      "mcp": {
        "gitlab": {
          "type": "stdio",
          "command": "/opt/mcp/gitlab-mcp",
          "env": { "GITLAB_TOKEN": "\${secret:gitlab-token}" }
        }
      },
      "skills": ["oci://registry.internal/skills/conventions:1.3"]
    }
  }
}`),
  },
  {
    name: "node-web",
    description: "Node 22 for the storefront",
    scope: "user",
    author: "alice",
    owner: "alice",
    ref: "alice/node-web",
    visibility: "private",
    tags: ["node"],
    uses: 9,
    createdAt: ago(60 * 24 * 3),
    updatedAt: ago(60 * 24 * 3),
    source: src(`
{
  "image": "mirror.gcr.io/library/node:22-bookworm",
  "postCreateCommand": "corepack enable && pnpm install",
  "forwardPorts": [5173],
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["claude-code", "codex"] } }
}`),
  },
  ...(
    [
      ["bob", "rust-dev", "Rust stable with sccache, clippy and the rust-analyzer MCP", ["rust", "sccache"], 211, `{
  "image": "mirror.gcr.io/library/rust:1.83-bookworm",
  "hostRequirements": { "cpus": 8, "memory": "16gb" },
  "containerEnv": { "RUSTC_WRAPPER": "sccache" },
  "postCreateCommand": "rustup component add clippy rustfmt",
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["claude-code", "codex"], "lifecycle": { "persistent": true } } }
}`],
      ["carol", "go-microservices", "Go 1.23 with buf, golangci-lint and a Postgres sidecar-free test setup", ["go", "grpc"], 96, `{
  "image": "mirror.gcr.io/library/golang:1.23-bookworm",
  "postCreateCommand": "go mod download",
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["opencode", "codex"], "skills": ["git+https://git.corp.example/skills.git#v2.1/go-review"] } }
}`],
      ["dana", "data-science", "Jupyter-free data science: pandas, polars, duckdb; GPU optional", ["python", "data", "gpu"], 143, `{
  "image": "registry.internal/datasci:2026.11",
  "hostRequirements": { "cpus": 4, "memory": "16gb", "gpu": "optional" },
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["claude-code"], "secrets": ["llm-key"] } }
}`],
      ["erin", "t3-fullstack", "T3 stack (Next.js, tRPC, Prisma) with T3 Code server ready to connect", ["node", "t3", "nextjs"], 388, `{
  "image": "mirror.gcr.io/library/node:22-bookworm",
  "postCreateCommand": "pnpm install",
  "customizations": { "hangar": { "schemaVersion": 1, "agents": ["claude-code", "codex", "opencode"], "runtimes": ["t3-server"] } }
}`],
    ] as const
  ).map(([author, name, description, tags, uses, body]) => ({
    name,
    description,
    scope: "public" as const,
    author,
    owner: author,
    ref: `${author}/${name}`,
    visibility: "public" as const,
    tags: [...tags],
    uses,
    createdAt: ago(60 * 24 * (uses % 40)),
    updatedAt: ago(60 * (uses % 90)),
    source: `// ${description}\n${body}\n`,
  })),
];

const images: (ImageView & { owner?: string })[] = [
  { id: "img-debian", scope: "shared", ref: "mirror.gcr.io/library/buildpack-deps:bookworm-scm", label: "Debian bookworm + git", description: "The default base: build tools, git, curl", defaultUser: "dev" },
  { id: "img-python", scope: "shared", ref: "registry.internal/python:3.12", label: "Python 3.12", description: "CPython 3.12 with uv preinstalled", defaultUser: "dev" },
  { id: "img-node", scope: "shared", ref: "mirror.gcr.io/library/node:22-bookworm", label: "Node.js 22", description: "Node 22 LTS with corepack", defaultUser: "node" },
  { id: "img-go", scope: "shared", ref: "mirror.gcr.io/library/golang:1.23-bookworm", label: "Go 1.23" },
  { id: "img-cuda", scope: "shared", ref: "nvcr.io/nvidia/pytorch:24.10-py3", label: "PyTorch 24.10 (CUDA 12.6)", description: "Needs a GPU node", defaultUser: "root" },
  { id: "img-toolbox", scope: "user", owner: "alice", ref: "registry.internal/alice/toolbox@sha256:5b1f0c3e9a7d4e2b8c6f1a0d9e8b7c6a5f4e3d2c1b0a99887766554433221100", label: "My toolbox", description: "Debian + my dotfiles and CLIs", defaultUser: "alice", createdAt: ago(60 * 24 * 20) },
];

type StoredProvider = ProviderView & { owner?: string; secret?: unknown };

/**
 * GET /v1/provider-kinds: an abbreviated copy of the broker's kubernetes and openshift kinds (the real ones are in
 * apps/broker/src/broker/provider-kinds.ts; dev-real shows them as they are). The console renders whatever this says.
 */
const kubeKind = (kind: "kubernetes" | "openshift", label: string, cli: string): ProviderKindView => ({
  kind,
  label,
  description: kind === "openshift" ? "An OpenShift project. Environments run under the restricted security context." : "A namespace of any conformant Kubernetes cluster (EKS, GKE, AKS, k3s and others).",
  fields: [
    { key: "auth.method", label: "Authentication", type: "choice", default: "token", options: [{ value: "token", label: "Service account token" }, { value: "clientCertificate", label: "Client certificate" }, { value: "kubeconfig", label: "Kubeconfig" }] },
    { key: "auth.token", label: "Token", type: "secret", required: true, code: true, when: { key: "auth.method", in: ["token"] }, hint: `From ${cli} create token`, placeholder: "eyJhbGciOiJSUzI1NiIsImtpZCI6…" },
    { key: "auth.certificate", label: "Client certificate", type: "multiline", required: true, code: true, file: true, when: { key: "auth.method", in: ["clientCertificate"] } },
    { key: "auth.key", label: "Private key", type: "multiline", required: true, code: true, file: true, masked: true, when: { key: "auth.method", in: ["clientCertificate"] } },
    { key: "auth.kubeconfig", label: "Kubeconfig", type: "multiline", required: true, code: true, file: true, masked: true, when: { key: "auth.method", in: ["kubeconfig"] } },
    { key: "auth.context", label: "Context", type: "text", code: true, when: { key: "auth.method", in: ["kubeconfig"] }, hint: "Leave empty for the kubeconfig's current context.", choicesFrom: { key: "auth.kubeconfig", read: "kubeconfigContexts" } },
    { key: "apiServer", label: "API server", type: "url", required: true, code: true, when: { key: "auth.method", in: ["token", "clientCertificate"] }, pattern: { regex: "^https://.+", message: "An https:// URL" }, placeholder: "https://api.cluster.example:6443" },
    { key: "namespace", label: "Namespace", type: "text", required: true, code: true, pattern: { regex: "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", message: "A namespace name" }, placeholder: "hangar-envs" },
    { key: "caCertificate", label: "CA certificate", type: "multiline", code: true, file: true },
    { key: "insecureSkipTlsVerify", label: "Skip TLS verification", type: "boolean", hint: "Not recommended.", caution: { title: "Credentials can be intercepted", text: "Paste the cluster's CA certificate instead." } },
    { key: "storageClass", label: "Storage class", type: "text", code: true, advanced: true, placeholder: "gp3" },
    { key: "imagePullSecrets", label: "Image pull secrets", type: "list", code: true, advanced: true, placeholder: "artifactory-pull" },
  ],
  setup: {
    title: "Create a service account",
    defaults: { namespace: "hangar-envs" },
    steps: [{ text: "Create the namespace and a service account with a Role in it, then mint a token:", code: `${cli} create namespace {{namespace}}\n${cli} apply -f hangar-rbac.yaml\n${cli} create token hangar -n {{namespace}}`, copy: "Copy commands" }],
  },
  permissions: [{ name: "pods", need: "required", why: "Each environment is a pod.", scope: "namespace", group: "", resource: "pods", verbs: ["create", "get", "list", "patch", "delete"] }],
});
/** Buckets of people's own for snapshots (GET /v1/stores). */
const stores: StoreView[] = [{ id: "st-mockarchive1", name: "team-archive", kind: "s3", owner: "bob", ref: "bucket:st-mockarchive1", endpoint: "https://s3.eu-central-1.amazonaws.com", region: "eu-central-1", bucket: "acme-hangar", prefix: "snapshots/", forcePathStyle: false, createdAt: ago(60 * 24 * 30), snapshots: 4, bytes: 210_000_000 }];

const PROVIDER_KINDS: ProviderKindView[] = [kubeKind("kubernetes", "Kubernetes", "kubectl"), kubeKind("openshift", "OpenShift", "oc")];
const passingChecks = (kind: string) => [
  { name: "API server reachable", ok: true, message: "TLS verified, Kubernetes v1.31.4" },
  { name: "Credentials accepted", ok: true, message: "authenticated as system:serviceaccount:hangar-envs:hangar" },
  { name: "Namespace", ok: true, message: "hangar-envs exists" },
  { name: "RBAC", ok: true, message: "can manage pods, persistentvolumeclaims, secrets, services, networkpolicies and pods/exec" },
  ...(kind === "openshift" ? [{ name: "Security context", ok: true, message: "restricted-v2 SCC: environments run as a random non-root UID" }] : []),
];

const providers: StoredProvider[] = [
  {
    name: "docker-local",
    kind: "operator",
    scope: "shared",
    description: "Operator-managed Docker host for quick experiments",
    namespace: "default",
    insecureSkipTlsVerify: false,
    imagePullSecrets: [],
    environments: 0,
    adoptsEnvId: true,
  },
  {
    name: "prod-k8s",
    kind: "kubernetes",
    scope: "user",
    owner: "alice",
    description: "EKS us-east-1, team namespace",
    apiServer: "https://4F2A9C.gr7.us-east-1.eks.amazonaws.com",
    namespace: "hangar-envs",
    authMethod: "token",
    insecureSkipTlsVerify: false,
    storageClass: "gp3",
    imagePullSecrets: ["registry-internal"],
    createdAt: ago(60 * 24 * 30),
    updatedAt: ago(60 * 24 * 2),
    environments: 0,
    adoptsEnvId: true,
    lastTest: { ok: true, testedAt: ago(60 * 3), checks: passingChecks("kubernetes") },
  },
  {
    name: "ocp-lab",
    kind: "openshift",
    scope: "user",
    owner: "alice",
    description: "On-prem OpenShift 4.16 lab cluster",
    apiServer: "https://api.ocp-lab.corp.internal:6443",
    namespace: "alice-sandboxes",
    authMethod: "kubeconfig",
    insecureSkipTlsVerify: false,
    imagePullSecrets: [],
    adoptsEnvId: true,
    createdAt: ago(60 * 24 * 6),
    updatedAt: ago(60 * 24 * 1),
    environments: 0,
    lastTest: {
      ok: false,
      testedAt: ago(42),
      checks: [
        { name: "API server reachable", ok: true, message: "TLS verified, OpenShift 4.16 (Kubernetes v1.29.8)" },
        { name: "Credentials accepted", ok: true, message: "authenticated as alice (context lab-admin)" },
        { name: "Namespace", ok: true, message: "alice-sandboxes exists" },
        { name: "RBAC", ok: false, message: "skipped: needs the CRDs" },
        { name: "Security context", ok: true, message: "restricted-v2 SCC: environments run as a random non-root UID" },
      ],
    },
  },
];

interface Step {
  state: State;
  phase?: string;
  message?: string;
  ms: number;
}
type StoredEnv = Environment & { plan: Step[]; spec: Record<string, unknown>; deletingBy?: string };

const BOOT: Step[] = [
  { state: "provisioning", phase: "scheduling", ms: 1400 },
  { state: "provisioning", phase: "pulling image", ms: 1800 },
  { state: "bootstrapping", phase: "clone", ms: 1400 },
  { state: "bootstrapping", phase: "postCreateCommand", ms: 2000 },
  { state: "bootstrapping", phase: "materialize", ms: 900 },
  { state: "bootstrapping", phase: "runtimes", ms: 1200 },
  { state: "ready", ms: 0 },
];

function resolvedFor(templateRef: string | undefined, extra: Spec = {}): Record<string, unknown> {
  const t = templates.find((x) => x.ref === templateRef) ?? templates[0]!;
  try {
    const { spec } = resolveSpec({ defaults: DEFAULTS, template: { name: t.ref, spec: parseSpecText(t.source) }, request: extra });
    return checkPolicy(spec, POLICY, { user: "alice", runtimes: [] }) as Record<string, unknown>;
  } catch {
    return { ...DEFAULTS, ...extra };
  }
}

/** What a Kubernetes provider and a broker with snapshots on offer. */
const PAUSE_LEVELS: Environment["pauseLevels"] = [
  { level: "stop", default: true, label: "Stop", billing: "storage", survives: "disk", resumeSeconds: { typical: 20 }, notes: [{ severity: "info", text: "The pod is deleted and its disk (a PersistentVolumeClaim) is kept, then attached to a new pod on resume." }] },
  { level: "archive", label: "Archive", billing: "storage", survives: "snapshot", resumeSeconds: { typical: 120 }, notes: [{ severity: "info", text: "A light snapshot keeps the repository's uncommitted work, agent sessions and the paths runtimes declare. The disk and everything else on it is deleted; resuming starts a fresh disk and restores the snapshot." }] },
];

function env(partial: Partial<StoredEnv> & Pick<StoredEnv, "envId" | "state">): StoredEnv {
  const spec = partial.spec ?? resolvedFor(partial.template);
  return {
    owner: "alice",
    provider: "prod-k8s",
    pauseLevels: PAUSE_LEVELS,
    name: `app-${partial.envId.slice(-4)}`,
    createdAt: ago(60),
    lastActiveAt: ago(5),
    specHash: specHash(spec),
    labels: {},
    runtimes: [{ name: "t3-server" }],
    plan: [],
    ...partial,
    spec,
  };
}

const environments: StoredEnv[] = [
  env({ envId: "env-b0b512", owner: "bob", name: "ledger-migration", state: "ready", template: "alice/python-uv", labels: { repo: "payments/ledger" }, createdAt: ago(60 * 50), lastActiveAt: ago(30), runtimes: [{ name: "sshd" }] }),
  env({ envId: "env-p1a7f0", owner: "platform", org: "platform", name: "release-train", state: "paused", template: "alice/python-uv", createdAt: ago(60 * 24 * 6), lastActiveAt: ago(60 * 20) }),
  env({ envId: "env-7f3a2c", state: "ready", template: "alice/python-uv", labels: { repo: "payments/billing-api", thread: "refactor-invoices" }, createdAt: ago(60 * 26), lastActiveAt: ago(2), runtimes: [{ name: "t3-server" }, { name: "sshd" }] }),
  env({
    envId: "env-91bd04",
    state: "bootstrapping",
    phase: "postCreateCommand",
    template: "alice/node-web",
    labels: { repo: "web/storefront" },
    createdAt: ago(3),
    lastActiveAt: ago(1),
    plan: [
      { state: "bootstrapping", phase: "postCreateCommand", ms: 4000 },
      { state: "bootstrapping", phase: "materialize", ms: 1500 },
      { state: "bootstrapping", phase: "runtimes", ms: 1500 },
      { state: "ready", ms: 0 },
    ],
  }),
  env({
    envId: "env-c2e810",
    state: "failed",
    phase: "postCreateCommand",
    template: "bob/rust-dev",
    provider: "ocp-lab",
    labels: { repo: "net/edge-proxy" },
    createdAt: ago(48),
    lastActiveAt: ago(44),
    problem: {
      code: "bootstrap_failed",
      message: "postCreateCommand failed: postCreateCommand exited with status 1 after 38s",
      retryable: false,
      phase: "bootstrap:postCreateCommand",
      since: ago(44),
      detail: "log: /run/hangar/logs/postCreateCommand.log",
    },
    message:
      "postCreateCommand exited with status 1 after 38s\n" +
      "  info: downloading component 'clippy'\n" +
      "  error: could not create temp directory: Permission denied (os error 13)\n" +
      "  hint: the image writes to /usr/local/rustup; under OpenShift's restricted SCC the UID is random and non-root.\n" +
      "  log: /run/hangar/logs/postCreateCommand.log",
  }),
  env({ envId: "env-4a77e1", state: "paused", template: "default", provider: "docker-local", createdAt: ago(60 * 24 * 4), lastActiveAt: ago(60 * 20), runtimes: [{ name: "echo" }] }),
  env({ envId: "env-d03f99", state: "provisioning", phase: "pulling image", template: "gpu-pytorch", labels: { experiment: "lora-sweep" }, createdAt: ago(1), lastActiveAt: ago(1), plan: BOOT.slice(2) }),
  // Enough older ones that the list pages (50 at a time).
  ...Array.from({ length: 52 }, (_, i) =>
    env({
      envId: `env-${(0xa000 + i * 37).toString(16)}${i % 10}`,
      state: "paused",
      template: i % 3 ? "alice/python-uv" : "default",
      provider: i % 4 ? "prod-k8s" : "docker-local",
      labels: { repo: ["payments/billing-api", "web/storefront", "data/etl"][i % 3]!, ...(i % 5 === 0 ? { thread: `sweep-${i}` } : {}) },
      createdAt: ago(60 * 24 * (6 + i)),
      lastActiveAt: ago(60 * 24 * (5 + i)),
    }),
  ),
];
environments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

type DeletedEnv = StoredEnv & { deletedAt: string; deletedBy: string; deletedReason: "user" | "ttl" | "gone" };
const deletedEnvs: DeletedEnv[] = [
  { ...env({ envId: "env-5e21aa", state: "deleted", template: "alice/python-uv", labels: { repo: "payments/billing-api", thread: "pdf-export" }, createdAt: ago(60 * 24 * 9), lastActiveAt: ago(60 * 24 * 2) }), deletedAt: ago(60 * 5), deletedBy: "alice", deletedReason: "user" },
  { ...env({ envId: "env-0b9c47", state: "deleted", template: "default", provider: "docker-local", createdAt: ago(60 * 24 * 21), lastActiveAt: ago(60 * 24 * 14) }), deletedAt: ago(60 * 24), deletedBy: "system", deletedReason: "ttl" },
  { ...env({ envId: "env-77d310", state: "deleted", template: "gpu-pytorch", labels: { experiment: "lora-sweep-2" }, createdAt: ago(60 * 24 * 12), lastActiveAt: ago(60 * 24 * 11) }), deletedAt: ago(60 * 24 * 6), deletedBy: "system", deletedReason: "gone" },
];

const tokens: (ApiToken & { owner: string; secret: string })[] = [
  { id: "tok-1", owner: "alice", name: "laptop CLI", createdAt: ago(60 * 24 * 40), lastUsedAt: ago(15), secret: "hgr_laptop", scopes: ["admin"] },
  { id: "tok-2", owner: "alice", name: "T3 Code (desktop)", createdAt: ago(60 * 24 * 9), lastUsedAt: ago(60 * 3), expiresAt: new Date(Date.now() + 86400e3 * 81).toISOString(), secret: "hgr_t3", scopes: ["envs:read", "envs:run"] },
  { id: "tok-3", owner: "alice", name: "CI: nightly evals", createdAt: ago(60 * 24 * 70), expiresAt: new Date(Date.now() + 86400e3 * 20).toISOString(), secret: "hgr_ci", scopes: ["envs:create", "envs:run", "envs:delete"], limits: { template: "ci" } },
];
const FORGES = [
  { host: "gitlab.corp.internal", kind: "gitlab", label: "GitLab (gitlab.corp.internal)", oauth: true },
  { host: "github.com", kind: "github", label: "GitHub", oauth: true },
  { host: "ghe.corp.internal", kind: "github", label: "GitHub Enterprise (ghe.corp.internal)", oauth: false },
] as const;
const forgeAccounts = new Map<string, Map<string, Record<string, unknown>>>([
  ["alice", new Map([["gitlab.corp.internal", { via: "oauth", account: "alice", scopes: ["api", "write_repository"], expiresAt: new Date(Date.now() + 90 * 60e3).toISOString(), lastRefreshedAt: new Date(Date.now() - 30 * 60e3).toISOString() }]])],
]);
const credentials = new Map<string, Map<string, string>>([["alice", new Map([["anthropic", "sk-…"], ["gitlab", "glpat-…"]])]]);
const overrides = new Map<string, Spec>([
  ["alice", { remoteEnv: { EDITOR: "vim" }, customizations: { hangar: { skills: ["oci://registry.internal/skills/alice-style:2.0"] } } }],
]);

const sessions = new Map<string, { user: string; expiresAt: number; csrf: string }>();
const failedLogins: number[] = [];

// ---------------------------------------------------------------------------------------------
// State machine: each environment walks its plan; SSE streams poll it.

setInterval(() => {
  const t = Date.now();
  for (const e of environments) {
    const next = e.plan[0];
    if (!next) continue;
    const due = (e as StoredEnv & { dueAt?: number }).dueAt;
    if (due === undefined) {
      (e as StoredEnv & { dueAt?: number }).dueAt = t + next.ms * SPEED;
      continue;
    }
    if (t < due) continue;
    e.plan.shift();
    e.state = next.state;
    if (next.phase) e.phase = next.phase;
    else delete e.phase;
    if (next.message) e.message = next.message;
    else delete e.message;
    e.lastActiveAt = now();
    const following = e.plan[0];
    (e as StoredEnv & { dueAt?: number }).dueAt = following ? t + following.ms * SPEED : undefined;
    if (e.state === "deleted") {
      environments.splice(environments.indexOf(e), 1);
      deletedEnvs.unshift({ ...e, plan: [], deletedAt: now(), deletedBy: e.deletingBy ?? "system", deletedReason: e.deletingBy ? "user" : "gone" });
    }
  }
}, 250).unref();

function setPlan(e: StoredEnv, plan: Step[]) {
  e.plan = plan;
  (e as StoredEnv & { dueAt?: number }).dueAt = undefined;
}

// ---------------------------------------------------------------------------------------------
// HTTP

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

const fail = (code: ConstructorParameters<typeof HangarError>[0], message: string, path?: string): never => {
  throw new HangarError(code, message, path ? { path } : {});
};

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await text(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return fail("invalid_spec", "request body is not JSON");
  }
}

const cookieSession = (req: IncomingMessage) => /(?:^|;\s*)hangar_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];

function principal(req: IncomingMessage): string {
  // The console's HttpOnly cookie, with the CSRF header on changes; or a bearer token (CLI, scripts).
  const cookie = cookieSession(req);
  const fromCookie = cookie ? sessions.get(cookie) : undefined;
  if (fromCookie && fromCookie.expiresAt > Date.now()) {
    if (!["GET", "HEAD"].includes(req.method ?? "GET") && req.headers["x-hangar-csrf"] !== fromCookie.csrf) return fail("forbidden", "this change needs the session's CSRF token (X-Hangar-CSRF)");
    return fromCookie.user;
  }
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return fail("unauthorized", "not signed in");
  const session = sessions.get(token);
  if (session && session.expiresAt > Date.now()) return session.user;
  const api = tokens.find((t) => t.secret === token);
  if (api) return api.owner;
  return fail("unauthorized", "session expired; sign in again");
}

const view = (e: StoredEnv): Environment => {
  const { plan: _plan, spec: _spec, deletingBy: _by, ...rest } = e;
  return rest;
};

/** The broker's list filters (`GET /v1/environments`), over the mock's arrays. */
function listPage<T extends StoredEnv>(items: T[], query: URLSearchParams, toView: (e: T) => unknown) {
  const states = (query.get("state") ?? "").split(",").filter(Boolean);
  const labels = query.getAll("label").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const);
  const q = (query.get("q") ?? "").toLowerCase();
  const matching = items.filter(
    (e) =>
      (!states.length || states.includes(e.state)) &&
      (!query.get("template") || e.template === query.get("template")) &&
      (!query.get("provider") || e.provider === query.get("provider")) &&
      labels.every(([k, v]) => e.labels[k] === v) &&
      (!q || [e.envId, e.template ?? "", ...Object.entries(e.labels).flat()].some((text) => text.toLowerCase().includes(q))),
  );
  const start = Number(query.get("cursor") ?? 0);
  const limit = Math.min(200, Number(query.get("limit") ?? 50));
  const end = start + limit;
  return { items: matching.slice(start, end).map(toView), ...(end < matching.length ? { nextCursor: String(end) } : {}) };
}
const templateView = (t: (typeof templates)[number]): TemplateView => {
  const { owner: _owner, ...rest } = t;
  return rest;
};
const providerView = (p: StoredProvider): ProviderView => {
  const { owner: _owner, secret: _secret, ...rest } = p;
  return { ...rest, environments: environments.filter((e) => e.provider === p.name).length };
};

const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms * Math.min(1, SPEED)));

function testProvider(input: Record<string, unknown>): ProviderTestResult {
  const kind = String(input.kind ?? "kubernetes");
  const auth = (input.auth ?? {}) as Record<string, string>;
  const server = String(input.apiServer ?? (auth.method === "kubeconfig" ? "(from kubeconfig)" : ""));
  const namespace = String(input.namespace ?? "");
  const checks: ProviderTestResult["checks"] = [];
  const add = (name: string, ok: boolean, message: string) => (checks.push({ name, ok, message }), ok);
  const skip = (...names: string[]) => names.forEach((n) => add(n, false, "skipped: an earlier check failed"));
  if (!server || /unreachable|invalid/.test(server)) {
    add("API server reachable", false, `dial tcp ${server || "(no server)"}: connect: connection timed out after 5s`);
    skip("Credentials accepted", "Namespace", "RBAC");
  } else if (!input.insecureSkipTlsVerify && /self-signed/.test(server)) {
    add("API server reachable", false, "x509: certificate signed by unknown authority. Paste the cluster's CA certificate, or (not recommended) skip TLS verification.");
    skip("Credentials accepted", "Namespace", "RBAC");
  } else {
    add("API server reachable", true, `${input.insecureSkipTlsVerify ? "TLS NOT verified" : "TLS verified"}, ${kind === "openshift" ? "OpenShift 4.16 (Kubernetes v1.29.8)" : "Kubernetes v1.31.4"}`);
    if (auth.token === "bad" || auth.key === "bad") {
      add("Credentials accepted", false, "401 Unauthorized: the token was rejected (expired, or for another cluster)");
      skip("Namespace", "RBAC");
    } else {
      add("Credentials accepted", true, auth.method === "kubeconfig" ? `authenticated via context ${auth.context ?? "(current)"}` : "authenticated as system:serviceaccount:" + namespace + ":hangar");
      if (namespace.includes("missing")) {
        add("Namespace", false, `namespaces "${namespace}" not found`);
        skip("RBAC");
      } else {
        add("Namespace", true, `${namespace} exists`);
        add("RBAC", !namespace.includes("readonly"), namespace.includes("readonly") ? `cannot create pods in ${namespace} (forbidden)` : "can manage pods, persistentvolumeclaims, secrets, services, networkpolicies and pods/exec");
      }
    }
  }
  if (kind === "openshift") add("Security context", true, "restricted-v2 SCC: environments run as a random non-root UID");
  return { ok: checks.every((c) => c.ok), testedAt: now(), checks };
}

function validateProvider(input: Record<string, unknown>, creating: boolean) {
  if (creating && (typeof input.name !== "string" || !NAME.test(input.name))) fail("invalid_spec", "name: lowercase letters, digits and dashes", "name");
  if (!["kubernetes", "openshift"].includes(String(input.kind))) fail("invalid_spec", "kind: expected kubernetes or openshift", "kind");
  if (typeof input.namespace !== "string" || !NAME.test(input.namespace)) fail("invalid_spec", "namespace: must be a valid Kubernetes namespace", "namespace");
  const auth = input.auth as Record<string, string> | undefined;
  if (creating && !auth) fail("invalid_spec", "auth: required", "auth");
  if (auth?.method !== "kubeconfig" && !String(input.apiServer ?? "").startsWith("https://")) fail("invalid_spec", "apiServer: must be an https:// URL", "apiServer");
  if (auth?.method === "token" && !auth.token) fail("invalid_spec", "auth.token: required", "auth.token");
}

function preview(source: string, providerName: string | undefined, user: string) {
  const unsupported: { field: string; reason: string }[] = [];
  try {
    const template = parseSpecText(source, "template");
    const provider = providers.find((p) => p.name === providerName);
    if (provider && provider.kind !== "operator") {
      for (const field of ["build", "features", "mounts", "runArgs", "dockerComposeFile"]) if (field in template) unsupported.push({ field, reason: `the kubernetes provider does not support ${field}` });
    }
    const { spec } = resolveSpec({ defaults: DEFAULTS, template: { name: "this-template", spec: template }, user: overrides.get(user) });
    const resolved = checkPolicy(spec, POLICY, { user, runtimes: [] });
    const hangar = resolved.customizations.hangar;
    const placeholders: Record<string, string> = {
      "artifactory.url": POLICY.artifactory!.url,
      "artifactory.pypi.default": hangar.operator?.artifactory?.ecosystems.pypi?.default ?? "not configured",
      "artifactory.npm.default": hangar.operator?.artifactory?.ecosystems.npm?.default ?? "not configured",
      "artifactory.docker.default": hangar.operator?.artifactory?.ecosystems.docker?.default ?? "not configured",
      "network.profile": hangar.network ?? "the default",
      forges: FORGES.map((f) => f.host).join(", "),
      osPackages: "allowed with `sudo apt-get install` / `sudo dnf install` when the environment starts as root and the image has sudo",
      workspace: resolved.workspaceFolder ?? "/workspace",
    };
    const instructions = typeof hangar.instructions === "string" ? { text: `${INSTRUCTIONS_TITLE}\n\n${fillPlaceholders(hangar.instructions, placeholders)}`, operator: operatorInstructions(POLICY), placeholders } : undefined;
    const artifactory = { url: POLICY.artifactory!.url, defaults: Object.fromEntries(Object.entries(POLICY.artifactory!.ecosystems).map(([k, v]) => [k, (v as { default: unknown }).default])), allowRepos: POLICY.artifactory!.allowRepos, osPackages: POLICY.osPackages };
    return { ok: true, resolved, specHash: specHash(resolved), unsupported, ...(instructions ? { instructions } : {}), artifactory };
  } catch (cause) {
    const error = HangarError.wrap(cause);
    return { ok: false, error: { code: error.code, message: error.message, ...(error.path ? { path: error.path } : {}) }, unsupported };
  }
}

const ENV = /^\/v1\/environments\/([^/:]+)(?::(resume|pause|connect|recreate)|\/(events))?$/;

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://mock");
  const path = url.pathname;
  const method = req.method ?? "GET";
  await delay(120);

  if (method === "GET" && path === "/healthz") return send(res, 200, { ok: true });
  if (method === "GET" && path === "/.well-known/hangar") {
    return send(res, 200, { name: "hangar", instanceName: "dev-eu1", protocols: ["hangar/1"], apiBase: "/v1", auth: { kind: "token" } });
  }
  if (method === "GET" && path === "/v1/auth/providers") return send(res, 200, { items: SIGN_IN });
  const startSession = (username: string, remember: boolean) => {
    const token = `hgc_${randomBytes(24).toString("base64url")}`;
    const csrf = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + 12 * 3600e3;
    sessions.set(token, { user: username, expiresAt, csrf });
    const u = USERS[username]!;
    const cookie = `hangar_session=${token}; Path=/; HttpOnly; SameSite=Lax${remember ? `; Max-Age=${12 * 3600}` : ""}`;
    return { cookie, body: { user: { id: username, name: u.name, email: u.email, admin: u.admin, via: "session" }, expiresAt: new Date(expiresAt).toISOString(), csrf } };
  };
  if (method === "POST" && path === "/v1/auth/session") {
    const { username, password, provider, remember } = (await body(req)) as { username?: string; password?: string; provider?: string; remember?: boolean };
    const t = Date.now();
    while (failedLogins.length && failedLogins[0]! < t - 60_000) failedLogins.shift();
    if (failedLogins.length >= 5) {
      const retry = Math.ceil((failedLogins[0]! + 60_000 - t) / 1000);
      return send(res, 429, { error: { code: "quota_exceeded", message: "too many sign-in attempts", retryable: true } }, { "retry-after": String(retry) });
    }
    if (provider === "ldap" && username === "ldap-down") return fail("backend_unavailable", "LDAP server ldaps://ldap.corp.internal:636 is unreachable");
    const user = username ? USERS[username] : undefined;
    if (!user || !user.password || user.password !== password) {
      failedLogins.push(t);
      return fail("unauthorized", "invalid username or password");
    }
    const started = startSession(username!, !!remember);
    return send(res, 200, started.body, { "set-cookie": started.cookie });
  }
  if (method === "GET" && path === "/v1/auth/session") {
    const session = sessions.get(cookieSession(req) ?? "");
    if (!session || session.expiresAt <= Date.now()) return fail("unauthorized", "not signed in");
    const u = USERS[session.user]!;
    return send(res, 200, { user: { id: session.user, name: u.name, email: u.email, admin: u.admin, via: "session" }, expiresAt: new Date(session.expiresAt).toISOString(), csrf: session.csrf });
  }
  const oidcStart = /^\/v1\/auth\/oidc\/([^/]+)\/start$/.exec(path);
  if (method === "GET" && oidcStart) {
    // The mock's identity provider signs Alice in at once.
    const started = startSession("alice", url.searchParams.get("remember") === "1");
    const back = url.searchParams.get("return") ?? "/environments";
    res.writeHead(302, { location: back.startsWith("/") && !back.startsWith("//") ? back : "/environments", "set-cookie": started.cookie });
    return void res.end();
  }
  if (method === "POST" && path === "/v1/auth/invites:accept") {
    const { token, password, remember } = (await body(req)) as { token?: string; password?: string; remember?: boolean };
    const userId = invites.get(token ?? "");
    if (!userId) return fail("unauthorized", "this invite is used, expired or unknown");
    if (!password || password.length < 12) return fail("invalid_spec", "password: at least 12 characters", "password");
    invites.delete(token!);
    USERS[userId]!.password = password;
    const started = startSession(userId, !!remember);
    return send(res, 200, started.body, { "set-cookie": started.cookie });
  }
  if (method === "POST" && path === "/v1/auth/login") {
    const { username, password } = (await body(req)) as { username?: string; password?: string };
    const t = Date.now();
    while (failedLogins.length && failedLogins[0]! < t - 60_000) failedLogins.shift();
    if (failedLogins.length >= 5) {
      const retry = Math.ceil((failedLogins[0]! + 60_000 - t) / 1000);
      return send(res, 429, { error: { code: "quota_exceeded", message: "too many sign-in attempts", retryable: true } }, { "retry-after": String(retry) });
    }
    if (username === "ldap-down") return fail("backend_unavailable", "LDAP server ldaps://ldap.corp.internal:636 is unreachable");
    const user = username ? USERS[username] : undefined;
    if (!user || user.password !== password) {
      failedLogins.push(t);
      return fail("unauthorized", "invalid username or password");
    }
    const token = `hs_${randomBytes(24).toString("base64url")}`;
    const expiresAt = Date.now() + 12 * 3600e3;
    sessions.set(token, { user: username!, expiresAt, csrf: "" });
    return send(res, 200, {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      user: { id: username, name: user.name, email: user.email, admin: user.admin, via: "session" },
    });
  }

  if (method === "GET" && path === "/v1/oauth/callback") {
    const [owner, host] = (url.searchParams.get("state") ?? "").split(" ");
    forgeAccounts.get(owner!)?.set(host!, { via: "oauth", account: owner, expiresAt: new Date(Date.now() + 2 * 3600e3).toISOString(), lastRefreshedAt: new Date().toISOString() });
    res.writeHead(302, { location: `/account?${new URLSearchParams(owner ? { forge: host!, connected: "1" } : { error: "This sign-in link expired" })}` });
    return void res.end();
  }
  const user = principal(req);
  const u = USERS[user]!;

  if (method === "POST" && path === "/v1/auth/logout") {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (token) sessions.delete(token);
    return send(res, 200, {});
  }
  if (method === "DELETE" && path === "/v1/auth/session") {
    sessions.delete(cookieSession(req) ?? "");
    return send(res, 200, {}, { "set-cookie": "hangar_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" });
  }
  if (method === "POST" && path === "/v1/auth/invites") {
    if (!u.admin) return fail("forbidden", "only admins invite people");
    const input = (await body(req)) as { user?: string; name?: string; email?: string; reset?: boolean };
    if (!input.user || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(input.user)) return fail("invalid_spec", "user: lowercase letters, digits, dots, dashes and underscores", "user");
    // An existing account's invite resets its password (the real broker asks for reset: true when it signs in elsewhere).
    const reset = input.user in USERS;
    if (!reset && input.reset) return fail("not_found", `there is no account ${input.user} to reset; leave out reset to invite someone new`, "reset");
    const token = `hgi_${randomBytes(18).toString("base64url")}`;
    invites.set(token, input.user);
    USERS[input.user] ??= { password: "", name: input.name ?? input.user, email: input.email ?? "", admin: false };
    return send(res, 201, { user: input.user, url: `${req.headers.origin ?? "http://127.0.0.1:5173"}/invite#${token}`, expiresAt: new Date(Date.now() + 72 * 3600e3).toISOString(), reset });
  }
  if (method === "PUT" && path === "/v1/me/password") {
    const { current, password } = (await body(req)) as { current?: string; password?: string };
    if (current !== u.password) return fail("unauthorized", "that is not your current password");
    if (!password || password.length < 12) return fail("invalid_spec", "password: at least 12 characters", "password");
    u.password = password;
    return send(res, 200, {});
  }
  if (path === "/v1/me/retention") {
    if (method === "PUT") {
      const input = (await body(req)) as Record<string, number>;
      if (input.deletedDays !== undefined && input.deletedDays > 90) return fail("policy_denied", "policy keeps deletedDays between 1 and 90 days (retention.deletedDays)", "deletedDays");
      retentionByUser.set(user, input);
    }
    return send(res, 200, retentionView(retentionByUser.get(user) ?? {}));
  }
  // Environment networks: the caller's own, by name.
  const networkView = (n: NetworkRow, withPairs: boolean) => ({
    id: n.id,
    name: n.name,
    owner: n.owner,
    ...(n.org ? { org: n.org } : {}),
    createdAt: n.createdAt,
    members: n.members.flatMap((m) => {
      const e = environments.find((x) => x.envId === m.envId);
      if (!e) return [];
      return [{ envId: e.envId, name: e.name, ref: e.owner === n.owner ? e.name : `${e.owner}/${e.name}`, host: `${e.name}.${n.name}.hangar`, ports: networkPorts.get(`${n.id} ${e.envId}`) ?? [], provider: e.provider, joined: m.joined, ...(m.names ? { names: m.names } : {}), addedAt: m.addedAt }];
    }),
    ...(withPairs ? { pairs: n.pairs } : {}),
  });
  if (path === "/v1/networks" && method === "GET") return send(res, 200, { items: [...networks.values()].filter((n) => n.owner === user).map((n) => networkView(n, false)) });
  if (path === "/v1/networks" && method === "POST") {
    const input = (await body(req)) as { name?: string; org?: string };
    const name = input.name ?? "";
    if (!/^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$/.test(name)) return fail("invalid_spec", "a network name is lowercase letters, digits and dashes", "name");
    if (networks.has(name)) return fail("conflict", `you have a network called ${name} already`, "name");
    const n: NetworkRow = { id: `net-${randomBytes(8).toString("hex")}`, name, owner: user, createdAt: now(), members: [], pairs: [] };
    networks.set(name, n);
    return send(res, 201, networkView(n, true));
  }
  const networkMatch = /^\/v1\/networks\/([^/:]+)(?:\/(members)(?:\/([^/]+))?)?$/.exec(path);
  if (networkMatch) {
    const n = networks.get(decodeURIComponent(networkMatch[1]!));
    if (!n || n.owner !== user) return fail("not_found", `no network ${decodeURIComponent(networkMatch[1]!)}`);
    if (!networkMatch[2] && method === "GET") return send(res, 200, networkView(n, true));
    if (!networkMatch[2] && method === "DELETE") return (networks.delete(n.name), send(res, 200, {}));
    if (networkMatch[2] && !networkMatch[3] && method === "POST") {
      const ref = ((await body(req)) as { env?: string }).env ?? "";
      const e = environments.find((x) => (x.envId === ref || x.name === ref || `${x.owner}/${x.name}` === ref) && x.state !== "deleted");
      if (!e) return fail("not_found", `no environment ${ref}`, "env");
      if (e.owner !== user) return fail("forbidden", `adding ${ref} to a network needs the admin role on it`, "env");
      if (!n.members.some((m) => m.envId === e.envId)) n.members.push({ envId: e.envId, addedAt: now(), joined: e.state === "ready", ...(e.state === "ready" ? { names: "hosts" as const } : {}) });
      return send(res, 200, networkView(n, true));
    }
    if (networkMatch[3] && method === "DELETE") {
      const ref = decodeURIComponent(networkMatch[3]);
      const e = environments.find((x) => x.envId === ref || x.name === ref || `${x.owner}/${x.name}` === ref);
      if (!e || !n.members.some((m) => m.envId === e.envId)) return fail("not_found", `${ref} is not in network ${n.name}`);
      n.members = n.members.filter((m) => m.envId !== e.envId);
      n.pairs = n.pairs.filter((p) => p.from !== e.envId && p.to !== e.envId);
      return send(res, 200, {});
    }
  }
  const netPortMatch = /^\/v1\/environments\/([^/:]+)\/network-ports(?:\/([0-9]{1,5}))?$/.exec(path);
  if (netPortMatch) {
    const envId = decodeURIComponent(netPortMatch[1]!);
    const within = [...networks.values()].filter((n) => n.members.some((m) => m.envId === envId));
    const pick = (given: string | null | undefined) => within.filter((n) => (given ? n.id === given || n.name === given : true));
    if (method === "POST") {
      const { port, network } = (await body(req)) as { port?: number; network?: string };
      const targets = pick(network);
      if (targets.length !== 1) return send(res, 400, { error: { code: "invalid_spec", message: targets.length ? "say which network the port is for" : "not in that network" } });
      const key = `${targets[0]!.id} ${envId}`;
      networkPorts.set(key, [...new Set([...(networkPorts.get(key) ?? []), Number(port)])].sort((a, b) => a - b));
    }
    if (method === "DELETE") {
      for (const n of pick(url.searchParams.get("network"))) {
        const key = `${n.id} ${envId}`;
        networkPorts.set(key, (networkPorts.get(key) ?? []).filter((p) => p !== Number(netPortMatch[2])));
      }
    }
    const per = within.map((n) => ({ id: n.id, name: n.name, ...(n.org ? { org: n.org } : {}), ports: networkPorts.get(`${n.id} ${envId}`) ?? [] }));
    return send(res, 200, { items: [...new Set(per.flatMap((n) => n.ports))].sort((a, b) => a - b), networks: per });
  }
  const moveMatch = /^\/v1\/environments\/([^/:]+):move$/.exec(path);
  if (moveMatch && method === "POST") {
    const e = environments.find((x) => x.envId === decodeURIComponent(moveMatch[1]!) && x.owner === user);
    if (!e) return fail("not_found", `no environment ${moveMatch[1]}`);
    const input = (await body(req)) as { provider?: string; dryRun?: boolean };
    const to = providers.find((p) => p.name === input.provider);
    if (!to) return fail("invalid_spec", `no provider ${input.provider}`, "provider");
    if (to.name === e.provider) return fail("conflict", `${e.name} is already on ${e.provider}`, "provider");
    if (to.adoptsEnvId === false) return fail("invalid_spec", `${to.name} cannot start an environment under an id it did not choose, so nothing can be moved onto it`, "provider");
    const result = { envId: e.envId, name: e.name, from: e.provider, to: to.name, fidelity: "workspace", notes: to.name === "ocp-lab" ? ["ocp-lab runs it as the user OpenShift assigns: peers' names go in HANGAR_PEERS, not /etc/hosts."] : [] };
    if (input.dryRun) return send(res, 200, { ...result, dryRun: true });
    e.provider = to.name;
    setPlan(e, BOOT);
    return send(res, 200, result);
  }
  // Orgs: the caller's, with members for one; owners and admins manage them.
  const orgView = (o: OrgRow, withMembers: boolean) => ({
    slug: o.slug,
    name: o.name,
    role: o.members.get(user)!.role,
    createdAt: o.createdAt,
    ...(withMembers ? { members: [...o.members].map(([id, m]) => ({ user: id, name: USERS[id]?.name, role: m.role, joinedAt: m.joinedAt })) } : {}),
  });
  if (path === "/v1/orgs" && method === "GET") return send(res, 200, { items: [...orgs.values()].filter((o) => o.members.has(user)).map((o) => orgView(o, false)) });
  if (path === "/v1/orgs" && method === "POST") {
    const input = (await body(req)) as { slug?: string; name?: string };
    if (!input.slug || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(input.slug)) return fail("invalid_spec", "slug: lowercase letters, digits and dashes, at most 39", "slug");
    if (orgs.has(input.slug) || USERS[input.slug]) return fail("conflict", `${input.slug} is taken; choose another`, "slug");
    const o: OrgRow = { slug: input.slug, name: input.name ?? input.slug, createdAt: now(), members: new Map([[user, { role: "owner", joinedAt: now() }]]), retention: {} };
    orgs.set(o.slug, o);
    return send(res, 201, orgView(o, true));
  }
  const orgMatch = /^\/v1\/orgs\/([^/]+)(?:\/(members|retention)(?:\/([^/]+))?)?$/.exec(path);
  if (orgMatch) {
    const o = orgs.get(decodeURIComponent(orgMatch[1]!));
    if (!o || !o.members.has(user)) return fail("not_found", `no org ${orgMatch[1]}`);
    const role = o.members.get(user)!.role;
    const manage = () => role !== "member" || fail("forbidden", `that needs the admin role in ${o.slug}, and you are a member`);
    if (!orgMatch[2] && method === "GET") return send(res, 200, orgView(o, true));
    if (orgMatch[2] === "retention") {
      if (method === "PUT") (manage(), (o.retention = (await body(req)) as Record<string, number>));
      return send(res, 200, retentionView(o.retention));
    }
    if (orgMatch[2] === "members" && !orgMatch[3] && method === "POST") {
      manage();
      const input = (await body(req)) as { user?: string; role?: "owner" | "admin" | "member" };
      if (!input.user || !USERS[input.user]) return fail("not_found", `nobody called ${input.user} has signed in here; they sign in once, then you add them`, "user");
      o.members.set(input.user, { role: input.role ?? "member", joinedAt: o.members.get(input.user)?.joinedAt ?? now() });
      return send(res, 200, orgView(o, true));
    }
    if (orgMatch[2] === "members" && orgMatch[3] && method === "DELETE") {
      const member = decodeURIComponent(orgMatch[3]);
      if (member !== user) manage();
      o.members.delete(member);
      return send(res, 200, {});
    }
  }
  if (method === "GET" && path === "/v1/me") return send(res, 200, { id: user, name: u.name, email: u.email, admin: u.admin, via: "session" });
  if (method === "POST" && path === "/v1/hello") {
    const mine = environments.filter((e) => e.owner === user);
    return send(res, 200, {
      protocol: "hangar/1",
      user: { id: user, name: u.name },
      quotas: { running: 4, total: 20, used: { running: mine.filter((e) => !["paused", "failed", "deleted"].includes(e.state)).length, total: mine.length } },
      runtimes: RUNTIMES,
    });
  }

  // Tokens
  if (path === "/v1/me/tokens" && method === "GET") return send(res, 200, { items: tokens.filter((t) => t.owner === user).map(({ owner: _o, secret: _s, ...t }) => t) });
  if (path === "/v1/me/tokens" && method === "POST") {
    const { name, expiresInDays, scopes, limits } = (await body(req)) as { name?: string; expiresInDays?: number; scopes?: ApiToken["scopes"]; limits?: ApiToken["limits"] };
    if (!name?.trim()) fail("invalid_spec", "name: required", "name");
    const secret = `hgr_${randomBytes(24).toString("base64url")}`;
    const token = { id: id("tok"), owner: user, name: name!.trim(), createdAt: now(), expiresAt: new Date(Date.now() + (expiresInDays ?? 90) * 86400e3).toISOString(), scopes: scopes ?? ["admin" as const], ...(limits ? { limits } : {}), secret };
    tokens.push(token);
    const { owner: _o, secret: _s, ...rest } = token;
    return send(res, 201, { ...rest, token: secret });
  }
  const tokenMatch = /^\/v1\/me\/tokens\/([^/]+)$/.exec(path);
  if (tokenMatch && method === "DELETE") {
    const i = tokens.findIndex((t) => t.id === decodeURIComponent(tokenMatch[1]!) && t.owner === user);
    if (i === -1) fail("not_found", "no such token");
    tokens.splice(i, 1);
    return send(res, 200, {});
  }

  // Connected forge accounts; the mock "forge" approves at once.
  const accounts = forgeAccounts.get(user) ?? new Map<string, Record<string, unknown>>();
  forgeAccounts.set(user, accounts);
  const forgeView = (forge: (typeof FORGES)[number]) => {
    const account = accounts.get(forge.host);
    return { ...forge, connected: !!account, ...account };
  };
  if (path === "/v1/forges" && method === "GET") return send(res, 200, { items: FORGES.map(forgeView) });
  const forgeMatch = /^\/v1\/forges\/([^/]+?)(\/oauth:start|\/token)?$/.exec(path);
  const forge = forgeMatch && FORGES.find((f) => f.host === decodeURIComponent(forgeMatch[1]!));
  if (forgeMatch && !forge) fail("not_found", "forge not configured");
  if (forge && forgeMatch?.[2] === "/oauth:start" && method === "POST") {
    return send(res, 200, { authorizeUrl: `/v1/oauth/callback?${new URLSearchParams({ code: "mock", state: `${user} ${forge.host}` })}` });
  }
  if (forge && forgeMatch?.[2] === "/token" && method === "PUT") {
    const { token } = await body(req);
    if (typeof token !== "string" || !token.startsWith("pat-")) fail("invalid_spec", `${forge.host} rejected the token (HTTP 401)`, "token");
    accounts.set(forge.host, { via: "token", account: user, scopes: ["api"] });
    return send(res, 200, forgeView(forge));
  }
  if (forge && !forgeMatch?.[2] && method === "DELETE") {
    if (!accounts.delete(forge.host)) fail("not_found", `no ${forge.host} account is connected`);
    return send(res, 200, {});
  }

  // Artifactory: any token that starts with "art-" is accepted
  if (path === "/v1/artifactory" && method === "GET") {
    const account = artifactoryAccounts.get(user);
    return send(res, 200, { configured: true, url: POLICY.artifactory!.url, connected: !!account, ...account });
  }
  if (path === "/v1/artifactory/token" && method === "PUT") {
    const { token, username } = await body(req);
    if (typeof token !== "string" || !token.startsWith("art-")) fail("invalid_spec", "Artifactory rejected the token (HTTP 401)", "token");
    artifactoryAccounts.set(user, { username: typeof username === "string" && username ? username : user, connectedAt: now() });
    return send(res, 200, { configured: true, url: POLICY.artifactory!.url, connected: true, ...artifactoryAccounts.get(user) });
  }
  if (path === "/v1/artifactory" && method === "DELETE") {
    if (!artifactoryAccounts.delete(user)) fail("not_found", "no Artifactory account is connected");
    return send(res, 200, {});
  }
  if (path === "/v1/artifactory/repositories" && method === "GET") {
    const type = { apt: "debian" }[url.searchParams.get("type") ?? ""] ?? url.searchParams.get("type");
    return send(res, 200, { items: ARTIFACTORY_REPOS.filter((r) => !type || r.packageType === type) });
  }

  // Credentials and overrides
  const creds = credentials.get(user) ?? new Map<string, string>();
  credentials.set(user, creds);
  if (path === "/v1/me/credentials" && method === "GET") return send(res, 200, { items: [...creds.keys()].sort().map((name) => ({ name })) });
  const credMatch = /^\/v1\/me\/credentials\/([^/]+)$/.exec(path);
  if (credMatch) {
    const name = decodeURIComponent(credMatch[1]!);
    if (method === "PUT") {
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) fail("invalid_spec", `invalid credential name ${name}`, "name");
      const { value } = await body(req);
      if (typeof value !== "string" || !value) fail("invalid_spec", "body must be { value: string }", "value");
      creds.set(name, value as string);
      return send(res, 200, { name });
    }
    if (method === "DELETE") return (creds.delete(name), send(res, 200, { name }));
  }
  if (path === "/v1/me/overrides") {
    if (method === "GET") return send(res, 200, overrides.get(user) ?? {});
    if (method === "PUT") {
      const spec = await body(req);
      const allowed = ["customizations.hangar.mcp", "customizations.hangar.skills", "remoteEnv"];
      const walk = (value: unknown, prefix: string): void => {
        if (allowed.includes(prefix) || prefix === "customizations.hangar.schemaVersion") return;
        if (value && typeof value === "object" && !Array.isArray(value) && (prefix === "" || allowed.some((a) => a.startsWith(`${prefix}.`)))) {
          for (const [k, v] of Object.entries(value)) walk(v, prefix ? `${prefix}.${k}` : k);
          return;
        }
        fail("forbidden", `per-user overrides may only change ${allowed.join(", ")}; got ${prefix}`, prefix);
      };
      walk(spec, "");
      overrides.set(user, spec as Spec);
      return send(res, 200, spec);
    }
    if (method === "DELETE") return (overrides.delete(user), send(res, 200, {}));
  }

  // Templates and catalog
  if (path === "/v1/templates" && method === "GET") {
    return send(res, 200, { items: templates.filter((t) => t.scope === "shared" || t.owner === user).map((t) => templateView({ ...t, scope: t.owner === user ? "user" : t.scope })) });
  }
  if (path === "/v1/templates" && method === "POST") {
    const input = await body(req);
    if (typeof input.name !== "string" || !NAME.test(input.name)) fail("invalid_spec", "name: lowercase letters, digits and dashes", "name");
    if (templates.some((t) => t.owner === user && t.name === input.name)) fail("conflict", `you already have a template named ${input.name}`, "name");
    parseSpecText(String(input.source ?? ""), "source");
    const t = { name: input.name as string, ...(input.description ? { description: String(input.description) } : {}), scope: "user" as const, author: user, owner: user, ref: `${user}/${input.name}`, visibility: (input.visibility === "public" ? "public" : "private") as "public" | "private", tags: (input.tags as string[]) ?? [], source: String(input.source), uses: 0, createdAt: now(), updatedAt: now() };
    templates.push(t);
    return send(res, 201, templateView(t));
  }
  const tplMatch = /^\/v1\/templates\/([^/]+)$/.exec(path);
  if (tplMatch) {
    const t = templates.find((x) => x.owner === user && x.name === decodeURIComponent(tplMatch[1]!));
    if (!t) return fail("not_found", "no such template");
    if (method === "PUT") {
      const input = await body(req);
      parseSpecText(String(input.source ?? ""), "source");
      Object.assign(t, { source: String(input.source), description: input.description ? String(input.description) : undefined, visibility: input.visibility === "public" ? "public" : "private", tags: input.tags ?? [], updatedAt: now() });
      return send(res, 200, templateView(t));
    }
    if (method === "DELETE") return (templates.splice(templates.indexOf(t), 1), send(res, 200, {}));
  }
  if (path === "/v1/catalog/templates" && method === "GET") {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const tag = url.searchParams.get("tag") ?? "";
    const items = templates
      .filter((t) => t.visibility === "public")
      .filter((t) => !tag || t.tags.includes(tag))
      .filter((t) => !q || [t.name, t.description ?? "", t.author ?? "", ...t.tags].some((s) => s.toLowerCase().includes(q)))
      .sort((a, b) => b.uses - a.uses)
      .map((t) => templateView({ ...t, scope: "public" }));
    return send(res, 200, { items });
  }
  const copyMatch = /^\/v1\/catalog\/templates\/([^/]+)\/([^/:]+):copy$/.exec(path);
  if (copyMatch && method === "POST") {
    const source = templates.find((t) => t.visibility === "public" && t.ref === `${decodeURIComponent(copyMatch[1]!)}/${decodeURIComponent(copyMatch[2]!)}`);
    if (!source) return fail("not_found", "no such public template");
    const { name = source.name } = (await body(req)) as { name?: string };
    if (templates.some((t) => t.owner === user && t.name === name)) fail("conflict", `you already have a template named ${name}`, "name");
    const t = { ...source, name, scope: "user" as const, author: user, owner: user, ref: `${user}/${name}`, visibility: "private" as const, uses: 0, createdAt: now(), updatedAt: now() };
    templates.push(t);
    return send(res, 201, templateView(t));
  }

  // Images
  if (path === "/v1/images" && method === "GET") return send(res, 200, { items: images.filter((i) => i.scope === "shared" || i.owner === user).map(({ owner: _o, ...i }) => i) });
  if (path === "/v1/images" && method === "POST") {
    const input = await body(req);
    if (typeof input.ref !== "string" || !input.ref.trim()) fail("invalid_spec", "ref: required", "ref");
    if (typeof input.label !== "string" || !input.label.trim()) fail("invalid_spec", "label: required", "label");
    const image = { id: id("img"), scope: "user" as const, owner: user, ref: String(input.ref).trim(), label: String(input.label).trim(), ...(input.description ? { description: String(input.description) } : {}), ...(input.defaultUser ? { defaultUser: String(input.defaultUser) } : {}), createdAt: now() };
    images.push(image);
    const { owner: _o, ...rest } = image;
    return send(res, 201, rest);
  }
  const imgMatch = /^\/v1\/images\/([^/]+)$/.exec(path);
  if (imgMatch && method === "DELETE") {
    const i = images.findIndex((x) => x.id === decodeURIComponent(imgMatch[1]!) && x.owner === user);
    if (i === -1) fail("not_found", "no such image");
    images.splice(i, 1);
    return send(res, 200, {});
  }

  // Storage (phase 6a): what each environment's snapshots take (a size made up from its id), the hosted quota, buckets.
  if (path === "/v1/storage" && method === "GET") {
    const seed = (envId: string) => parseInt(envId.replace(/\D/g, "").slice(-4) || "7", 10);
    const mine = [...environments, ...deletedEnvs.slice(0, 1)].filter((e) => e.owner === user);
    const items = mine.map((e) => {
      const n = seed(e.envId);
      const snapshots = e.state === "provisioning" || e.state === "bootstrapping" ? 0 : (n % 4) + (e.state === "paused" ? 1 : 0);
      const inBucket = n % 6 === 0;
      // One in a bucket whose keys stopped working: its old snapshots are kept, unreachable.
      return { envId: e.envId, name: e.name, owner: e.owner, state: e.state, snapshots, bytes: snapshots * ((n * 7919) % 90_000_000), diskSnapshots: n % 5 === 0 ? 1 : 0, stores: snapshots ? [inBucket ? "Bucket team-archive" : "Hosted"] : [], ...(snapshots ? { lastSnapshotAt: ago((n % 300) * 37) } : {}), ...(inBucket && snapshots ? { unreachable: 1 } : {}) };
    });
    const query = new URL(req.url ?? "/", "http://x").searchParams;
    const sorted = sortStorage(items, StorageSort.parse(query.get("sort") ?? "size"));
    // A page at a time, like the broker: the cursor here is only where the next page starts.
    const limit = Math.max(1, Number(query.get("limit") ?? 200));
    const start = Number(query.get("cursor") ?? 0);
    const page = sorted.slice(start, start + limit);
    const used = items.filter((i) => i.stores[0] === "Hosted").reduce((n, i) => n + i.bytes, 0);
    return send(res, 200, { items: page, ...(start + limit < sorted.length ? { nextCursor: String(start + limit) } : {}), totalBytes: items.reduce((n, i) => n + i.bytes, 0), quotas: [{ owner: user, usedBytes: used, limitBytes: 1e9, level: used >= 1e9 ? "full" : used >= 8e8 ? "warning" : "ok" }], defaultStore: stores.some((b) => b.owner === user) ? `Bucket ${stores.find((b) => b.owner === user)!.name}` : "Hosted" });
  }
  if (path === "/v1/stores" && method === "GET") return send(res, 200, { items: stores.filter((b) => b.owner === user) });
  if (path === "/v1/stores:test" && method === "POST") {
    const input = await body(req);
    const ok = !/denied/.test(String(input.bucket));
    return send(res, 200, { ok, testedAt: now(), checks: [{ name: "write", ok, message: ok ? "wrote a test object" : "the snapshot store's PUT failed: 403 AccessDenied" }, { name: "read", ok, message: ok ? "read it back" : "skipped: an earlier step failed" }, { name: "delete", ok, message: ok ? "deleted it" : "skipped: an earlier step failed" }] });
  }
  if (path === "/v1/stores" && method === "POST") {
    const input = await body(req);
    if (stores.some((b) => b.owner === user)) fail("conflict", "you have a bucket already; remove it first to use another");
    const id = `st-mock${Math.random().toString(36).slice(2, 9)}`;
    const store = { id, name: String(input.name), kind: "s3" as const, owner: user, ref: `bucket:${id}`, endpoint: String(input.endpoint), region: String(input.region ?? "us-east-1"), bucket: String(input.bucket), prefix: String(input.prefix ?? ""), forcePathStyle: input.forcePathStyle !== false, createdAt: now(), snapshots: 0, bytes: 0 };
    stores.push(store);
    return send(res, 201, store);
  }
  const storeMatch = /^\/v1\/stores\/([^/:]+)$/.exec(path);
  if (storeMatch && method === "PATCH") {
    const store = stores.find((b) => b.owner === user && b.name === decodeURIComponent(storeMatch[1]!));
    if (!store) fail("not_found", "no such bucket");
    const input = await body(req);
    if (/denied/.test(String(input.accessKeyId ?? ""))) fail("invalid_spec", "the bucket did not work, so nothing changed: write: the snapshot store's PUT failed: 403 AccessDenied");
    if (store!.snapshots > 0 && ((input.bucket !== undefined && input.bucket !== store!.bucket) || (input.prefix !== undefined && input.prefix !== store!.prefix))) fail("conflict", `bucket ${store!.name} holds ${store!.snapshots} snapshots: its bucket and folder cannot change`);
    for (const key of ["endpoint", "region", "bucket", "prefix", "forcePathStyle"] as const) if (input[key] !== undefined) (store as Record<string, unknown>)[key] = input[key];
    return send(res, 200, store);
  }
  if (storeMatch && method === "DELETE") {
    const at = stores.findIndex((b) => b.owner === user && b.name === decodeURIComponent(storeMatch[1]!));
    if (at < 0) fail("not_found", "no such bucket");
    stores.splice(at, 1);
    return send(res, 200, {});
  }

  // Providers
  if (path === "/v1/provider-kinds" && method === "GET") return send(res, 200, { items: PROVIDER_KINDS });
  if (path === "/v1/providers" && method === "GET") return send(res, 200, { items: providers.filter((p) => p.scope === "shared" || p.owner === user).map(providerView) });
  if (path === "/v1/providers:test" && method === "POST") {
    const input = await body(req);
    const stored = providers.find((p) => p.name === input.name && p.owner === user);
    await delay(900);
    return send(res, 200, testProvider({ ...input, auth: input.auth ?? { method: stored?.authMethod } }));
  }
  if (path === "/v1/providers" && method === "POST") {
    const input = await body(req);
    validateProvider(input, true);
    if (providers.some((p) => p.name === input.name)) fail("conflict", `a provider named ${input.name} already exists`, "name");
    const auth = input.auth as { method: ProviderView["authMethod"] };
    const p: StoredProvider = { name: String(input.name), kind: input.kind as "kubernetes", scope: "user", owner: user, ...(input.description ? { description: String(input.description) } : {}), ...(input.apiServer ? { apiServer: String(input.apiServer) } : {}), namespace: String(input.namespace), authMethod: auth.method, insecureSkipTlsVerify: Boolean(input.insecureSkipTlsVerify), imagePullSecrets: (input.imagePullSecrets as string[]) ?? [], ...(input.bundleImage ? { bundleImage: String(input.bundleImage) } : {}), ...(input.storageClass ? { storageClass: String(input.storageClass) } : {}), ...(input.runtimeClassName ? { runtimeClassName: String(input.runtimeClassName) } : {}), ...(input.caCertificate ? { caCertificate: String(input.caCertificate) } : {}), createdAt: now(), updatedAt: now(), environments: 0, secret: input.auth };
    providers.push(p);
    return send(res, 201, providerView(p));
  }
  const provMatch = /^\/v1\/providers\/([^/:]+)(:test)?$/.exec(path);
  if (provMatch) {
    const p = providers.find((x) => x.name === decodeURIComponent(provMatch[1]!) && (x.scope === "shared" || x.owner === user));
    if (!p) return fail("not_found", "no such provider");
    if (provMatch[2] && method === "POST") {
      await delay(900);
      const result = p.scope === "shared" ? { ok: true, testedAt: now(), checks: [{ name: "Provider responds", ok: true, message: "capabilities: docker 0.1.0, hangar/1" }] } : testProvider({ ...p, auth: (p.secret as object) ?? { method: p.authMethod } });
      p.lastTest = result;
      return send(res, 200, result);
    }
    if (p.scope === "shared") fail("forbidden", "shared providers are managed in the broker's config");
    if (method === "PUT") {
      const input = await body(req);
      validateProvider({ ...input, auth: input.auth ?? { method: p.authMethod } }, false);
      const { auth, name: _n, ...settings } = input;
      Object.assign(p, { description: undefined, apiServer: undefined, caCertificate: undefined, bundleImage: undefined, storageClass: undefined, runtimeClassName: undefined }, settings, { updatedAt: now() });
      if (auth) Object.assign(p, { secret: auth, authMethod: (auth as { method: string }).method });
      return send(res, 200, providerView(p));
    }
    if (method === "DELETE") {
      if (environments.some((e) => e.provider === p.name)) fail("conflict", `${p.name} still has environments; delete them first`);
      providers.splice(providers.indexOf(p), 1);
      return send(res, 200, {});
    }
  }

  // Specs
  if (path === "/v1/specs:preview" && method === "POST") {
    const { source, provider } = (await body(req)) as { source?: string; provider?: string };
    return send(res, 200, preview(String(source ?? ""), provider, user));
  }

  // Environments
  if (path === "/v1/environments/events" && method === "GET") return streamAll(user, req, res);
  if (path === "/v1/environments" && method === "GET") {
    if (url.searchParams.get("deleted") === "1") return send(res, 200, listPage(deletedEnvs.filter((e) => e.owner === user), url.searchParams, (e) => ({ ...view(e), spec: e.spec })));
    // Yours, plus (unless scope=own) those shared with you, each with the access you have.
    const scope = url.searchParams.get("scope") ?? "any";
    const visible = environments.flatMap((e): StoredEnv[] => {
      if (e.owner === user) return scope === "shared" ? [] : [{ ...e, access: "owner" }];
      const share = scope === "own" ? undefined : (shares.get(e.envId) ?? []).find((s) => s.with === user);
      return share ? [{ ...e, access: share.role }] : [];
    });
    return send(res, 200, listPage(visible, url.searchParams, view));
  }
  if (path === "/v1/environments" && method === "POST") {
    const input = (await body(req)) as { template?: string; provider?: string; repo?: { url: string; ref?: string }; runtimes?: string[]; labels?: Record<string, string> };
    const mine = environments.filter((e) => e.owner === user);
    if (mine.filter((e) => !["paused", "failed"].includes(e.state)).length >= 4) fail("quota_exceeded", "you already have 4 running environments (the limit); pause one first");
    const templateRef = input.template ?? "default";
    if (!templates.some((t) => t.ref === templateRef || (t.owner === user && t.name === templateRef))) fail("not_found", `no template ${templateRef}`, "template");
    const providerName = input.provider ?? "prod-k8s";
    if (!providers.some((p) => p.name === providerName)) fail("not_found", `no provider ${providerName}`, "provider");
    const spec = resolvedFor(templateRef, input.repo ? { customizations: { hangar: { repo: input.repo } } } : {});
    const e = env({
      envId: id("env"),
      state: "pending",
      template: templateRef,
      provider: providerName,
      createdAt: now(),
      lastActiveAt: now(),
      labels: input.labels ?? {},
      runtimes: (input.runtimes ?? []).map((r) => (typeof r === "string" ? { name: r } : r)),
      spec,
      plan: input.repo?.url.includes("fail") ? [...BOOT.slice(0, 3), { state: "failed", phase: "clone", message: `git clone ${input.repo.url} failed: repository not found (or the gitlab credential lacks read_repository)`, ms: 0 }] : BOOT,
    });
    setPlan(e, e.plan);
    environments.unshift(e);
    return send(res, 202, view(e));
  }
  const envMatch = ENV.exec(path);
  if (envMatch?.[2] === "recreate" && method === "POST") {
    const gone = deletedEnvs.find((x) => x.envId === decodeURIComponent(envMatch[1]!) && x.owner === user);
    if (!gone) return fail("not_found", `no recently deleted environment ${envMatch[1]}`);
    const e = env({ envId: id("env"), state: "pending", template: gone.template, provider: gone.provider, labels: gone.labels, runtimes: gone.runtimes, createdAt: now(), lastActiveAt: now(), spec: gone.spec, plan: BOOT });
    setPlan(e, e.plan);
    environments.unshift(e);
    return send(res, 202, view(e));
  }
  const shareMatch = /^\/v1\/environments\/([^/:]+)\/shares(?:\/([^/]+))?$/.exec(path);
  if (shareMatch) {
    const e = environments.find((x) => x.envId === decodeURIComponent(shareMatch[1]!) && (x.owner === user || (shares.get(x.envId) ?? []).some((s) => s.with === user)));
    if (!e) return fail("not_found", `no environment ${shareMatch[1]}`);
    const list = shares.get(e.envId) ?? [];
    const mine = e.owner === user || list.some((s) => s.with === user && s.role === "admin");
    if (method === "GET") return send(res, 200, { items: list, notes: [] });
    if (!mine) return fail("forbidden", `sharing it needs the admin role, and you have ${list.find((s) => s.with === user)?.role} access to ${e.owner}/${e.name}`);
    if (method === "POST" && !shareMatch[2]) {
      const input = (await body(req)) as { with?: string; role?: "viewer" | "user" | "admin" };
      const who = input.with ?? "";
      if (who.startsWith("org:") ? !orgs.has(who.slice(4)) : !USERS[who]) return fail("not_found", who.startsWith("org:") ? `no org ${who.slice(4)}` : `nobody called ${who} has signed in here`, "with");
      if (who === e.owner) return fail("invalid_spec", `${who} owns it already`, "with");
      const role = input.role ?? "user";
      shares.set(e.envId, [...list.filter((s) => s.with !== who), { with: who, kind: who.startsWith("org:") ? "org" : "user", role, grantedBy: user, createdAt: now() }]);
      return send(res, 200, { items: shares.get(e.envId), notes: SHARE_NOTES[role] ?? [] });
    }
    if (method === "DELETE" && shareMatch[2]) {
      shares.set(e.envId, list.filter((s) => s.with !== decodeURIComponent(shareMatch[2]!)));
      return send(res, 200, {});
    }
  }
  if (envMatch) {
    const e = environments.find((x) => x.envId === decodeURIComponent(envMatch[1]!) && (x.owner === user || (shares.get(x.envId) ?? []).some((s) => s.with === user)));
    if (!e) return fail("not_found", `no environment ${envMatch[1]}`);
    const [, , action, events] = envMatch;
    if (events && method === "GET") return stream(e.envId, req, res);
    if (action === "resume" && method === "POST") {
      if (!["paused", "failed"].includes(e.state)) fail("conflict", `cannot resume an environment that is ${e.state}`);
      e.state = "pending";
      delete e.phase;
      delete e.message;
      setPlan(e, [{ state: "provisioning", phase: "scheduling", ms: 1000 }, { state: "bootstrapping", phase: "postStartCommand", ms: 1500 }, { state: "bootstrapping", phase: "runtimes", ms: 1200 }, { state: "ready", ms: 0 }]);
      return send(res, 202, view(e));
    }
    if (action === "pause" && method === "POST") {
      if (["paused", "pausing"].includes(e.state)) fail("conflict", `already ${e.state}`);
      e.state = "pausing";
      delete e.phase;
      setPlan(e, [{ state: "paused", ms: 2000 }]);
      return send(res, 202, view(e));
    }
    if (action === "connect" && method === "POST") {
      if (e.state !== "ready") fail("conflict", `environment is ${e.state}; connect needs ready`);
      const expiresAt = new Date(Date.now() + 15 * 60e3).toISOString();
      const jwt = (runtime: string) =>
        [{ alg: "ES256", typ: "JWT" }, { iss: "https://hangar.corp.example", aud: e.envId, sub: user, runtime, exp: Math.floor(Date.now() / 1000) + 900 }]
          .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
          .join(".") + "." + randomBytes(32).toString("base64url");
      const endpoints = e.runtimes.flatMap((r): object[] => {
        const rt = RUNTIMES.find((x) => x.name === r.name);
        if (rt?.kind === "ws") return [{ runtime: r.name, kind: "ws", url: `wss://${e.envId}--${r.name}.gw.corp.example/`, token: jwt(r.name), expiresAt }];
        if (rt?.kind === "ssh")
          return [{ runtime: r.name, kind: "ssh", host: `${e.envId}.ssh.corp.example`, port: 2222, user: "dev", hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM0ck+mock+host+key", credential: { type: "cert", value: "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ… alice", expiresAt } }];
        return [];
      });
      // One that runs on a user's own provider whose ssh address needs a local command: the broker leaves it out, and says so.
      const notes = e.runtimes.some((r) => r.name === "sshd") && e.envId === "env-7f3a2c"
        ? ["the direct ssh address of this environment's provider (laptop-kind) needs a local command (ProxyCommand), which only its owner's hangar ssh runs; hangar ssh reaches it through the gateway"]
        : [];
      return send(res, 200, { endpoints, notes });
    }
    if (!action && method === "GET") return send(res, 200, { ...view(e), spec: e.spec });
    if (!action && method === "DELETE") {
      e.state = "pausing";
      e.deletingBy = user;
      setPlan(e, [{ state: "deleted", ms: 1500 }]);
      return send(res, 200, view(e));
    }
  }
  return fail("not_found", `no route ${method} ${path}`);
}

function stream(envId: string, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  let last = "";
  const tick = () => {
    const e = environments.find((x) => x.envId === envId);
    const snapshot = e ? view(e) : undefined;
    const payload = snapshot ? JSON.stringify(snapshot) : JSON.stringify({ ...JSON.parse(last || "{}"), state: "deleted" });
    if (payload !== last) {
      last = payload;
      res.write(`event: status\ndata: ${payload}\n\n`);
    }
    if (!e) {
      clearInterval(timer);
      res.end();
    }
  };
  const timer = setInterval(tick, 300);
  const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  tick();
  req.on("close", () => (clearInterval(timer), clearInterval(keepAlive)));
}

function streamAll(user: string, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const last = new Map<string, string>();
  const tick = () => {
    const seen = new Set<string>();
    for (const e of environments) {
      if (e.owner !== user) continue;
      seen.add(e.envId);
      const payload = JSON.stringify(view(e));
      if (last.get(e.envId) !== payload) res.write(`event: status\ndata: ${payload}\n\n`);
      last.set(e.envId, payload);
    }
    for (const [envId, payload] of last) {
      if (seen.has(envId)) continue;
      last.delete(envId);
      res.write(`event: status\ndata: ${JSON.stringify({ ...JSON.parse(payload), state: "deleted" })}\n\n`);
    }
  };
  const timer = setInterval(tick, 500);
  const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  tick();
  req.on("close", () => (clearInterval(timer), clearInterval(keepAlive)));
}

export function startMockBroker(port = PORT, host = HOST) {
  const server = createServer((req, res) => {
    route(req, res).catch((cause) => {
      const error = HangarError.wrap(cause);
      if (res.headersSent) return res.end();
      send(res, error.httpStatus, { error: error.toBody() });
    });
  });
  return new Promise<typeof server>((resolve) => server.listen(port, host, () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = await startMockBroker();
  const address = server.address();
  console.log(`mock broker on http://${typeof address === "object" && address ? `${address.address}:${address.port}` : PORT} (sign in as alice / hangar)`);
}
