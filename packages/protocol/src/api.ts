import { z } from "zod";
import { Endpoint, Labels, RuntimeRequest, Status } from "./provider.ts";
import { Spec } from "./spec.ts";

/** GET /.well-known/hangar */
export const WellKnown = z.object({
  name: z.literal("hangar"),
  instanceName: z.string(),
  protocols: z.array(z.string()),
  apiBase: z.string(),
  auth: z.object({
    /** "oidc" for real deployments, "token" for static bearer tokens (dev, single user). */
    kind: z.enum(["oidc", "token"]),
    issuer: z.string().optional(),
    clientId: z.string().optional(),
  }),
});
export type WellKnown = z.infer<typeof WellKnown>;

/** POST /v1/hello */
export const HelloRequest = z.object({
  client: z.object({ name: z.string(), version: z.string() }),
  protocols: z.array(z.string()).min(1),
  runtimes: z.array(z.string()).default([]),
});
export const HelloResponse = z.object({
  protocol: z.string(),
  user: z.object({ id: z.string(), name: z.string().optional() }),
  quotas: z.object({ running: z.number(), total: z.number(), used: z.object({ running: z.number(), total: z.number() }) }),
  runtimes: z.array(z.object({ name: z.string(), version: z.string(), kind: z.enum(["ws", "ssh", "none"]) })),
});
export type HelloResponse = z.infer<typeof HelloResponse>;

/** GET /v1/templates */
export const Template = z.object({
  name: z.string(),
  description: z.string().optional(),
  spec: Spec,
});
export type Template = z.infer<typeof Template>;

/** POST /v1/environments */
export const CreateEnvironmentRequest = z.object({
  requestId: z.string().min(1).optional(),
  template: z.string().optional(),
  /** A spec supplied directly (e.g. a repo's devcontainer.json read by the harness). */
  spec: Spec.optional(),
  repo: z.object({ url: z.string(), ref: z.string().optional() }).optional(),
  /** Read the repo's own devcontainer file at `ref` (default true when `repo` is set). */
  useRepoConfig: z.boolean().optional(),
  runtimes: z.array(z.union([z.string(), RuntimeRequest])).default([]),
  labels: Labels.default({}),
  provider: z.string().optional(),
  /** A snapshot (from GET /v1/environments/{id}/snapshots) to restore into the new environment's fresh disk. */
  restoreFrom: z.string().optional(),
});
export type CreateEnvironmentRequest = z.input<typeof CreateEnvironmentRequest>;

export const Environment = Status.extend({
  provider: z.string(),
  template: z.string().optional(),
  /** The repo it works on, when it has one: what people recognize it by. */
  repo: z.object({ url: z.string(), ref: z.string().optional() }).optional(),
  /** Its zones at a glance: live ones, and requests waiting for an approver. */
  zones: z.object({ live: z.number().int(), pending: z.number().int() }).optional(),
});
export type Environment = z.infer<typeof Environment>;

/** A stored snapshot of an environment's state. */
export const Snapshot = z.object({
  id: z.string(),
  envId: z.string(),
  owner: z.string(),
  createdAt: z.string(),
  size: z.number().int(),
  /** `stop` (taken while stopping), `periodic`, or `manual`. */
  reason: z.string(),
});
export type Snapshot = z.infer<typeof Snapshot>;

/** GET /v1/environments:resumable: deleted environments a snapshot can bring back. */
export const Resumable = z.object({
  environment: z.lazy(() => Environment),
  latest: Snapshot,
  snapshots: z.number().int(),
  /** A live environment already resumed from it, if any. */
  resumedAs: z.string().optional(),
});
export type Resumable = z.infer<typeof Resumable>;

export const ConnectResponse = z.object({ endpoints: z.array(Endpoint) });
export type ConnectResponse = z.infer<typeof ConnectResponse>;

/** One server-sent event on GET /v1/environments/{id}/events. */
export const EnvironmentEvent = z.object({ type: z.literal("status"), environment: Environment });
export type EnvironmentEvent = z.infer<typeof EnvironmentEvent>;

/** Parse "t3-server@>=0.0.40" into a runtime request. */
export function parseRuntimeRef(ref: string | RuntimeRequest): RuntimeRequest {
  if (typeof ref !== "string") return ref;
  const at = ref.indexOf("@", 1);
  return at === -1 ? { name: ref } : { name: ref.slice(0, at), version: ref.slice(at + 1) };
}

/** Collection responses are wrapped so they can grow fields (paging) without breaking clients. */
export const ListResponse = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

/** PUT /v1/me/credentials/{name} */
export const CredentialBody = z.object({ value: z.string().min(1) });

/** POST /v1/internal/activity (gateway → broker) */
export const ActivityReport = z.object({ envIds: z.array(z.string()) });
