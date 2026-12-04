import { z } from "zod";
import { ProbeResult } from "./fork.ts";
import { Capacity, PlacementCapabilities, UnmetField } from "./placement.ts";
import { EnvIdForms } from "./provider.ts";

/**
 * The broker's account and provider-management API, used by the web console (and the CLI).
 * Harness-facing environment endpoints live in api.ts.
 */

/** POST /v1/auth/login: sign-in with a password (LDAP or a local account) for the CLI; returns a session token. */
export const LoginRequest = z.object({
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(1024),
  /** Which sign-in provider checks it (GET /v1/auth/providers); omitted: the first that takes passwords. */
  provider: z.string().min(1).optional(),
});
export const LoginResponse = z.object({
  token: z.string(),
  expiresAt: z.string(),
  user: z.lazy(() => Me),
});
export type LoginResponse = z.infer<typeof LoginResponse>;

/** What a token may do. `admin` is everything its user can do, never more. */
export const TokenScope = z.enum(["envs:read", "envs:create", "envs:run", "envs:pause", "envs:delete", "snapshots:write", "zones:request", "webhooks:manage", "admin"]);
export type TokenScope = z.infer<typeof TokenScope>;

/** What a token may touch: environments from this template, on this provider, or named with this prefix (`ci-*`). */
export const TokenLimits = z.object({
  template: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  /** A name prefix ending in `*`, like `ci-*`. */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,37}\*$/, "a name prefix ending in *, like ci-*").optional(),
});
export type TokenLimits = z.infer<typeof TokenLimits>;

/** GET /v1/me */
export const Me = z.object({
  id: z.string(),
  name: z.string().optional(),
  email: z.string().optional(),
  admin: z.boolean(),
  /** How this request was authenticated. */
  via: z.enum(["session", "api-token", "static-token", "oidc"]),
  /** An API token's id, scopes and limits; a session or a static token can do everything its user can. */
  tokenId: z.string().optional(),
  scopes: z.array(TokenScope).optional(),
  limits: TokenLimits.optional(),
  /** The orgs the user is in, and their role in each. */
  orgs: z.array(z.object({ slug: z.string(), role: z.enum(["owner", "admin", "member"]) })).optional(),
});
export type Me = z.infer<typeof Me>;

/** GET /v1/me/tokens, POST /v1/me/tokens { name }, DELETE /v1/me/tokens/{id} — personal API tokens for the CLI and harnesses. */
export const ApiToken = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  /** What it may do; tokens made before scopes can do everything (`admin`). */
  scopes: z.array(TokenScope).default(["admin"]),
  limits: TokenLimits.optional(),
});
export type ApiToken = z.infer<typeof ApiToken>;
/**
 * Every token expires: without `expiresInDays` it gets policy's longest (`tokens.maxExpiry`, 90 days by
 * default), and a longer one is refused. A token may only make tokens that can do less than it can.
 */
export const CreateApiTokenRequest = z.object({
  name: z.string().min(1).max(80),
  expiresInDays: z.number().int().positive().optional(),
  scopes: z.array(TokenScope).min(1).default(["admin"]),
  limits: TokenLimits.optional(),
});
/** The token value is returned exactly once. */
export const CreateApiTokenResponse = ApiToken.extend({ token: z.string() });

/**
 * A kind of user provider. The broker serves each kind's settings as data (GET /v1/provider-kinds), so this is
 * any name it offers: `kubernetes`, `openshift`, `aws` and `hetzner` today.
 */
export const ProviderKind = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, "a provider kind, like kubernetes");

/** How the broker authenticates to the user's cluster. Secret fields are write-only: never returned. */
export const ClusterAuth = z.discriminatedUnion("method", [
  z.object({ method: z.literal("token"), token: z.string().min(1) }),
  z.object({ method: z.literal("clientCertificate"), certificate: z.string().min(1), key: z.string().min(1) }),
  z.object({ method: z.literal("kubeconfig"), kubeconfig: z.string().min(1), context: z.string().optional() }),
]);
export type ClusterAuth = z.infer<typeof ClusterAuth>;

/** The settings of the `kubernetes` and `openshift` kinds. */
export const KubernetesProviderSettings = z.object({
  /** https://api.cluster.example:6443 — ignored for kubeconfig auth, which carries its own server. */
  apiServer: z.string().optional(),
  namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "must be a valid Kubernetes namespace").max(63),
  /** PEM CA bundle for the API server; omitted means the system trust store. */
  caCertificate: z.string().optional(),
  insecureSkipTlsVerify: z.boolean().default(false),
  /** Defaults from the broker's config when omitted. */
  bundleImage: z.string().optional(),
  storageClass: z.string().optional(),
  runtimeClassName: z.string().optional(),
  imagePullSecrets: z.array(z.string()).default([]),
});

/**
 * How the broker signs in to AWS before it assumes the provider's role (next.md section 9, "AWS"):
 *
 * - `identity` (keyless, recommended): a token from the broker's own workload identity issuer, exchanged with
 *   AssumeRoleWithWebIdentity. The role trusts the issuer as an IAM OIDC provider and pins the token's audience and
 *   subject; no AWS secret is stored anywhere.
 * - `accessKey`: the user's own access key (stored encrypted, write-only), with the provider's ExternalId.
 * - `broker`: the broker's own AWS identity, when the operator gave it one, with the provider's ExternalId.
 */
export const AwsAuth = z.discriminatedUnion("method", [
  z.object({ method: z.literal("identity") }),
  z.object({
    method: z.literal("accessKey"),
    accessKeyId: z.string().regex(/^[A-Z0-9]{16,128}$/, "an access key id, like AKIA..."),
    secretAccessKey: z.string().min(16).max(256),
  }),
  z.object({ method: z.literal("broker") }),
]);
export type AwsAuth = z.infer<typeof AwsAuth>;

/** The settings of the `aws` kind: the role to assume, where environments run, and how they are reached. */
export const AwsProviderSettings = z.object({
  /** arn:aws:iam::123456789012:role/hangar, made by the hangar-aws Terraform module or CloudFormation stack. */
  roleArn: z.string().regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/, "a role ARN, like arn:aws:iam::123456789012:role/hangar"),
  /** The ExternalId the role's trust policy requires: minted by the broker for this user, never chosen. */
  externalId: z.string().regex(/^[A-Za-z0-9+=,.@:/-]{16,128}$/, "the ExternalId the broker gave"),
  /** An AWS region, like eu-central-1. */
  region: z.string().regex(/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/, "an AWS region, like eu-central-1"),
  /** The instance profile (name) that lets the instance's SSM agent register: the setup makes one. */
  instanceProfile: z.string().regex(/^[\w+=,.@-]{1,128}$/, "an instance profile name"),
  /** Where instances go; omitted: the region's default VPC, in the zone the instance type is offered in. */
  subnetIds: z.array(z.string().regex(/^subnet-[0-9a-f]{8,17}$/, "a subnet id, like subnet-0abc...")).max(16).default([]),
  /** Omitted: the VPC's default security group. */
  securityGroupIds: z.array(z.string().regex(/^sg-[0-9a-f]{8,17}$/, "a security group id, like sg-0abc...")).max(5).default([]),
  /** What a spec that names no capacity gets. */
  capacity: Capacity.default("on-demand"),
  /** Which of the instance's addresses the broker and gateway dial: its public one, or its private one (a VPN or peering). */
  address: z.enum(["public", "private"]).default("public"),
  /** An S3 bucket for this provider's environments' snapshots (next.md section 9); `createBucket` makes it on the connection test. */
  snapshotBucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "an S3 bucket name").optional(),
  createBucket: z.boolean().default(false),
  /** An AMI id instead of the current Ubuntu 24.04 one (it must have the SSM agent, podman, sh and openssl). */
  imageId: z.string().regex(/^ami-[0-9a-f]{8,17}$/, "an AMI id, like ami-0abc...").optional(),
});
export type AwsProviderSettings = z.infer<typeof AwsProviderSettings>;

/** Hetzner Cloud's locations (next.md section 9, "Hetzner Cloud"), each in one network zone. */
export const HETZNER_LOCATIONS = ["fsn1", "nbg1", "hel1", "ash", "hil", "sin"] as const;
/** Hetzner Cloud's network zones: one provider runs in one, choosing among its locations. */
export const HETZNER_NETWORK_ZONES = ["eu-central", "us-east", "us-west", "ap-southeast"] as const;

/**
 * How the broker signs in to Hetzner Cloud: a project API token (read and write), stored encrypted and never
 * returned. Hetzner has no IAM, so the token reaches the whole project: the setup asks for a project of Hangar's
 * own. The S3 keys are Hetzner Object Storage's (or any S3-compatible store's), for the snapshot bucket only.
 */
export const HetznerAuth = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("token"),
    token: z.string().regex(/^[A-Za-z0-9]{32,128}$/, "a Hetzner Cloud API token: letters and digits"),
    s3AccessKeyId: z.string().regex(/^[A-Za-z0-9]{16,128}$/, "an S3 access key").optional(),
    s3SecretAccessKey: z.string().min(16).max(256).optional(),
  }),
]);
export type HetznerAuth = z.infer<typeof HetznerAuth>;

const Cidr = z.string().regex(/^[0-9a-fA-F:.]+\/\d{1,3}$/, "a CIDR, like 203.0.113.7/32 or 2001:db8::/48");

/** The settings of the `hetzner` kind: where environments run, who may reach them, and how. */
export const HetznerProviderSettings = z.object({
  /** The network zone environments run in; a create picks the location in it that offers the size. */
  networkZone: z.enum(HETZNER_NETWORK_ZONES).default("eu-central"),
  /** Only these locations of the zone; empty: any of them. */
  locations: z.array(z.enum(HETZNER_LOCATIONS)).max(6).default([]),
  /** Where Hangar's broker and gateways connect from: the firewall admits SSH and the published ports from these only. */
  allowFrom: z.array(Cidr).min(1).max(32),
  /**
   * `ipv4`: a public IPv4 per server (released when it is parked). `ipv6`: IPv6 only, in a private network whose
   * NAT gateway server gives IPv4 egress. `private`: in that network too, reached at its private address (the
   * broker reaches the network itself, through a VPN).
   */
  address: z.enum(["ipv4", "ipv6", "private"]).default("ipv4"),
  /** A Hetzner image name instead of ubuntu-24.04. */
  image: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/, "an image name, like ubuntu-24.04").optional(),
  /** A bucket for this provider's environments' snapshots: Hetzner Object Storage or any S3-compatible store. */
  snapshotBucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "a bucket name").optional(),
  /** The store's endpoint; empty: Hetzner Object Storage in the zone's first location that has it. */
  snapshotEndpoint: z.url().optional(),
  createBucket: z.boolean().default(false),
});
export type HetznerProviderSettings = z.infer<typeof HetznerProviderSettings>;

/** POST /v1/providers; PUT /v1/providers/{name} (auth optional on PUT: omitted keeps the stored credential). */
/**
 * A name people give a provider or template: never shaped like an id Hangar gives (env-, snap-, z-), so
 * ids and names never look alike. Names stored before this rule are still read (and kept out of telemetry).
 */
export const ChosenName = z
  .string()
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "lowercase letters, digits and dashes")
  .max(40)
  .refine((name) => !/^(env|snap|z)-/.test(name), "a name cannot start with env-, snap- or z-: those are Hangar's ids");

/**
 * Any kind's input: the name, kind, description and gateway every provider has, then the kind's own settings
 * as top-level fields and its credentials under `auth` (its form fields, ProviderKindView). The broker checks
 * the rest against the kind's own schema (for Kubernetes and OpenShift, KubernetesProviderInput).
 */
export const ProviderInput = z
  .object({
    name: ChosenName,
    kind: ProviderKind,
    description: z.string().max(200).optional(),
    /** Credentials: write-only, never returned. */
    auth: z.record(z.string(), z.unknown()).optional(),
    /** A gateway registered with POST /v1/gateways: connect then returns URLs on it. */
    gateway: z.string().optional(),
  })
  .catchall(z.unknown());
export type ProviderInput = z.input<typeof ProviderInput>;
export const ProviderUpdate = ProviderInput.omit({ name: true });
export type ProviderUpdate = z.input<typeof ProviderUpdate>;

/** The `kubernetes` and `openshift` kinds' input. */
export const KubernetesProviderInput = KubernetesProviderSettings.extend({
  name: ChosenName,
  kind: z.enum(["kubernetes", "openshift"]),
  description: z.string().max(200).optional(),
  auth: ClusterAuth,
  gateway: z.string().optional(),
});
export type KubernetesProviderInput = z.input<typeof KubernetesProviderInput>;

/**
 * GET /v1/providers → { items: ProviderView[] } (the user's own plus shared operator providers). A user
 * provider's non-secret settings are its top-level fields, as its kind's form names them.
 */
export const ProviderView = z.object({
  /** The Kubernetes kinds' namespace; shared operator providers have none to show. */
  namespace: z.string().optional(),
  apiServer: z.string().optional(),
  insecureSkipTlsVerify: z.boolean().optional(),
  imagePullSecrets: z.array(z.string()).optional(),
  name: z.string(),
  kind: z.union([ProviderKind, z.literal("operator")]),
  description: z.string().optional(),
  /** `user`: defined by this user in the console. `shared`: defined by the operator in broker config. */
  scope: z.enum(["user", "shared"]),
  /** The credential's `auth.method`, for kinds whose credentials have one. */
  authMethod: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  environments: z.number().int().default(0),
  lastTest: z.lazy(() => ProviderTestResult).optional(),
  /** What its probe found, per scope checked, newest first (next.md section 6). */
  probes: z.array(ProbeResult).optional(),
  /** Where it can run environments (regions, architectures), when it answered quickly enough to say. */
  placement: PlacementCapabilities.optional(),
  /** Whether an environment can be moved onto it (its capabilities' `adoptsEnvId`), when it answered quickly enough to say. */
  adoptsEnvId: z.boolean().optional(),
  /** Which envIds it adopts (its capabilities' `envIds`), when it answered quickly enough to say. */
  envIds: EnvIdForms.optional(),
  /** The registered gateway its environments are reached through, when it is not the broker's own. */
  gateway: z.string().optional(),
}).catchall(z.unknown());
export type ProviderView = z.infer<typeof ProviderView>;

/** POST /v1/providers/{name}:test (also accepts a ProviderInput body to test before saving: POST /v1/providers:test). */
export const ProviderTestResult = z.object({
  ok: z.boolean(),
  testedAt: z.string(),
  /** A failed `warning` check does not fail the test: it only limits diagnostics. */
  checks: z.array(z.object({ name: z.string(), ok: z.boolean(), message: z.string(), warning: z.boolean().optional() })),
  /** What works with these credentials: snapshots and fork methods, each with the provider's reason when not. */
  probe: z.lazy(() => ProbeResult).optional(),
});
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;

/**
 * Templates: devcontainer.json partials.
 * - GET /v1/templates lists what this user can create from: shared (operator) templates and their own.
 *   A user template shadows a shared one of the same name for that user only.
 * - POST /v1/templates, PUT|DELETE /v1/templates/{name} manage the user's own.
 * - Public catalog: an owner sets `visibility: "public"` to publish. GET /v1/catalog/templates?q= lists
 *   every public template (with its author). Anyone can create an environment from one by its catalog
 *   ref `<author>/<name>` (CreateEnvironmentRequest.template), or copy it into their own templates with
 *   POST /v1/catalog/templates/{author}/{name}:copy { name? }. Copies are independent of the original.
 */
export const TemplateVisibility = z.enum(["private", "public"]);
export const TemplateInput = z.object({
  name: ChosenName,
  description: z.string().max(200).optional(),
  /** devcontainer.json text (JSONC allowed); stored verbatim so comments survive. */
  source: z.string().min(2),
  visibility: TemplateVisibility.default("private"),
  tags: z.array(z.string().max(30)).max(10).default([]),
});
export type TemplateInput = z.input<typeof TemplateInput>;
export const TemplateView = z.object({
  name: z.string(),
  description: z.string().optional(),
  /** `user`: the caller's own. `shared`: operator-defined. `public`: another user's published template. */
  scope: z.enum(["user", "shared", "public"]),
  /** Owner's user id for user/public templates. */
  author: z.string().optional(),
  /** `<author>/<name>` for user and public templates; the bare name for shared ones. */
  ref: z.string(),
  visibility: TemplateVisibility.optional(),
  tags: z.array(z.string()).default([]),
  source: z.string(),
  /** How many environments were created from it (catalog popularity). */
  uses: z.number().int().default(0),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type TemplateView = z.infer<typeof TemplateView>;

/**
 * Base images: a catalog the builder offers. GET /v1/images lists shared and the user's own;
 * POST /v1/images, DELETE /v1/images/{id} manage the user's own.
 */
export const ImageInput = z.object({
  /** registry/repo:tag or @sha256:… */
  ref: z.string().min(1),
  label: z.string().min(1).max(80),
  description: z.string().max(200).optional(),
  /** Hint for the builder's default remoteUser. */
  defaultUser: z.string().optional(),
});
export type ImageInput = z.infer<typeof ImageInput>;
export const ImageView = ImageInput.extend({ id: z.string(), scope: z.enum(["user", "shared"]), createdAt: z.string().optional() });
export type ImageView = z.infer<typeof ImageView>;

/**
 * POST /v1/specs:preview — what the builder calls on every edit. Resolves `source` as the template
 * layer over the operator defaults (plus the user's overrides), checks policy, and reports the first
 * problem with its path instead of failing the request.
 */
export const SpecPreviewRequest = z.object({ source: z.string(), provider: z.string().optional() });
export const SpecPreviewResponse = z.object({
  ok: z.boolean(),
  /** The resolved spec a provider would receive (present when ok). */
  resolved: z.record(z.string(), z.unknown()).optional(),
  specHash: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string(), path: z.string().optional() }).optional(),
  /** What the chosen provider would refuse (unsupported_field), with its reason, when `provider` is given. */
  unsupported: z.array(UnmetField).default([]),
  /** What agents will read (present when ok and there is any): the joined text, the operator's part, and placeholder values as the broker knows them. */
  instructions: z.object({ text: z.string(), operator: z.string().optional(), placeholders: z.record(z.string(), z.string()) }).optional(),
  /** The operator's Artifactory defaults per ecosystem, for the builder's Package sources. */
  artifactory: z
    .object({ url: z.string(), defaults: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.string())])), allowRepos: z.array(z.string()), osPackages: z.enum(["allow", "deny"]) })
    .optional(),
});
export type SpecPreviewResponse = z.infer<typeof SpecPreviewResponse>;

/**
 * Forges (GitLab, GitHub) the operator configured, and the caller's connected account on each.
 * - GET /v1/forges → { items: ForgeView[] }
 * - POST /v1/forges/{host}/oauth:start → { authorizeUrl }; the browser goes there, and the forge
 *   sends it back to GET /v1/oauth/callback, which redirects to `/account?forge=<host>&connected=1` (or `&error=…`).
 * - PUT /v1/forges/{host}/token { token } — a personal access token instead of OAuth, checked against the forge.
 * - DELETE /v1/forges/{host} — revokes an OAuth grant at the forge where it can, then forgets the account.
 * Tokens are write-only: never returned here. Environments get them from GET /v1/environment/forge-tokens.
 */
export const ForgeKind = z.enum(["gitlab", "github"]);
export type ForgeKind = z.infer<typeof ForgeKind>;
export const ForgeView = z.object({
  host: z.string(),
  kind: ForgeKind,
  label: z.string(),
  /** Whether Connect (OAuth) is available; a token always is. */
  oauth: z.boolean(),
  connected: z.boolean(),
  via: z.enum(["oauth", "token"]).optional(),
  account: z.string().optional(),
  scopes: z.array(z.string()).optional(),
  expiresAt: z.string().optional(),
  lastRefreshedAt: z.string().optional(),
  /** The last refresh failure; the account stays connected until its token expires. */
  error: z.string().optional(),
});
export type ForgeView = z.infer<typeof ForgeView>;
export const ForgeTokenRequest = z.object({ token: z.string().min(1).max(4096) });
export const OAuthStartResponse = z.object({ authorizeUrl: z.string() });

/** GET /v1/environment/forge-tokens, authenticated with the environment's own `hgv_` credential. */
export const EnvironmentForgeToken = z.object({
  host: z.string(),
  kind: ForgeKind,
  token: z.string(),
  /** The username git sends with the token: `oauth2` for GitLab, `x-access-token` for GitHub. */
  username: z.string(),
  /** The forge account's name, for the CLIs' config. */
  account: z.string().optional(),
  apiHost: z.string().optional(),
  expiresAt: z.string().optional(),
});
export type EnvironmentForgeToken = z.infer<typeof EnvironmentForgeToken>;
export const EnvironmentForgeTokens = z.object({ items: z.array(EnvironmentForgeToken) });

/**
 * The caller's Artifactory account (policy `artifactory`), connected with an access or identity token.
 * - GET /v1/artifactory → ArtifactoryView ({ configured: false } when policy has none)
 * - PUT /v1/artifactory/token { token, username? } — checked against Artifactory first
 * - DELETE /v1/artifactory
 * - GET /v1/artifactory/repositories?type=<ecosystem> → { items: ArtifactoryRepository[] }, read with the caller's token
 */
export const ArtifactoryView = z.object({
  configured: z.boolean(),
  url: z.string().optional(),
  connected: z.boolean(),
  username: z.string().optional(),
  expiresAt: z.string().optional(),
  connectedAt: z.string().optional(),
});
export type ArtifactoryView = z.infer<typeof ArtifactoryView>;
export const ArtifactoryTokenRequest = z.object({ token: z.string().min(1).max(8192), username: z.string().min(1).max(200).optional() });
export const ArtifactoryRepository = z.object({ key: z.string(), type: z.string(), packageType: z.string(), description: z.string().optional() });
export type ArtifactoryRepository = z.infer<typeof ArtifactoryRepository>;

/** The owner's Artifactory credential, as environments receive it. */
export const EnvironmentArtifactory = z.object({ url: z.string(), username: z.string().optional(), token: z.string(), expiresAt: z.string().optional() });
export type EnvironmentArtifactory = z.infer<typeof EnvironmentArtifactory>;
/** GET /v1/environment/credentials (environment credential): every token the credential agent writes, in one fetch. */
export const EnvironmentCredentials = z.object({ forges: z.array(EnvironmentForgeToken), artifactory: EnvironmentArtifactory.optional() });
export type EnvironmentCredentials = z.infer<typeof EnvironmentCredentials>;
