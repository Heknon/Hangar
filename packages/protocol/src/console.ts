import { z } from "zod";

/**
 * The broker's account and provider-management API, used by the web console (and the CLI).
 * Harness-facing environment endpoints live in api.ts.
 */

/** POST /v1/auth/login — LDAP (or any password backend) sign-in; returns a session token. */
export const LoginRequest = z.object({ username: z.string().min(1), password: z.string().min(1) });
export const LoginResponse = z.object({
  token: z.string(),
  expiresAt: z.string(),
  user: z.lazy(() => Me),
});
export type LoginResponse = z.infer<typeof LoginResponse>;

/** GET /v1/me */
export const Me = z.object({
  id: z.string(),
  name: z.string().optional(),
  email: z.string().optional(),
  admin: z.boolean(),
  /** How this request was authenticated. */
  via: z.enum(["session", "api-token", "static-token", "oidc"]),
});
export type Me = z.infer<typeof Me>;

/** GET /v1/me/tokens, POST /v1/me/tokens { name }, DELETE /v1/me/tokens/{id} — personal API tokens for the CLI and harnesses. */
export const ApiToken = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
  expiresAt: z.string().optional(),
});
export type ApiToken = z.infer<typeof ApiToken>;
export const CreateApiTokenRequest = z.object({ name: z.string().min(1).max(80), expiresInDays: z.number().int().positive().optional() });
/** The token value is returned exactly once. */
export const CreateApiTokenResponse = ApiToken.extend({ token: z.string() });

export const ProviderKind = z.enum(["kubernetes", "openshift"]);

/** How the broker authenticates to the user's cluster. Secret fields are write-only: never returned. */
export const ClusterAuth = z.discriminatedUnion("method", [
  z.object({ method: z.literal("token"), token: z.string().min(1) }),
  z.object({ method: z.literal("clientCertificate"), certificate: z.string().min(1), key: z.string().min(1) }),
  z.object({ method: z.literal("kubeconfig"), kubeconfig: z.string().min(1), context: z.string().optional() }),
]);
export type ClusterAuth = z.infer<typeof ClusterAuth>;

const ProviderSettings = z.object({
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

/** POST /v1/providers; PUT /v1/providers/{name} (auth optional on PUT: omitted keeps the stored credential). */
export const ProviderInput = ProviderSettings.extend({
  name: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "lowercase letters, digits and dashes").max(40),
  kind: ProviderKind,
  description: z.string().max(200).optional(),
  auth: ClusterAuth,
});
export type ProviderInput = z.input<typeof ProviderInput>;
export const ProviderUpdate = ProviderInput.omit({ name: true }).extend({ auth: ClusterAuth.optional() });
export type ProviderUpdate = z.input<typeof ProviderUpdate>;

/** GET /v1/providers → { items: ProviderView[] } (the user's own plus shared operator providers). */
export const ProviderView = ProviderSettings.extend({
  name: z.string(),
  kind: z.union([ProviderKind, z.literal("operator")]),
  description: z.string().optional(),
  /** `user`: defined by this user in the console. `shared`: defined by the operator in broker config. */
  scope: z.enum(["user", "shared"]),
  authMethod: z.enum(["token", "clientCertificate", "kubeconfig"]).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  environments: z.number().int().default(0),
  lastTest: z.lazy(() => ProviderTestResult).optional(),
});
export type ProviderView = z.infer<typeof ProviderView>;

/** POST /v1/providers/{name}:test (also accepts a ProviderInput body to test before saving: POST /v1/providers:test). */
export const ProviderTestResult = z.object({
  ok: z.boolean(),
  testedAt: z.string(),
  checks: z.array(z.object({ name: z.string(), ok: z.boolean(), message: z.string() })),
});
export type ProviderTestResult = z.infer<typeof ProviderTestResult>;
