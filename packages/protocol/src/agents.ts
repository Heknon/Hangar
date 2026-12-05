import { z } from "zod";
import { ErrorBody, Verbs, type Capabilities } from "./provider.ts";
import { ControlContext, ControlExit, ControlRun, ControlSnapshot } from "./control.ts";

/**
 * Agents (docs/agent.md): a process the customer runs that holds provider credentials, runs the providers and
 * a gateway, and connects out to the control plane. Everything here is plain HTTPS the agent starts.
 */

/** What an enrollment token starts with: one use, minutes long. */
export const AGENT_ENROLLMENT_PREFIX = "isle_";
/** What an agent's own credential starts with. */
export const AGENT_CREDENTIAL_PREFIX = "isla_";

/** A provider name on an agent: the same rule as a user's provider names. */
export const AgentProviderName = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, "lowercase letters, digits and dashes, starting with a letter, at most 31");

/** POST /v1/agents/enrollments: a user asks for a token to start an agent of their own with. */
export const AgentEnrollmentRequest = z.strictObject({
  /** How long the token works, in minutes (default 15, at most 60). */
  minutes: z.number().int().min(1).max(60).optional(),
});
export type AgentEnrollmentRequest = z.input<typeof AgentEnrollmentRequest>;

export const AgentEnrollment = z.object({
  /** Shown once. Single use. */
  token: z.string(),
  expiresAt: z.string(),
  owner: z.string(),
  /** The command that starts the agent with it, ready to paste. */
  command: z.string(),
});
export type AgentEnrollment = z.infer<typeof AgentEnrollment>;

export const AgentProviderView = z.object({
  name: z.string(),
  /** What the provider calls itself (`docker`, `kubernetes`): from its capabilities. */
  kind: z.string(),
  regions: z.array(z.string()).default([]),
});
export type AgentProviderView = z.infer<typeof AgentProviderView>;

export const AgentView = z.object({
  id: z.string(),
  name: z.string(),
  /** A user id, or an org's slug. */
  owner: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  lastSeenAt: z.string().optional(),
  /** Polled within the broker's `agents.offlineAfterSeconds`. */
  online: z.boolean(),
  version: z.string().optional(),
  providers: z.array(AgentProviderView).default([]),
  /** Where its gateway takes connections (what connect hands out for its environments). */
  gatewayUrl: z.string().optional(),
  /** Calls waiting for it now. */
  queued: z.number().int().nonnegative().default(0),
  revokedAt: z.string().optional(),
});
export type AgentView = z.infer<typeof AgentView>;

export const AgentList = z.object({ items: z.array(AgentView) });
export type AgentList = z.infer<typeof AgentList>;

/** An environment's agent, when its provider runs on one: whether it is reachable now, and whether it was revoked. */
export const EnvironmentAgent = z.object({ id: z.string(), name: z.string(), online: z.boolean(), lastSeenAt: z.string().optional(), revoked: z.boolean().optional() });
export type EnvironmentAgent = z.infer<typeof EnvironmentAgent>;

/** POST /v1/agent/enroll: the token is the only credential. */
export const AgentEnrollRequest = z.strictObject({
  token: z.string().startsWith(AGENT_ENROLLMENT_PREFIX),
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "letters, digits, dots, dashes and underscores, at most 63"),
  version: z.string().max(64).optional(),
});
export type AgentEnrollRequest = z.input<typeof AgentEnrollRequest>;

export const AgentEnrolled = z.object({ agentId: z.string(), owner: z.string(), credential: z.string() });
export type AgentEnrolled = z.infer<typeof AgentEnrolled>;

/** One provider as the agent registers it: its name there and its capabilities (non-secret, the descriptor). */
export const AgentProviderRegistration = z.object({
  name: AgentProviderName,
  capabilities: Verbs.capabilities.response,
});

/**
 * An agent's snapshot store as the control plane knows it: its name in agent.yaml, its kind, and `location`, a hash of
 * where it is (an S3 endpoint, bucket and prefix; a host and directory). Two stores with one location are the same
 * place: an archive one agent put there, another (or the control plane, through a bucket of the owner's with the
 * same location) can read. The location's parts and the store's keys never leave the agent.
 */
export const AgentSnapshotStore = z.strictObject({
  name: AgentProviderName,
  kind: z.enum(["filesystem", "s3"]),
  location: z.string().regex(/^[0-9a-f]{32}$/),
});
export type AgentSnapshotStore = z.infer<typeof AgentSnapshotStore>;

/** POST /v1/agent/register: the agent's providers and gateway, sent at every start. */
export const AgentRegisterRequest = z.strictObject({
  version: z.string().max(64),
  providers: z.array(AgentProviderRegistration).max(32),
  /** Its gateway, when it runs one: the URL clients connect to. Absent: its environments have no gateway. */
  gateway: z
    .strictObject({
      url: z.url({ protocol: /^(https?|wss?)$/ }),
      hostSuffix: z.string().regex(/^[a-z0-9.-]+(:\d+)?$/).optional(),
    })
    .optional(),
  /** Ask for a new gateway token (the agent lost its own). */
  newGatewayToken: z.boolean().optional(),
  /** Its snapshot store, when it keeps light snapshots: where environments reach it, and the store (no credential). */
  snapshots: z
    .strictObject({
      url: z.url({ protocol: /^https?$/ }),
      store: AgentSnapshotStore,
    })
    .optional(),
});
export type AgentRegisterRequest = z.input<typeof AgentRegisterRequest>;

export const AgentRegistered = z.object({
  agentId: z.string(),
  owner: z.string(),
  gatewayId: z.string().optional(),
  /** The gateway's `islw_` token: only when the gateway is new or a new one was asked for. */
  gatewayToken: z.string().optional(),
  /** The longest a poll may wait, in seconds. */
  pollWaitSeconds: z.number(),
  /** A poll can carry the gateway's revocations (AgentPollRequest.revocations): the gateway need not ask itself. */
  pollRevocations: z.boolean().optional(),
  /**
   * Adaptive polling (a hosted control plane): an idle poll is answered at once, and the agent polls again after
   * the answer's `nextPollSeconds`, this many seconds while nobody is using it. Polls then carry `agentId`.
   */
  pollIdleSeconds: z.number().int().positive().optional(),
});
export type AgentRegistered = z.infer<typeof AgentRegistered>;

/** POST /v1/agent/poll: wait up to `waitSeconds` for calls; `working` keeps the leases of calls still running. */
export const AgentPollRequest = z.strictObject({
  waitSeconds: z.number().min(0).max(60).optional(),
  working: z.array(z.string()).max(256).default([]),
  /** At most this many calls in the answer. */
  max: z.number().int().min(1).max(32).default(8),
  /**
   * The agent's gateway's revocations, after its cursor (none: the last minutes'), answered with the calls as
   * GET /v1/internal/revocations would answer them. Only to a control plane whose registration says pollRevocations.
   */
  revocations: z.strictObject({ after: z.string().max(40).optional() }).optional(),
  /** The agent's id, with adaptive polling (AgentRegistered.pollIdleSeconds): an idle poll is answered from it without the database. */
  agentId: z.string().max(64).optional(),
});
export type AgentPollRequest = z.input<typeof AgentPollRequest>;

/** A call for the agent: one provider verb, typed like any other provider request. */
export const AgentCall = z.object({
  id: z.string(),
  provider: z.string(),
  verb: z.string(),
  request: z.record(z.string(), z.unknown()),
  /** Until when the agent holds it; `working` in a poll extends it. */
  leaseUntil: z.string(),
  attempt: z.number().int(),
});
export type AgentCall = z.infer<typeof AgentCall>;

/** Someone's access to an environment taken away, for the gateway to cut their tunnels (GET /v1/internal/revocations). */
export const AgentRevocations = z.object({
  items: z.array(z.object({ envId: z.string(), user: z.string(), scope: z.enum(["connect", "all"]), at: z.string() })),
  cursor: z.string(),
});
export type AgentRevocations = z.infer<typeof AgentRevocations>;

export const AgentPollResponse = z.object({
  calls: z.array(AgentCall),
  revocations: AgentRevocations.optional(),
  /** Adaptive polling: when to poll again, in seconds (0: at once, while someone is using the agent). */
  nextPollSeconds: z.number().min(0).max(300).optional(),
});
export type AgentPollResponse = z.infer<typeof AgentPollResponse>;

/** POST /v1/agent/calls/{id}/result: the provider's answer, or its error. */
export const AgentCallResult = z.union([z.strictObject({ response: z.unknown() }), z.strictObject({ error: ErrorBody.extend({ retryable: z.boolean().default(false) }) })]);
export type AgentCallResult = z.input<typeof AgentCallResult>;

/**
 * The two calls that are not provider verbs: what the broker would otherwise dial the environment's control runtime
 * for. `control.run` runs one command (or takes a light snapshot) and answers with its bounded output;
 * `control.context` pushes a rename. The agent dials its own gateway with `token`, a gateway token for that
 * environment's control runtime only, scoped to the one action.
 */
export const AGENT_CONTROL_VERBS = ["control.run", "control.context"] as const;
export type AgentControlVerb = (typeof AGENT_CONTROL_VERBS)[number];

export const AgentControlRequest = z.object({
  envId: z.string(),
  token: z.string(),
  open: z.discriminatedUnion("type", [ControlRun, ControlContext, ControlSnapshot]),
});
export type AgentControlRequest = z.infer<typeof AgentControlRequest>;
export type AgentControlRequestInput = z.input<typeof AgentControlRequest>;

/** Output kept per stream of a run through an agent; past it the rest is dropped and `truncated` says so. */
export const AGENT_RUN_OUTPUT_LIMIT = 1 << 20;

export const AgentControlResponse = ControlExit.extend({
  /** Base64. */
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean().optional(),
});
export type AgentControlResponse = z.infer<typeof AgentControlResponse>;

export const AgentCredentialRotated = z.object({ credential: z.string() });

/**
 * Light snapshots on an agent (docs/agent.md, "Snapshots"). An environment puts and gets its archive at its agent's
 * snapshot endpoint with its own credential (`token`); the agent asks the control plane, with that credential and
 * its own, what to do, and keeps the archive in its store. The control plane records only the snapshot's id, size,
 * digest and store.
 */
/** POST /v1/agent/snapshots:begin: may this environment store a snapshot now, and under which id and key. */
export const AgentSnapshotBegin = z.strictObject({ token: z.string().min(1), reason: z.string().max(32), size: z.number().int().nonnegative().optional() });
/** `ticket` goes back with the record: it ties the record to this :begin (its agent, environment and id), for a while. */
export const AgentSnapshotBegun = z.object({ snapshotId: z.string(), key: z.string(), maxBytes: z.number().int().positive(), ticket: z.string() });
export type AgentSnapshotBegun = z.infer<typeof AgentSnapshotBegun>;
/** POST /v1/agent/snapshots: the archive is in the agent's store; record it. Answers with the Snapshot. */
export const AgentSnapshotRecord = z.strictObject({
  token: z.string().min(1),
  snapshotId: z.string(),
  ticket: z.string().max(200),
  reason: z.string().max(32),
  size: z.number().int().positive(),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
/** POST /v1/agent/snapshots:restore: what this environment restores, if anything, and where it is in the agent's store. */
export const AgentSnapshotRestore = z.strictObject({ token: z.string().min(1) });
export const AgentSnapshotRestoring = z.union([
  z.object({ none: z.literal(true) }),
  /** The archive is not in the agent's store but the control plane reads it: the agent gets it there, at GET /v1/environment/snapshot. */
  z.object({ controlPlane: z.literal(true) }),
  z.object({ snapshotId: z.string(), key: z.string(), size: z.number(), digest: z.string().optional() }),
]);
export type AgentSnapshotRestoring = z.infer<typeof AgentSnapshotRestoring>;
/** POST /v1/agent/snapshots:restored: the whole archive went out to the environment. */
/** `digest`: what the agent read, for a snapshot recorded without one (it was hashed on this first read). */
export const AgentSnapshotRestored = z.strictObject({ token: z.string().min(1), snapshotId: z.string(), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional() });

/**
 * Calls on the agent's snapshot store rather than a provider (their `provider` is empty): deleting an archive
 * (`key`), and copying one within the store (`from`, `to`) for a named snapshot or a fork.
 */
export const AGENT_STORE_VERBS = ["snapshots.delete", "snapshots.copy"] as const;
export type AgentStoreVerb = (typeof AGENT_STORE_VERBS)[number];
export const AgentStoreRequest = z.object({ key: z.string().optional(), from: z.string().optional(), to: z.string().optional() });

/** The non-secret summary of a provider an agent registered, kept by the broker. */
export function agentProviderView(name: string, capabilities: Capabilities): AgentProviderView {
  return { name, kind: capabilities.provider.name, regions: capabilities.placement.regions };
}
