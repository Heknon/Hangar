import { IsletError, type TokenLimits, type TokenScope, type PauseState, type ZoneApproval, type ZoneKind, type ZoneSize, type ZoneState, type ZoneTarget, type Problem, type ProviderTestResult, type ResolvedSpec, type RuntimeRequest, type Spec, type State } from "@islet/protocol";
import { randomBytes } from "node:crypto";
import { parseDuration } from "@islet/core";
import { probe, type Db, type Queryable } from "./db.ts";
import { heldLease, leaseLost } from "./lease.ts";
import { migrate, requireSchema } from "./migrations.ts";
import type { SecretBox } from "./secretbox.ts";
import { addSecrets } from "@islet/telemetry";
import type { RetentionKind, RetentionRule } from "./retention.ts";

export type ProviderScope = "shared" | "user";

export const ACTIVE_STATES: readonly State[] = ["pending", "provisioning", "bootstrapping", "ready"];

export type DeletedReason = "user" | "ttl" | "gone";

export interface EnvRow {
  envId: string;
  /** Unique per owner among live environments; a deleted one keeps its name. */
  name: string;
  /** Names it had before a rename. */
  formerNames?: string[] | undefined;
  /** The version of its last rename, for the push into the running environment. */
  renameVersion?: number | undefined;
  /** False when the create asked not to read the repo's own devcontainer file; a resume asks the same. */
  useRepoConfig?: boolean | undefined;
  providerScope: ProviderScope;
  /** The user-defined provider's owner; empty for shared providers. */
  providerOwner: string;
  provider: string;
  owner: string;
  template: string | undefined;
  requestId: string;
  specHash: string;
  spec: ResolvedSpec;
  runtimes: RuntimeRequest[];
  labels: Record<string, string>;
  state: State;
  createdAt: string;
  lastActiveAt: string;
  idleTimeout: string | undefined;
  ttl: string | undefined;
  /** What the user (or the reaper) last asked for; recovery only brings back environments meant to run. */
  desiredState: DesiredState;
  recovery: RecoveryRecord | undefined;
  /** A create or start not yet seen ready. */
  readyWait?: ReadyWait | undefined;
  /** The snapshot this environment restores on its fresh disk, when it was created from one. */
  restoreFrom?: string | undefined;
  /** The snapshot its restore step was last served (GET /v1/environment/snapshot answered with it). */
  restoredFrom?: string | undefined;
  /** While paused (or pausing): the level it went to and the broker's bookkeeping for it. */
  pause?: PauseRecord | undefined;
  deletedAt?: string | undefined;
  deletedBy?: string | undefined;
  deletedReason?: DeletedReason | undefined;
  /** Bumped by every lifecycle change (state, desired state, pause, restore): what a late observation is checked against. */
  generation: number;
  /** Who made it: its owner, or for an org's environment, the member who made it. */
  createdBy: string;
  /** Its maker left the org that owns it: when it is archived, then deleted, unless an admin takes it over. */
  offboarding?: Offboarding | undefined;
  /** Its prices, from its estimate (costs.ts): what the cost ledger's trigger reads its rates from. */
  cost?: StoredCost | undefined;
  /** Why nothing prices it, and the pricing settings that said so (costs.ts): not asked again until they change. */
  unpriced?: Unpriced | undefined;
  /** A move to another provider in progress, or a moved environment's old copy still to delete. */
  move?: MoveRecord | undefined;
}

export interface MoveProvider {
  scope: ProviderScope;
  owner: string;
  name: string;
}

/**
 * A move (next.md section 19), written before the row changes and at each step, so whoever holds the lease next
 * (another broker, after this one died) finishes it: `pausing` and `creating` roll back to the source unless the
 * row points at the target and the target is ready (then forward); `resuming_source` (a rollback whose row is back
 * on the source) resumes the source; `rolling_back` (written before a rollback revokes the target's credential or
 * moves the row back) only ever finishes the rollback; `source_delete` deletes the old copy, and `target_delete` the
 * copy a rolled-back move left on its target, each retried by recovery until it goes (or given up, and audited as
 * abandoned, once its provider has been missing for policy.moves.abandonAfter); `abandoned` (a user's own provider's
 * copy given up) only tells the owner. The target is always the record's, never the row's provider: a broker can
 * die before the row moves, or after a rollback moved it back.
 */
export interface MoveRecord {
  phase: "pausing" | "creating" | "rolling_back" | "resuming_source" | "source_delete" | "target_delete" | "abandoned";
  since: string;
  source: MoveProvider;
  target: MoveProvider;
  /** What the row had on the source, to put back on a rollback. */
  spec: ResolvedSpec;
  specHash: string;
  state: State;
  /** It ran on the source: a rollback resumes it there. */
  running: boolean;
  /** The light snapshot the target restores. */
  snapshot?: string | undefined;
  /** The source's snapshots before its pause, by id: the pause's own is the one not among them. */
  before?: string[] | undefined;
  /** A bounded request (pending.ts) ran out of time on the way: the move is carried on, not rolled back, in its time. */
  pending?: boolean | undefined;
  /**
   * The target's create refused (another environment there has that envId, an invalid spec): it made nothing of
   * this move's, so a rollback deletes nothing there. Deleting would remove what the refusal was about, which can
   * be the source itself (two providers that share one docker daemon and name prefix).
   */
  targetRefused?: boolean | undefined;
  /** A rollback could not delete the target's copy: it is deleted (`target_delete`) once the rollback is done. */
  targetLeft?: boolean | undefined;
  /** Since when the provider of a copy left behind has not been configured (it is given up after a while). */
  missingSince?: string | undefined;
  /** The last failure deleting the old copy (or the target's), and when it is tried again. */
  error?: string | undefined;
  attempts?: number | undefined;
  retryAt?: string | undefined;
}

/** Why an environment has no prices (`priced in USD; policy is EUR`), and under which pricing settings. */
export interface Unpriced {
  reason: string;
  key: string;
}

/**
 * An environment's prices as the ledger's trigger reads them (migration 37): per hour, per GB-hour of disk and
 * of snapshot, and per pause level what compute still bills and how much disk it keeps.
 */
export interface StoredCost {
  currency: string;
  source: "live" | "bundled" | "ratecard";
  label?: string | undefined;
  computeHourly: number;
  storageGbHourly: number;
  snapshotGbHourly?: number | undefined;
  diskGb: number;
  levels: Record<string, { computeHourly: number; diskGb: number }>;
}

export interface Offboarding {
  member: string;
  since: string;
  archiveAt: string;
  deleteAt: string;
  /** The next step's time: archiveAt, then deleteAt; sooner while a pause that failed is retried. */
  next: string;
  /** How many times pausing it has failed since its maker left: the job retries, waiting longer each time. */
  pauseFailures?: number;
}

/** An offboarding with no pause left to retry. */
export function settled(off: Offboarding): Offboarding {
  const { pauseFailures: _, ...rest } = off;
  return rest;
}

/** A snapshot recorded in a bucket that was deleted, or whose settings changed, while its archive was being put there. */
export class StoreGone extends Error {
  readonly changed: boolean;
  constructor(changed = false) {
    super(changed ? "the snapshot's bucket settings changed while the snapshot was being stored" : "the snapshot's bucket was deleted while the snapshot was being stored");
    this.changed = changed;
  }
}

/** A snapshot store's id: random, never reused. */
const newStoreId = () => `st-${randomBytes(9).toString("base64url").replace(/[-_]/g, "x")}`;

/** A named snapshot refused because its owner already has the most named snapshots policy allows. */
export class NamedQuotaFull extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`the owner already has ${count} named snapshots`);
    this.count = count;
  }
}

export interface SnapshotRow {
  id: string;
  envId: string;
  owner: string;
  /** The archive's key in its store; empty for a disk snapshot, which the provider holds. */
  key: string;
  size: number;
  reason: string;
  createdAt: string;
  /** A named snapshot's name: kept until deleted, never pruned. */
  name?: string | undefined;
  /** Absent: light. */
  kind?: "light" | "disk" | undefined;
  /**
   * The snapshot store's kind when it was stored (`filesystem`, `s3`): after a config change to another kind, its
   * archive is refused by name, and never deleted or pruned, rather than looked for in the wrong store.
   */
  store?: string | undefined;
  /** A disk snapshot's provider handle. */
  handle?: string | undefined;
  /** A disk snapshot the provider is still taking. */
  pending?: boolean | undefined;
  /** A disk snapshot the provider could not finish, and why. */
  failed?: string | undefined;
  /** Its store could not be reached as it was to be deleted, and why: kept until it can be, or is forgotten. */
  unreachable?: string | undefined;
  /** `sha256:<hex>` of the archive, when the agent that stored it said (an agent's store, which the broker never reads). */
  digest?: string | undefined;
}

export interface ZoneRow {
  zoneId: string;
  envId: string;
  owner: string;
  kind: ZoneKind;
  target: ZoneTarget;
  size: ZoneSize;
  /** Passed to the zone provider as they are. */
  options: Record<string, string>;
  /** The zone provider that builds it, by name; undefined: the environment's own provider. */
  zoneProvider: string | undefined;
  state: ZoneState;
  handle: string | undefined;
  rule: string;
  reason: string;
  /** Declared up front; the checkpoint then falls at creation + duration. */
  duration: string | undefined;
  createdAt: string;
  expiresAt: string | undefined;
  keepUntil: string | undefined;
  checkpoint: { respondBy: string; waitingFor: "agent" | "approver" } | undefined;
  warnings: string[];
  message: string | undefined;
}

export type ZoneRequestRow = Omit<ZoneApproval, "size" | "until" | "decidedBy" | "note"> & {
  size: ZoneSize | undefined;
  until: string | undefined;
  decidedBy: string | undefined;
  note: string | undefined;
};

/** One page of `GET /v1/environments`. `viewer` undefined lists everyone's (admins). */
export interface EnvListFilter {
  viewer: string | undefined;
  /** `own`: the viewer's; `shared`: shared with the viewer; `any`: both. Deleted ones are only ever the owner's. */
  scope?: "own" | "shared" | "any";
  /** A token's limits: its template, provider and name prefix. */
  limits?: TokenLimits | undefined;
  /** The viewer's orgs (slugs): org shares reach their members; an org's own environments, its admins and their makers. */
  orgs?: { all: string[]; admin: string[] };
  deleted: boolean;
  /** With `deleted`: only deletions each owner still keeps at this time, by their `deletedDays`. */
  deletedKept?: { now: string; rule: RetentionRule } | undefined;
  states: readonly State[];
  template?: string | undefined;
  provider?: string | undefined;
  labels: Record<string, string>;
  q?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

const encodeCursor = (at: string, envId: string) => Buffer.from(JSON.stringify([at, envId])).toString("base64url");
function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[1] === "string" && !Number.isNaN(Date.parse(String(value[0])))) return [String(value[0]), value[1]];
  } catch {}
  throw new IsletError("invalid_spec", "invalid cursor", { path: "cursor" });
}
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
const seconds = (duration: string | undefined) => (duration ? Math.round(parseDuration(duration) / 1000) : null);

export type DesiredState = "running" | "paused" | "deleted";

/**
 * A paused environment's level as the API shows it, plus which `lifecycle.pause` step it is at, and the
 * state of an archive: `archive` while the snapshot is awaited (until its deadline), `archived` once the
 * provider's compute and disk are gone and only `snapshot` is left.
 */
export type PauseRecord = PauseState & {
  step?: number | undefined;
  /** `under`: the level it paused at on the way (kept if no snapshot comes); `snapshot`: the one it keeps, once in. */
  /**
   * `deleting` once the archive has asked its provider to delete (since `deletingSince`): until it is
   * archived, a resume waits.
   */
  archive?: { until: string; under: PauseState; snapshot?: string | undefined; deleting?: boolean | undefined; deletingSince?: string | undefined } | undefined;
  /** A snapshot taken for an archive that kept the disk after all: a resume restores it if the disk is gone. */
  snapshot?: string | undefined;
  archived?: { snapshot: string } | undefined;
};

/** The broker's bookkeeping for bringing an environment back after it went down unexpectedly. */
export interface RecoveryRecord {
  /** When each start attempt was made. */
  attempts: string[];
  maxAttempts?: number;
  /** When it was first seen down in this episode. */
  startedAt?: string;
  lastProblem?: Problem;
  gaveUp?: boolean;
  /** First seen ready but degraded; recovered only after it stays so. */
  degradedSince?: string;
  /** Healthy again since; the record resets once this is old enough. */
  readySince?: string;
  /** The last attempt of any episode: a restart is not user activity. */
  lastAttemptAt?: string;
}

export interface UserRow {
  id: string;
  name: string | undefined;
  email: string | undefined;
  admin: boolean;
  /** Whether `email` was verified (by its identity provider, or the operator); only then does it link a sign-in. */
  emailVerified?: boolean;
}

export type UserSource = "ldap" | "oidc" | "static" | "password";

/** Someone who lost access to an environment: `connect`, to its runtimes (they may still look); `all`, to its previews too. */
export interface Revocation {
  envId: string;
  user: string;
  scope: "connect" | "all";
}

export interface ShareRow {
  envId: string;
  kind: "user" | "org";
  subject: string;
  role: "viewer" | "user" | "admin";
  grantedBy: string;
  createdAt: string;
}

const shareFrom = (r: Record<string, unknown>): ShareRow => ({
  envId: String(r.env_id),
  kind: r.kind as ShareRow["kind"],
  subject: String(r.subject),
  role: r.role as ShareRow["role"],
  grantedBy: String(r.granted_by),
  createdAt: (r.created_at instanceof Date ? r.created_at : new Date(String(r.created_at))).toISOString(),
});

export interface InviteRow {
  userId: string;
  name: string | undefined;
  email: string | undefined;
  admin: boolean;
  createdBy: string;
  expiresAt: string;
  /** A reset of an existing account keeps its API tokens. */
  keepTokens?: boolean;
  /** Made for an account that existed then: a reset of it. */
  reset?: boolean;
}

export interface OidcFlowRow {
  providerId: string;
  nonce: string;
  verifier: string;
  browserHash: string;
  returnTo: string;
  remember: boolean;
  expiresAt: string;
}

export interface ApiTokenRow {
  id: string;
  userId: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | undefined;
  expiresAt: string | undefined;
  scopes: TokenScope[];
  limits: TokenLimits | undefined;
}

export interface GatewayRow {
  id: string;
  owner: string;
  url: string;
  hostSuffix?: string | undefined;
  tokenHash: string;
  createdBy: string;
  createdAt: string;
  checkedAt?: string | undefined;
  /** The last check that worked. */
  verifiedAt?: string | undefined;
  /** The last check's error, when it failed (cleared by one that works). */
  lastError?: string | undefined;
}

const gatewayFrom = (r: Record<string, unknown>): GatewayRow => ({
  id: String(r.id),
  owner: String(r.owner),
  url: String(r.url),
  hostSuffix: (r.host_suffix as string | null) ?? undefined,
  tokenHash: String(r.token_hash),
  createdBy: String(r.created_by),
  createdAt: iso(r.created_at),
  checkedAt: isoOpt(r.checked_at),
  verifiedAt: isoOpt(r.verified_at),
  lastError: (r.last_error as string | null) ?? undefined,
});

export interface WebhookRow {
  id: string;
  owner: string;
  url: string;
  events: string[];
  description?: string | undefined;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  /** Why Islet paused it, and when (cleared when someone enables or pauses it themselves). */
  paused?: { reason: string; at: string } | undefined;
  /** Until when the secret a rotation replaced still signs deliveries, beside the new one. */
  previousSecretUntil?: string | undefined;
  /** Events in a row whose delivery failed every attempt (0 after one is delivered, or when it is enabled again). */
  failedInARow: number;
}

const webhookFrom = (r: Record<string, unknown>): WebhookRow => ({
  id: String(r.id),
  owner: String(r.owner),
  url: String(r.url),
  events: r.events as string[],
  description: (r.description as string | null) ?? undefined,
  enabled: Boolean(r.enabled),
  createdBy: String(r.created_by),
  createdAt: iso(r.created_at),
  ...(r.paused_reason ? { paused: { reason: String(r.paused_reason), at: iso(r.paused_at) } } : {}),
  ...(r.previous_until ? { previousSecretUntil: iso(r.previous_until) } : {}),
  failedInARow: Number(r.failed_in_a_row ?? 0),
});

export interface WebhookDeliveryRow {
  id: string;
  /** The order deliveries were written in. */
  seq: number;
  webhookId: string;
  eventId: string;
  type: string;
  payload: string;
  state: "pending" | "delivered" | "failed";
  attempts: number;
  createdAt: string;
  nextAt?: string | undefined;
  lastAt?: string | undefined;
  statusCode?: number | undefined;
  error?: string | undefined;
  durationMs?: number | undefined;
}

const deliveryFrom = (r: Record<string, unknown>): WebhookDeliveryRow => ({
  id: String(r.id),
  seq: Number(r.seq),
  webhookId: String(r.webhook_id),
  eventId: String(r.event_id),
  type: String(r.type),
  payload: String(r.payload),
  state: r.state as WebhookDeliveryRow["state"],
  attempts: Number(r.attempts),
  createdAt: iso(r.created_at),
  nextAt: isoOpt(r.next_at),
  lastAt: isoOpt(r.last_at),
  statusCode: r.status_code === null || r.status_code === undefined ? undefined : Number(r.status_code),
  error: (r.error as string | null) ?? undefined,
  durationMs: r.duration_ms === null || r.duration_ms === undefined ? undefined : Number(r.duration_ms),
});

/** A user provider's settings: its kind's own (as its form names them), and the gateway every kind may name. */
export interface ProviderSettingsRow {
  /** A registered gateway (POST /v1/gateways) its environments are reached through instead of the broker's. */
  gateway?: string | undefined;
  [setting: string]: unknown;
}

/** A user provider's credentials, stored encrypted: its kind's `auth.*` fields, with `method` when the kind has methods. */
export type ProviderAuthRow = Record<string, unknown> & { method?: string | undefined };

/**
 * A bucket a person or an org added for their snapshots (POST /v1/stores), or a user provider's bucket as snapshots
 * went to it (`provider` set); its keys are stored encrypted. Snapshots reference it as `bucket:<id>`.
 */
export interface SnapshotStoreRow {
  /** Never reused. */
  id: string;
  /** A user id, or `org:<slug>`; a provider's owner for a provider's bucket. */
  owner: string;
  /** The bucket's name, or the provider's. */
  name: string;
  /** Set for a provider's bucket: the provider's name. */
  provider?: string | undefined;
  kind: "s3";
  settings: { endpoint: string; region: string; bucket: string; prefix: string; forcePathStyle: boolean };
  credentials: { accessKeyId: string; secretAccessKey: string };
  createdBy: string;
  createdAt: string;
}

/** One environment's snapshot storage (GET /v1/storage); `stores` are references, "" for a row from before they were recorded. */
export interface StorageRow {
  envId: string;
  name: string;
  owner: string;
  state: string;
  template?: string | undefined;
  provider: string;
  /** Snapshots kept because their store could not be reached. */
  unreachable: number;
  snapshots: number;
  diskSnapshots: number;
  bytes: number;
  stores: string[];
  lastSnapshotAt: string | undefined;
}

export interface ProviderRow {
  owner: string;
  name: string;
  /** One of the kinds the broker offers (provider-kinds.ts). */
  kind: string;
  description: string | undefined;
  settings: ProviderSettingsRow;
  auth: ProviderAuthRow;
  createdAt: string;
  updatedAt: string;
  lastTest: ProviderTestResult | undefined;
}

export interface TemplateRow {
  owner: string;
  name: string;
  description: string | undefined;
  source: string;
  visibility: "private" | "public";
  tags: string[];
  uses: number;
  createdAt: string;
  updatedAt: string;
}

export interface ImageRow {
  id: string;
  owner: string;
  ref: string;
  label: string;
  description: string | undefined;
  defaultUser: string | undefined;
  createdAt: string;
}

export interface ForgeAccountRow {
  owner: string;
  host: string;
  kind: "gitlab" | "github";
  via: "oauth" | "token";
  accessToken: string;
  refreshToken: string | undefined;
  expiresAt: string | undefined;
  scopes: string[];
  account: string | undefined;
  createdAt: string;
  updatedAt: string;
  lastRefreshedAt: string | undefined;
  lastError: string | undefined;
}

export interface ArtifactoryAccountRow {
  owner: string;
  token: string;
  username: string | undefined;
  expiresAt: string | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface OAuthStateRow {
  owner: string;
  host: string;
  verifier: string;
  browserHash: string;
  expiresAt: string;
}

export interface CatalogFilter {
  q?: string | undefined;
  tag?: string | undefined;
  sort: "uses" | "newest";
  limit: number;
  offset: number;
}

type Raw = Record<string, unknown>;

/**
 * How long the owner in `column` keeps `kind`, as an SQL interval: their choice from the retention table, else
 * the default, clamped to policy's bounds (a choice made before policy narrowed them still obeys them).
 * `column` must be qualified by its table: the retention table has an `owner` column too.
 */
export function keptFor(p: (value: unknown) => string, column: string, kind: RetentionKind, rule: RetentionRule): string {
  const chosen = `(select (r.settings->>'${kind}')::int from retention r where r.owner = ${column})`;
  return `make_interval(days => greatest(${p(rule.min)}::int, least(${p(rule.max)}::int, coalesce(${chosen}, ${p(rule.default)}::int))))`;
}

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOpt = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : iso(value));
const str = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value));
const jsonb = (value: unknown) => JSON.stringify(value);

const envFrom = (r: Raw): EnvRow => ({
  envId: String(r.env_id),
  name: String(r.name),
  formerNames: (r.former_names ?? []) as string[],
  renameVersion: Number(r.rename_version ?? 0),
  useRepoConfig: r.use_repo_config === undefined || r.use_repo_config === null ? true : Boolean(r.use_repo_config),
  providerScope: r.provider_scope as ProviderScope,
  providerOwner: String(r.provider_owner),
  provider: String(r.provider),
  owner: String(r.owner),
  template: str(r.template),
  requestId: String(r.request_id),
  specHash: String(r.spec_hash),
  spec: r.spec as ResolvedSpec,
  runtimes: r.runtimes as RuntimeRequest[],
  labels: r.labels as Record<string, string>,
  state: r.state as State,
  createdAt: iso(r.created_at),
  lastActiveAt: iso(r.last_active_at),
  idleTimeout: str(r.idle_timeout),
  ttl: str(r.ttl),
  desiredState: (r.desired_state ?? "running") as DesiredState,
  recovery: (r.recovery ?? undefined) as RecoveryRecord | undefined,
  readyWait: (r.ready_wait ?? undefined) as ReadyWait | undefined,
  restoreFrom: str(r.restore_from),
  restoredFrom: str(r.restored_from),
  pause: (r.pause ?? undefined) as PauseRecord | undefined,
  deletedAt: isoOpt(r.deleted_at),
  deletedBy: str(r.deleted_by),
  deletedReason: (r.deleted_reason ?? undefined) as DeletedReason | undefined,
  generation: Number(r.generation ?? 0),
  createdBy: String(r.created_by ?? r.owner),
  offboarding: (r.offboarding ?? undefined) as Offboarding | undefined,
  move: (r.move ?? undefined) as MoveRecord | undefined,
  cost: (r.cost ?? undefined) as StoredCost | undefined,
  unpriced: (r.unpriced ?? undefined) as Unpriced | undefined,
});

const zoneFrom = (r: Raw): ZoneRow => ({
  zoneId: String(r.zone_id),
  envId: String(r.env_id),
  owner: String(r.owner),
  kind: r.kind as ZoneKind,
  target: r.target as ZoneTarget,
  size: r.size as ZoneSize,
  options: (r.options ?? {}) as Record<string, string>,
  zoneProvider: str(r.zone_provider),
  state: r.state as ZoneState,
  handle: str(r.handle),
  rule: String(r.rule),
  reason: String(r.reason),
  duration: str(r.duration),
  createdAt: iso(r.created_at),
  expiresAt: isoOpt(r.expires_at),
  keepUntil: isoOpt(r.keep_until),
  checkpoint: (r.checkpoint ?? undefined) as ZoneRow["checkpoint"],
  warnings: (r.warnings ?? []) as string[],
  message: str(r.message),
});

const zoneRequestFrom = (r: Raw): ZoneRequestRow => ({
  id: String(r.id),
  zoneId: String(r.zone_id),
  envId: String(r.env_id),
  owner: String(r.owner),
  type: r.type as ZoneRequestRow["type"],
  size: (r.size ?? undefined) as ZoneSize | undefined,
  until: isoOpt(r.until),
  reason: String(r.reason),
  exceeds: String(r.exceeds),
  rule: String(r.rule),
  state: r.state as ZoneRequestRow["state"],
  createdAt: iso(r.created_at),
  decideBy: iso(r.decide_by),
  decidedBy: str(r.decided_by),
  note: str(r.note),
});

const snapshotFrom = (r: Raw): SnapshotRow => ({
  id: String(r.id),
  envId: String(r.env_id),
  owner: String(r.owner),
  key: String(r.key),
  size: Number(r.size),
  reason: String(r.reason),
  createdAt: iso(r.created_at),
  ...(r.name ? { name: String(r.name) } : {}),
  ...(r.kind === "disk" ? { kind: "disk" as const } : {}),
  ...(r.store ? { store: String(r.store) } : {}),
  ...(r.handle ? { handle: String(r.handle) } : {}),
  ...(r.pending === true ? { pending: true } : {}),
  ...(r.failed ? { failed: String(r.failed) } : {}),
  ...(r.unreachable ? { unreachable: String(r.unreachable) } : {}),
  ...(r.digest ? { digest: String(r.digest) } : {}),
});

const userFrom = (r: Raw): UserRow => ({ id: String(r.id), name: str(r.name), email: str(r.email), admin: r.admin === true, emailVerified: r.email_verified === true });

const tokenFrom = (r: Raw): ApiTokenRow => ({
  scopes: (r.scopes ?? ["admin"]) as TokenScope[],
  limits: (r.limits ?? undefined) as TokenLimits | undefined,
  id: String(r.id),
  userId: String(r.user_id),
  name: String(r.name),
  createdAt: iso(r.created_at),
  lastUsedAt: isoOpt(r.last_used_at),
  expiresAt: isoOpt(r.expires_at),
});

const templateFrom = (r: Raw): TemplateRow => ({
  owner: String(r.owner),
  name: String(r.name),
  description: str(r.description),
  source: String(r.source),
  visibility: r.visibility as TemplateRow["visibility"],
  tags: r.tags as string[],
  uses: Number(r.uses),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const imageFrom = (r: Raw): ImageRow => ({
  id: String(r.id),
  owner: String(r.owner),
  ref: String(r.ref),
  label: String(r.label),
  description: str(r.description),
  defaultUser: str(r.default_user),
  createdAt: iso(r.created_at),
});

/** Unique-constraint violations become `conflict` with the given message. */
async function unique<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if ((error as { code?: unknown }).code === "23505") throw new IsletError("conflict", what);
    throw error;
  }
}

const KEY_CHECK = "hangar key check";

export interface ReadyWait {
  since: string;
  start: "create" | "resume";
}

/** Broker state in Postgres. Credential values, cluster credentials and the signing key are encrypted with `box`. */
export class Store {
  readonly db: Db;
  readonly #box: SecretBox;

  private constructor(db: Db, box: SecretBox) {
    this.db = db;
    // A sealed value is a secret too: a database error that echoes a query's parameters (a constraint's detail) must
    // not carry it into a log, where a chance run of its characters can be read as anything (review 6a N6).
    this.#box = {
      ...box,
      encrypt: (value) => {
        const sealed = box.encrypt(value);
        addSecrets([sealed]);
        return sealed;
      },
      decrypt: (value) => {
        addSecrets([value]);
        return box.decrypt(value);
      },
    };
  }

  /** Migrates the schema and checks the encryption key matches the one the database was written with. */
  /**
   * `migrate: false` (a serverless function, whose migrations run before each deploy) applies none: a database whose
   * schema is behind this code is refused, saying to migrate it; one ahead of it is served, since migrations stay
   * compatible with the version still serving.
   */
  static async open(db: Db, box: SecretBox, options: { migrate?: boolean } = {}): Promise<Store> {
    if (options.migrate === false) await requireSchema(db);
    else await migrate(db);
    const store = new Store(db, box);
    await db.query("insert into meta (key, value) values ('key_check', $1) on conflict do nothing", [box.encrypt(KEY_CHECK)]);
    const { rows } = await db.query<{ value: string }>("select value from meta where key = 'key_check'");
    let ok = false;
    try {
      ok = box.decrypt(rows[0]!.value) === KEY_CHECK;
    } catch {}
    if (!ok) throw new Error("the encryption key does not match the one this database was written with (check encryptionKey / ISLET_ENCRYPTION_KEY)");
    return store;
  }

  close(): Promise<void> {
    return this.db.close();
  }

  /** Throws unless this replica's encryption key still decrypts the database's key check (GET /readyz). */
  /** Throws unless Postgres answers within `timeoutMs` (GET /readyz). */
  async ping(timeoutMs: number): Promise<void> {
    await probe(this.db, "select 1", timeoutMs);
  }

  /**
   * A random 32-byte secret the broker makes the first time it is asked for and keeps (encrypted) from then on,
   * the same for every replica. The provider kinds' keys (an AWS user's ExternalId, the owner-tag key) derive
   * from it rather than from the encryption key, so they stay the same whatever happens to that key.
   */
  async stableSecret(key: string): Promise<Buffer> {
    await this.db.query("insert into meta (key, value) values ($1, $2) on conflict do nothing", [key, this.#box.encrypt(randomBytes(32).toString("base64"))]);
    const { rows } = await this.db.query<{ value: string }>("select value from meta where key = $1", [key]);
    return Buffer.from(this.#box.decrypt(rows[0]!.value), "base64");
  }

  async checkKey(timeoutMs = 5000): Promise<void> {
    const { rows } = await probe<{ value: string }>(this.db, "select value from meta where key = 'key_check'", timeoutMs);
    let ok = false;
    try {
      ok = !!rows[0] && this.#box.decrypt(rows[0].value) === KEY_CHECK;
    } catch {}
    if (!ok) throw new Error("the encryption key does not match the one this database was written with (check encryptionKey / ISLET_ENCRYPTION_KEY)");
  }

  /**
   * A lifecycle write to one environment's row. Made by work holding that environment's lease, it applies
   * only while the lease is still that work's (`and lease_token = …`); if it is not (another holder took
   * it over), nothing is written and the work stops with a retryable conflict. Outside a lease, as it is.
   * `sql` ends with its `where env_id = $1` clause.
   */
  async #updateEnv(envId: string, sql: string, params: unknown[]): Promise<void> {
    const lease = heldLease(envId);
    if (!lease) {
      await this.db.query(sql, params);
      return;
    }
    if (lease.lost) throw leaseLost(envId);
    const { rows } = await this.db.query(`${sql} and lease_token = $${params.length + 1} returning env_id`, [...params, lease.token]);
    if (!rows.length) {
      lease.lost = true;
      throw leaseLost(envId);
    }
  }

  async #one(sql: string, params: unknown[], q: Queryable = this.db): Promise<Raw | undefined> {
    return (await q.query(sql, params)).rows[0];
  }

  // Environments

  async insertEnv(row: Omit<EnvRow, "desiredState" | "recovery" | "generation" | "offboarding">): Promise<void> {
    await this.db.query(
      `insert into environments (env_id, provider_scope, provider_owner, provider, owner, template, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at,
         idle_timeout, ttl, idle_seconds, ttl_seconds, idle_at, ttl_at, name, created_by, cost, unpriced)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::integer, $18::integer,
         $14::timestamptz + make_interval(secs => $17::integer), $14::timestamptz + make_interval(secs => $18::integer), $19, $20, $21::jsonb, $22::jsonb) on conflict do nothing`,
      [
        row.envId,
        row.providerScope,
        row.providerOwner,
        row.provider,
        row.owner,
        row.template ?? null,
        row.requestId,
        row.specHash,
        jsonb(row.spec),
        jsonb(row.runtimes),
        jsonb(row.labels),
        row.state,
        row.createdAt,
        row.lastActiveAt,
        row.idleTimeout ?? null,
        row.ttl ?? null,
        seconds(row.idleTimeout),
        seconds(row.ttl),
        row.name,
        row.createdBy,
        row.cost ? jsonb(row.cost) : null,
        row.unpriced ? jsonb(row.unpriced) : null,
      ],
    );
  }

  /** The prices of these environments, for their cost at a glance, or why they have none. */
  async costsOf(envIds: string[]): Promise<Pick<EnvRow, "envId" | "cost" | "unpriced">[]> {
    const { rows } = await this.db.query<{ env_id: string; cost: StoredCost | null; unpriced: Unpriced | null }>(
      "select env_id, cost, unpriced from environments where env_id = any($1::text[]) and (cost is not null or unpriced is not null)",
      [envIds],
    );
    return rows.map((row) => ({ envId: row.env_id, cost: row.cost ?? undefined, unpriced: row.unpriced ?? undefined }));
  }

  /** New prices for an environment (a fresh estimate): the ledger's trigger starts an interval at them. */
  async setCost(envId: string, cost: StoredCost): Promise<void> {
    await this.db.query("update environments set cost = $2::jsonb, unpriced = null where env_id = $1 and (cost is distinct from $2::jsonb or unpriced is not null)", [envId, jsonb(cost)]);
  }

  /** No prices for an environment, and why: the ledger's trigger ends its open interval. */
  async setUnpriced(envId: string, unpriced: Unpriced): Promise<void> {
    await this.db.query("update environments set cost = null, unpriced = $2::jsonb where env_id = $1", [envId, jsonb(unpriced)]);
  }

  /** A provider's config changed: what nothing priced on it is asked again (the cost-refresh job), its reason kept until then. */
  async forgetUnpriced(scope: ProviderScope, owner: string, provider: string): Promise<void> {
    await this.db.query("update environments set unpriced = unpriced - 'key' where provider_scope = $1 and provider_owner = $2 and provider = $3 and unpriced is not null", [scope, owner, provider]);
  }

  /** The owner's environment with this name that is not deleted. */
  async liveEnvByName(owner: string, name: string): Promise<EnvRow | undefined> {
    const raw = await this.#one("select * from environments where owner = $1 and name = $2 and state <> 'deleted'", [owner, name]);
    return raw && envFrom(raw);
  }

  /** The owner's most recently deleted environment with this name that has a snapshot to resume from. */
  async resumableEnvByName(owner: string, name: string): Promise<EnvRow | undefined> {
    const raw = await this.#one(
      "select * from environments e where owner = $1 and name = $2 and state = 'deleted' and exists (select 1 from snapshots s where s.env_id = e.env_id) order by deleted_at desc nulls last, env_id desc limit 1",
      [owner, name],
    );
    return raw && envFrom(raw);
  }

  /** The owner's most recently deleted environment with this name (for recreate). */
  async deletedEnvByName(owner: string, name: string): Promise<EnvRow | undefined> {
    const raw = await this.#one("select * from environments where owner = $1 and name = $2 and state = 'deleted' order by deleted_at desc nulls last, env_id desc limit 1", [owner, name]);
    return raw && envFrom(raw);
  }

  /** Every deleted environment of the owner's by that name, newest first. */
  async deletedEnvsByName(owner: string, name: string): Promise<EnvRow[]> {
    const { rows } = await this.db.query("select * from environments where owner = $1 and name = $2 and state = 'deleted' order by deleted_at desc nulls last, env_id desc", [owner, name]);
    return rows.map(envFrom);
  }

  /** Whether the owner has a live environment with this name. */
  async nameTaken(owner: string, name: string): Promise<boolean> {
    return !!(await this.#one("select 1 from environments where owner = $1 and name = $2 and state <> 'deleted'", [owner, name]));
  }

  /** Renames a live environment; `conflict` when the owner already has one by that name. */
  async rename(envId: string, name: string): Promise<void> {
    await unique(`you already have an environment named ${name}`, () =>
      this.db.query(
        // The rename's version for its push: past the last one, and at least the database's clock in microseconds,
        // in the same update, so it only ever grows (a broker restarted with an earlier clock included).
        `update environments set former_names = former_names || to_jsonb(name), name = $2,
           rename_version = greatest(rename_version + 1, (extract(epoch from clock_timestamp()) * 1000000)::bigint)
         where env_id = $1 and state <> 'deleted' and name <> $2`,
        [envId, name],
      ),
    );
  }

  async getEnv(envId: string): Promise<EnvRow | undefined> {
    const raw = await this.#one("select * from environments where env_id = $1", [envId]);
    return raw && envFrom(raw);
  }

  async findByRequest(owner: string, requestId: string): Promise<EnvRow | undefined> {
    const raw = await this.#one("select * from environments where owner = $1 and request_id = $2", [owner, requestId]);
    return raw && envFrom(raw);
  }

  /** A page of environments, newest first (newest deletion first for `deleted`), and the cursor for the next. */
  async listEnvs(filter: EnvListFilter): Promise<{ rows: EnvRow[]; nextCursor?: string }> {
    const params: unknown[] = [];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    const at = filter.deleted ? "deleted_at" : "created_at";
    const where = [filter.deleted ? "state = 'deleted' and deleted_at is not null" : "state <> 'deleted'"];
    if (filter.deleted && filter.deletedKept) where.push(`deleted_at >= ${p(filter.deletedKept.now)}::timestamptz - ${keptFor(p, "environments.owner", "deletedDays", filter.deletedKept.rule)}`);
    if (filter.viewer !== undefined) {
      // Shared environments are someone else's; only their owner sees them once deleted.
      const viewer = p(filter.viewer);
      // Their own: theirs, their orgs' for an org admin, and what they made in an org they are still in.
      const adminOf = p((filter.orgs?.admin ?? []).map((slug) => `org:${slug}`));
      const made = p((filter.orgs?.all ?? []).map((slug) => `org:${slug}`));
      const own = `(owner = ${viewer} or owner = any(${adminOf}::text[]) or (created_by = ${viewer} and owner = any(${made}::text[])))`;
      const scope = filter.deleted ? "own" : (filter.scope ?? "any");
      // Only bound when used: Postgres cannot type a parameter the statement never mentions.
      const shared = scope === "own" ? "" : `env_id in (select env_id from shares where (kind = 'user' and subject = ${viewer}) or (kind = 'org' and subject = any(${p(filter.orgs?.all ?? [])}::text[])))`;
      where.push(scope === "own" ? own : scope === "shared" ? `not ${own} and ${shared}` : `(${own} or ${shared})`);
    }
    if (filter.states.length) {
      // Recovery that gave up shows as failed whatever the last observed state.
      const gaveUp = filter.states.includes("failed") ? " or (recovery->>'gaveUp')::boolean is true" : "";
      where.push(`(state = any(${p([...filter.states])}::text[])${gaveUp})`);
    }
    if (filter.template) where.push(`template = ${p(filter.template)}`);
    if (filter.limits?.template) where.push(`template = ${p(filter.limits.template)}`);
    if (filter.limits?.provider) where.push(`provider = ${p(filter.limits.provider)}`);
    if (filter.limits?.name) where.push(`name like ${p(`${filter.limits.name.slice(0, -1).replace(/[\\%_]/g, "\\$&")}%`)}`);
    if (filter.provider) where.push(`provider = ${p(filter.provider)}`);
    if (Object.keys(filter.labels).length) where.push(`labels @> ${p(jsonb(filter.labels))}::jsonb`);
    if (filter.q) {
      const q = p(likePattern(filter.q));
      where.push(`(name ilike ${q} or env_id ilike ${q} or template ilike ${q} or labels::text ilike ${q})`);
    }
    if (filter.cursor) {
      const [cursorAt, cursorId] = decodeCursor(filter.cursor);
      where.push(`(${at}, env_id) < (${p(cursorAt)}::timestamptz, ${p(cursorId)})`);
    }
    const sql = `select * from environments where ${where.join(" and ")} order by ${at} desc, env_id desc limit ${p(filter.limit + 1)}`;
    const rows = (await this.db.query(sql, params)).rows.map(envFrom);
    if (rows.length <= filter.limit) return { rows };
    const page = rows.slice(0, filter.limit);
    const last = page.at(-1)!;
    return { rows: page, nextCursor: encodeCursor(filter.deleted ? last.deletedAt! : last.createdAt, last.envId) };
  }

  /** Environments the reaper may act on: past their idle deadline while active, or their ttl deadline. */
  async reapCandidates(now: string, limit = 1000): Promise<EnvRow[]> {
    const { rows } = await this.db.query(
      "select * from environments where state <> 'deleted' and ((idle_at < $1 and state = any($2::text[])) or ttl_at < $1) order by coalesce(least(idle_at, ttl_at), idle_at, ttl_at), env_id limit $3",
      [now, [...ACTIVE_STATES], limit],
    );
    return rows.map(envFrom);
  }

  /**
   * Environments meant to be running: the only ones recovery looks at, `limit` at a time in envId order
   * after `after`, so a bounded tick still reaches every one in turn.
   */
  async recoveryCandidates(options: { after?: string; limit?: number } = {}): Promise<EnvRow[]> {
    return (
      await this.db.query("select * from environments where state <> 'deleted' and desired_state = 'running' and env_id > $1 order by env_id limit $2", [options.after ?? "", options.limit ?? 1000])
    ).rows.map(envFrom);
  }

  /**
   * Environments meant to be paused whose last lifecycle lease ran out instead of being released: its holder
   * died or lost it, maybe after its provider acted. Recovery checks their provider does not run them anyway
   * (drift). A lease released as usual clears `lease_until`, so this stays a short list.
   */
  async pausedCandidates(): Promise<EnvRow[]> {
    return (
      await this.db.query(
        `select * from environments where state <> 'deleted' and desired_state = 'paused'
           and ((lease_until is not null and lease_until <= now()) or drift_check_at <= now())
           and pause->'archive' is null and pause->'archived' is null order by env_id`,
      )
    ).rows.map(envFrom);
  }

  /**
   * A drift check that could not finish (the provider's status or pause failed): the environment stays a
   * candidate, looked at again after a backoff that doubles with each failure, from 15 s up to 10 minutes.
   * Set before the check acts too, so a broker that dies mid-check leaves it a candidate.
   */
  async driftPending(envId: string, failed: boolean): Promise<void> {
    await this.db.query(
      `update environments set drift_failures = drift_failures + $2,
         drift_check_at = now() + make_interval(secs => least(600, 15 * power(2, greatest(0, drift_failures + $2 - 1))))
       where env_id = $1`,
      [envId, failed ? 1 : 0],
    );
  }

  /** A drift check finished: the provider does not run it, or it is paused again. */
  async driftDone(envId: string): Promise<void> {
    await this.db.query("update environments set drift_check_at = null, drift_failures = 0 where env_id = $1", [envId]);
  }

  async usage(owner: string): Promise<{ running: number; total: number }> {
    const raw = await this.#one(
      "select count(*) filter (where state = any($2::text[])) as running, count(*) as total from environments where owner = $1 and state <> 'deleted'",
      [owner, [...ACTIVE_STATES]],
    );
    return { running: Number(raw?.running ?? 0), total: Number(raw?.total ?? 0) };
  }

  /**
   * Marks an environment deleted and revokes its credential. A user's or the reaper's delete records who;
   * the provider reporting it gone only fills in what nobody recorded.
   */
  /** `keepToken`: the environment credential outlives the delete, for the snapshot it uploads as it shuts down. */
  async markDeleted(envId: string, by: string, reason: DeletedReason, at: string, options: { keepToken?: boolean } = {}): Promise<void> {
    const keep = reason === "gone";
    await this.#updateEnv(
      envId,
      `update environments set state = 'deleted', desired_state = 'deleted', drift_check_at = null, drift_failures = 0${options.keepToken ? "" : ", env_token_hash = null"},
         deleted_at = ${keep ? "coalesce(deleted_at, $4)" : "$4"}, deleted_by = ${keep ? "coalesce(deleted_by, $2)" : "$2"},
         deleted_reason = ${keep ? "coalesce(deleted_reason, $3)" : "$3"}
       where env_id = $1`,
      [envId, by, reason, at],
    );
  }

  /**
   * What a look at the provider saw (a GET, the list, an event stream), written only if it still applies:
   * the row is still at the generation the look started from (no lifecycle change since, even one that came
   * back to the same state), no other lifecycle change holds the lease (the looker's own does not count), and
   * for `deleted` no archive is in progress or done (an archive deletes on the provider on purpose). An
   * environment seen gone loses its credential, as a delete takes it (nothing of it is left to upload a
   * snapshot). False when it did not apply. `leaseAt` stands in for the database's clock where a test drives it.
   */
  async observeState(envId: string, seen: Pick<EnvRow, "state" | "generation">, next: State, at: string, leaseAt?: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `update environments set state = $3,
         desired_state = case when $3 = 'deleted' then 'deleted' else desired_state end,
         deleted_at = case when $3 = 'deleted' then coalesce(deleted_at, $4::timestamptz) else deleted_at end,
         deleted_by = case when $3 = 'deleted' then coalesce(deleted_by, 'system') else deleted_by end,
         deleted_reason = case when $3 = 'deleted' then coalesce(deleted_reason, 'gone') else deleted_reason end,
         env_token_hash = case when $3 = 'deleted' then null else env_token_hash end
       where env_id = $1 and state = $2 and generation = $7
         and (lease_until is null or lease_until <= coalesce($5::timestamptz, now()) or lease_token = $6)
         and ($3 <> 'deleted' or (pause->'archive' is null and pause->'archived' is null and move is null))
       returning env_id`,
      [envId, seen.state, next, at, leaseAt ?? null, heldLease(envId)?.token ?? null, seen.generation],
    );
    return rows.length > 0;
  }

  /** The owner's environments that are not deleted. */
  async liveEnvsOf(owner: string): Promise<EnvRow[]> {
    const { rows } = await this.db.query("select * from environments where owner = $1 and state <> 'deleted' order by created_at", [owner]);
    return rows.map(envFrom);
  }

  /**
   * Forgets an environment that never came to be (a fork whose snapshot copy failed): its row goes, so it is
   * never listed as recently deleted. Never one with snapshots.
   */
  async forgetEnv(envId: string): Promise<void> {
    await this.db.query("delete from environments e where env_id = $1 and not exists (select 1 from snapshots s where s.env_id = e.env_id)", [envId]);
  }

  /** Removes the rows of environments deleted longer ago than their owner keeps them, except those with snapshots left to resume from. */
  async pruneDeleted(now: string, rule: RetentionRule): Promise<number> {
    const params: unknown[] = [now];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    return (
      await this.db.query(
        `with gone as (delete from environments e where state = 'deleted' and deleted_at < $1::timestamptz - ${keptFor(p, "e.owner", "deletedDays", rule)}
             and not exists (select 1 from snapshots s where s.env_id = e.env_id) returning env_id),
           unshared as (delete from shares where env_id in (select env_id from gone))
         select env_id from gone`,
        params,
      )
    ).rows.length;
  }

  // Gateways people run

  async insertGateway(row: Omit<GatewayRow, "createdAt" | "checkedAt" | "verifiedAt" | "lastError">): Promise<GatewayRow> {
    const raw = await this.#one("insert into gateways (id, owner, url, host_suffix, token_hash, created_by) values ($1, $2, $3, $4, $5, $6) returning *", [
      row.id,
      row.owner,
      row.url,
      row.hostSuffix ?? null,
      row.tokenHash,
      row.createdBy,
    ]);
    return gatewayFrom(raw!);
  }

  async getGateway(id: string): Promise<GatewayRow | undefined> {
    const raw = await this.#one("select * from gateways where id = $1", [id]);
    return raw && gatewayFrom(raw);
  }

  async gatewayByTokenHash(hash: string): Promise<GatewayRow | undefined> {
    const raw = await this.#one("select * from gateways where token_hash = $1", [hash]);
    return raw && gatewayFrom(raw);
  }

  async gatewaysOf(owners: string[]): Promise<GatewayRow[]> {
    return (await this.db.query("select * from gateways where owner = any($1::text[]) order by created_at, id", [owners])).rows.map(gatewayFrom);
  }

  async deleteGateway(id: string): Promise<void> {
    await this.db.query("delete from gateways where id = $1", [id]);
  }

  /** A check's outcome: one that worked sets verifiedAt and clears the error; one that failed keeps verifiedAt and sets it. */
  async setGatewayCheck(id: string, at: string, error: string | undefined): Promise<void> {
    await this.db.query(
      error === undefined
        ? "update gateways set checked_at = $2, verified_at = $2, last_error = null where id = $1"
        : "update gateways set checked_at = $2, last_error = $3 where id = $1",
      error === undefined ? [id, at] : [id, at, error],
    );
  }

  // Webhooks

  /**
   * A webhook, its secret encrypted with the broker's key: delivering needs it back, so it is not hashed. `check`
   * is given the owner's webhooks first and throws to refuse (a cap, a URL they have): both run in one transaction
   * holding the owner's webhook lock, so creates racing on any broker are counted one after another.
   */
  async insertWebhook(row: Omit<WebhookRow, "createdAt" | "paused" | "previousSecretUntil" | "failedInARow">, secret: string, check?: (theirs: WebhookRow[]) => void): Promise<WebhookRow> {
    return this.#withinWebhooksOf(row.owner, async (tx, theirs) => {
      check?.(theirs);
      const { rows } = await tx.query<Record<string, unknown>>(
        "insert into webhooks (id, owner, url, events, description, enabled, secret, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *",
        [row.id, row.owner, row.url, jsonb(row.events), row.description ?? null, row.enabled, this.#box.encrypt(secret), row.createdBy],
      );
      return webhookFrom(rows[0]!);
    });
  }

  /** `fn` in a transaction holding owner's webhook lock (taken by creates and URL changes on every broker), given their webhooks. */
  async #withinWebhooksOf<T>(owner: string, fn: (tx: Pick<Db, "query">, theirs: WebhookRow[]) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`islet.webhooks:${owner}`]);
      const { rows } = await tx.query<Record<string, unknown>>("select * from webhooks where owner = $1 order by created_at, id", [owner]);
      return fn(tx as Pick<Db, "query">, rows.map(webhookFrom));
    });
  }

  async getWebhook(id: string): Promise<WebhookRow | undefined> {
    const raw = await this.#one("select * from webhooks where id = $1", [id]);
    return raw && webhookFrom(raw);
  }

  async webhooksOf(owners: readonly string[]): Promise<WebhookRow[]> {
    return (await this.db.query("select * from webhooks where owner = any($1::text[]) order by created_at, id", [owners])).rows.map(webhookFrom);
  }

  /** The enabled webhooks of `owner` that asked for events of `type`. */
  async webhooksFor(owner: string, type: string): Promise<WebhookRow[]> {
    return (await this.db.query("select * from webhooks where owner = $1 and enabled and events ? $2", [owner, type])).rows.map(webhookFrom);
  }

  /**
   * Changes webhook `id`. A new URL is checked by `guard.check` (given its owner's webhooks) under the owner's lock, as a create is.
   * Enabling or pausing it forgets why Islet paused it, except that pausing one paused for its maker (they left, or are no
   * longer an admin) keeps that reason, so only its maker may enable it again.
   */
  async updateWebhook(id: string, change: Partial<Pick<WebhookRow, "url" | "events" | "description" | "enabled">>, guard?: { owner: string; check: (theirs: WebhookRow[]) => void }): Promise<WebhookRow | undefined> {
    if (guard) {
      return this.#withinWebhooksOf(guard.owner, async (tx, theirs) => {
        guard.check(theirs);
        return this.#updateWebhook(tx, id, change);
      });
    }
    return this.#updateWebhook(this.db, id, change);
  }

  async #updateWebhook(db: Pick<Db, "query">, id: string, change: Partial<Pick<WebhookRow, "url" | "events" | "description" | "enabled">>): Promise<WebhookRow | undefined> {
    const { rows } = await db.query<Record<string, unknown>>(
      `update webhooks set url = coalesce($2, url), events = coalesce($3::jsonb, events), description = case when $4::boolean then $5 else description end,
         enabled = coalesce($6, enabled),
         paused_reason = case when $6::boolean is null or (not $6::boolean and paused_reason in ('maker_left', 'maker_not_admin')) then paused_reason end,
         paused_at = case when $6::boolean is null or (not $6::boolean and paused_reason in ('maker_left', 'maker_not_admin')) then paused_at end,
         failed_in_a_row = case when $6::boolean is null then failed_in_a_row else 0 end
       where id = $1 returning *`,
      [id, change.url ?? null, change.events ? jsonb(change.events) : null, "description" in change, change.description ?? null, change.enabled ?? null],
    );
    return rows[0] && webhookFrom(rows[0]);
  }

  /**
   * Pauses `owner`'s webhooks that `createdBy` made, saying why; their ids. Those paused already (by someone, or for
   * failing) get this reason too: it is the one their managers must see before sending there again.
   */
  async pauseWebhooksMadeBy(owner: string, createdBy: string, reason: string, at: string): Promise<string[]> {
    const { rows } = await this.db.query(
      "update webhooks set enabled = false, paused_reason = $3, paused_at = $4 where owner = $1 and created_by = $2 and paused_reason is distinct from $3 returning id",
      [owner, createdBy, reason, at],
    );
    return rows.map((r) => String(r.id));
  }

  /** Pauses webhook `id` if it is enabled, saying why; whether it did. */
  async pauseWebhook(id: string, reason: string, at: string): Promise<boolean> {
    return (await this.db.query("update webhooks set enabled = false, paused_reason = $2, paused_at = $3 where id = $1 and enabled returning id", [id, reason, at])).rows.length > 0;
  }

  /** Counts an event's delivery to webhook `id` as failed (every attempt) or delivered; the failures in a row now. */
  async countWebhookOutcome(id: string, failed: boolean): Promise<number> {
    const raw = await this.#one("update webhooks set failed_in_a_row = case when $2 then failed_in_a_row + 1 else 0 end where id = $1 returning failed_in_a_row", [id, failed]);
    return Number(raw?.failed_in_a_row ?? 0);
  }

  async deleteWebhook(id: string): Promise<boolean> {
    return (await this.db.query("delete from webhooks where id = $1 returning id", [id])).rows.length > 0;
  }

  async webhookSecret(id: string): Promise<string | undefined> {
    const raw = await this.#one("select secret from webhooks where id = $1", [id]);
    return raw && this.#box.decrypt(String(raw.secret));
  }

  /** The secrets that sign webhook `id`'s deliveries at `at`: its own, then the one it replaced while that still signs. */
  async webhookSecrets(id: string, at: string): Promise<string[] | undefined> {
    const raw = await this.#one("select secret, previous_secret, previous_until > $2::timestamptz as previous_signs from webhooks where id = $1", [id, at]);
    if (!raw) return undefined;
    return [this.#box.decrypt(String(raw.secret)), ...(raw.previous_secret && raw.previous_signs ? [this.#box.decrypt(String(raw.previous_secret))] : [])];
  }

  /** Forgets the secrets rotations replaced whose overlap is over at `at`; how many. */
  async forgetRotatedSecrets(at: string): Promise<number> {
    return (await this.db.query("update webhooks set previous_secret = null, previous_until = null where previous_until <= $1 returning id", [at])).rows.length;
  }

  /** A new secret for webhook `id`; the one it replaces keeps signing beside it until `previousUntil`, if given. */
  async setWebhookSecret(id: string, secret: string, previousUntil?: string): Promise<WebhookRow | undefined> {
    const raw = previousUntil
      ? await this.#one("update webhooks set previous_secret = secret, previous_until = $3, secret = $2 where id = $1 returning *", [id, this.#box.encrypt(secret), previousUntil])
      : await this.#one("update webhooks set previous_secret = null, previous_until = null, secret = $2 where id = $1 returning *", [id, this.#box.encrypt(secret)]);
    return raw && webhookFrom(raw);
  }

  async insertDeliveries(rows: readonly Pick<WebhookDeliveryRow, "id" | "webhookId" | "eventId" | "type" | "payload">[], at: string): Promise<void> {
    for (const row of rows) {
      await this.db.query("insert into webhook_deliveries (id, webhook_id, event_id, type, payload, created_at, next_at) values ($1, $2, $3, $4, $5, $6, $6)", [row.id, row.webhookId, row.eventId, row.type, row.payload, at]);
    }
  }

  async deliveriesOf(webhookId: string, limit: number): Promise<WebhookDeliveryRow[]> {
    return (await this.db.query("select * from webhook_deliveries where webhook_id = $1 order by created_at desc, seq desc limit $2", [webhookId, limit])).rows.map(deliveryFrom);
  }

  async getDelivery(webhookId: string, id: string): Promise<WebhookDeliveryRow | undefined> {
    const raw = await this.#one("select * from webhook_deliveries where webhook_id = $1 and id = $2", [webhookId, id]);
    return raw && deliveryFrom(raw);
  }

  /** The newest delivery of each webhook. */
  async lastDeliveries(webhookIds: readonly string[]): Promise<Map<string, WebhookDeliveryRow>> {
    const { rows } = await this.db.query("select distinct on (webhook_id) * from webhook_deliveries where webhook_id = any($1::text[]) order by webhook_id, created_at desc, seq desc", [webhookIds]);
    return new Map(rows.map((r) => [String(r.webhook_id), deliveryFrom(r)]));
  }

  /**
   * Up to `limit` pending deliveries whose time has come, at most one per webhook (its oldest), each held for
   * `holdMs` as it is taken, so a broker that dies mid-attempt leaves it to be tried again then rather than lost or
   * sent twice at once. A webhook with a delivery held (being sent, by any broker) has none taken, so it gets them
   * one at a time and in order. Paused webhooks' deliveries wait, and so do those of the webhooks in `except`. `id`
   * takes that one delivery, paused or not: a test or a redelivery someone asked for.
   */
  async takeDueDeliveries(now: string, limit: number, holdMs: number, options: { id?: string; except?: readonly string[] } = {}): Promise<WebhookDeliveryRow[]> {
    // The state, time and hold are asked again of the row as it is updated: a pass that took it meanwhile has held it.
    const { rows } = await this.db.query(
      `update webhook_deliveries set held_until = $1::timestamptz + make_interval(secs => $3::double precision / 1000)
       where id in (
         select id from (
           select distinct on (d.webhook_id) d.id, d.next_at, d.seq from webhook_deliveries d join webhooks w on w.id = d.webhook_id
           where d.state = 'pending' and d.next_at <= $1::timestamptz and (d.held_until is null or d.held_until <= $1::timestamptz)
             and (w.enabled or $4::text is not null) and ($4::text is null or d.id = $4)
             and not (d.webhook_id = any($5::text[]))
             and ($4::text is not null or not exists (
               select 1 from webhook_deliveries h where h.webhook_id = d.webhook_id and h.state = 'pending' and h.held_until > $1::timestamptz))
           order by d.webhook_id, d.seq
         ) oldest order by next_at, seq limit $2)
         and state = 'pending' and next_at <= $1::timestamptz and (held_until is null or held_until <= $1::timestamptz)
       returning *`,
      [now, limit, holdMs, options.id ?? null, [...(options.except ?? [])]],
    );
    return rows.map(deliveryFrom).sort((a, b) => a.seq - b.seq);
  }

  async recordAttempt(id: string, outcome: { state: WebhookDeliveryRow["state"]; at: string; nextAt: string | undefined; statusCode: number | undefined; error: string | undefined; durationMs: number }): Promise<void> {
    await this.db.query(
      "update webhook_deliveries set state = $2, attempts = attempts + 1, last_at = $3, next_at = $4, held_until = null, status_code = $5, error = $6, duration_ms = $7 where id = $1",
      [id, outcome.state, outcome.at, outcome.nextAt ?? null, outcome.statusCode ?? null, outcome.error ?? null, outcome.durationMs],
    );
  }

  /**
   * Asks for a delivery to be tried again now: a failed one starts over, a pending one goes first. Not one being
   * sent (held by a pass, on any broker): whether it was asked.
   */
  async redeliver(webhookId: string, id: string, now: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "update webhook_deliveries set state = 'pending', attempts = 0, next_at = $3, held_until = null where webhook_id = $1 and id = $2 and state <> 'delivered' and (held_until is null or held_until <= $3::timestamptz) returning id",
      [webhookId, id, now],
    );
    return rows.length > 0;
  }

  /** Lets go of delivery `id`, taken but not sent, so the next pass can take it. */
  async releaseDelivery(id: string): Promise<void> {
    await this.db.query("update webhook_deliveries set held_until = null where id = $1", [id]);
  }

  /** Forgets finished deliveries older than `before`. */
  async pruneDeliveries(before: string): Promise<number> {
    return (await this.db.query("delete from webhook_deliveries where state <> 'pending' and created_at < $1 returning id", [before])).rows.length;
  }

  /** Detaches gateway `id` from every provider attached to it. */
  async detachGateway(id: string): Promise<void> {
    await this.db.query("update providers set settings = settings - 'gateway', updated_at = now() where settings->>'gateway' = $1", [id]);
  }

  /** Detaches `owner`'s providers from the gateways `gatewayOwner` (an org) registered. */
  async detachGatewaysOf(gatewayOwner: string, owner: string): Promise<void> {
    await this.db.query("update providers set settings = settings - 'gateway', updated_at = now() where owner = $2 and settings->>'gateway' in (select id from gateways where owner = $1)", [gatewayOwner, owner]);
  }

  /**
   * Records that each user lost access to each environment (`connect`: its runtimes; `all`: its previews too),
   * for the gateways to act on, and forgets those older than a day (a token lives 15 minutes).
   */
  async addRevocations(items: readonly Revocation[]): Promise<void> {
    if (!items.length) return;
    // Adaptive polling: marked pending in the bucket first, so no idle poll is told "nothing new" while this is
    // saved; a mark S3 refuses throws, and nothing is saved.
    const startedAt = this.onRevoking ? await this.onRevoking() : undefined;
    // One insert at a time (across brokers too), so ids commit in the order they are taken: a gateway reads past
    // an id only once every smaller one is visible (revocationsAfter's cursor). The lock conflicts with any other
    // insert's (an older broker's, mid rolling upgrade), and not with reads.
    await this.db.transaction(async (tx) => {
      await tx.query("lock table revocations in share row exclusive mode");
      await tx.query("insert into revocations (env_id, user_id, scope) select * from unnest($1::text[], $2::text[], $3::text[])", [
        items.map((item) => item.envId),
        items.map((item) => item.user),
        items.map((item) => item.scope),
      ]);
    });
    await this.db.query("delete from revocations where at < now() - interval '1 day'");
    if (this.onRevoked) {
      const top = Number((await this.db.query("select coalesce(max(id), 0) as top from revocations")).rows[0]?.top ?? 0);
      await this.onRevoked(top, startedAt);
    }
  }

  /** Before each insert (adaptive polling's signals: hosted/presence.ts); throws to refuse it. */
  onRevoking: (() => Promise<string>) | undefined;
  /** Told the newest revocation's id after each insert. */
  onRevoked: ((top: number, startedAt?: string) => Promise<void>) | undefined;

  /**
   * One page of revocations, by their id (which only grows, where many made at once share one `at`): those after
   * `after`, or with none, those of the last 16 minutes (all a held token lives); only those of environments on
   * `providers` (`owner/name`) when given. At most `limit`, oldest first. `cursor` is where the next page starts:
   * the last one given when the page is full, else the newest there is (so filtered-out rows are not read again).
   * That is safe only because addRevocations inserts one at a time: an insert in flight holds ids above every
   * committed one, so no id at or below `top` can still appear.
   */
  async revocationsAfter(after: number | undefined, providers: readonly string[] | undefined, limit: number): Promise<{ items: (Revocation & { at: string })[]; cursor: number }> {
    const top = Number((await this.db.query("select coalesce(max(id), 0) as top from revocations")).rows[0]?.top ?? 0);
    const params: unknown[] = [top, limit];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    const from = after === undefined ? "r.at > now() - interval '16 minutes'" : `r.id > ${p(after)}`;
    const onProviders = providers ? `join environments e on e.env_id = r.env_id and e.provider_scope = 'user' and e.provider_owner || '/' || e.provider = any(${p([...providers])}::text[])` : "";
    const { rows } = await this.db.query(
      `select r.id, r.env_id, r.user_id, r.scope, r.at from revocations r ${onProviders} where ${from} and r.id <= $1 order by r.id limit $2`,
      params,
    );
    const items = rows.map((r) => ({ envId: String(r.env_id), user: String(r.user_id), scope: r.scope as Revocation["scope"], at: iso(r.at) }));
    return { items, cursor: rows.length === limit ? Number(rows.at(-1)!.id) : top };
  }

  /**
   * Environments `users` may reach through org `slug`: its own, those shared with it, and those shared with them
   * directly (which, where shares stay within orgs, count only while they are in one with the owner).
   */
  async envsReachedThrough(slug: string, users: readonly string[]): Promise<string[]> {
    const { rows } = await this.db.query(
      `select env_id from environments where owner = $1 and state <> 'deleted'
       union select env_id from shares where kind = 'org' and subject = $2
       union select env_id from shares where kind = 'user' and subject = any($3::text[])`,
      [`org:${slug}`, slug, [...users]],
    );
    return rows.map((r) => String(r.env_id));
  }

  /** For each live environment `owners` own, the people it is shared with directly. */
  async usersSharedWithEnvsOf(owners: readonly string[]): Promise<Map<string, string[]>> {
    const { rows } = await this.db.query(
      `select s.env_id, s.subject from shares s join environments e on e.env_id = s.env_id
        where s.kind = 'user' and e.owner = any($1::text[]) and e.state <> 'deleted' order by s.env_id, s.subject`,
      [[...owners]],
    );
    const shared = new Map<string, string[]>();
    for (const r of rows) shared.set(String(r.env_id), [...(shared.get(String(r.env_id)) ?? []), String(r.subject)]);
    return shared;
  }

  /** The live environments `owners` own that are shared with org `slug`. */
  async envsSharedWithOrgBy(slug: string, owners: readonly string[]): Promise<string[]> {
    const { rows } = await this.db.query(
      `select s.env_id from shares s join environments e on e.env_id = s.env_id
        where s.kind = 'org' and s.subject = $1 and e.owner = any($2::text[]) and e.state <> 'deleted' order by s.env_id`,
      [slug, [...owners]],
    );
    return rows.map((r) => String(r.env_id));
  }

  /** `owner/name` of the user providers attached to gateway `id`. */
  async providersOnGateway(id: string): Promise<string[]> {
    return (await this.db.query("select owner, name from providers where settings->>'gateway' = $1 order by owner, name", [id])).rows.map((r) => `${String(r.owner)}/${String(r.name)}`);
  }

  // Retention and the audit table

  async getRetention(owner: string): Promise<Partial<Record<RetentionKind, number>> | undefined> {
    const raw = await this.#one("select settings from retention where owner = $1", [owner]);
    return raw ? (raw.settings as Partial<Record<RetentionKind, number>>) : undefined;
  }

  async putRetention(owner: string, settings: Partial<Record<RetentionKind, number>>, by: string): Promise<void> {
    await this.db.query(
      "insert into retention (owner, settings, updated_by) values ($1, $2, $3) on conflict (owner) do update set settings = excluded.settings, updated_by = excluded.updated_by, updated_at = now()",
      [owner, jsonb(settings), by],
    );
  }

  /** One audit entry, owned by the owner of the environment it is about, else by the owner it names (an org), else by whoever acted. */
  async insertAudit(entry: { ts: string; user: string; envId: string | null; owner?: string }, json: unknown): Promise<void> {
    await this.db.query("insert into audit_entries (ts, owner, env_id, entry) values ($1, coalesce((select owner from environments where env_id = $2), $3), $2, $4)", [entry.ts, entry.envId, entry.owner ?? entry.user, jsonb(json)]);
  }

  /** The owner's audit entries, newest first. */
  async auditOf(owner: string, limit: number): Promise<unknown[]> {
    return (await this.db.query("select entry from audit_entries where owner = $1 order by ts desc, id desc limit $2", [owner, limit])).rows.map((r) => r.entry);
  }

  /** Forgets audit entries older than their owner keeps them. */
  async pruneAudit(now: string, rule: RetentionRule): Promise<number> {
    const params: unknown[] = [now];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    return (await this.db.query(`delete from audit_entries a where ts < $1::timestamptz - ${keptFor(p, "a.owner", "auditDays", rule)} returning id`, params)).rows.length;
  }

  /** Live environment counts per provider for one owner, keyed `scope/providerOwner/name`. */
  async envCountsByProvider(owner: string): Promise<Map<string, number>> {
    const { rows } = await this.db.query<{ provider_scope: string; provider_owner: string; provider: string; n: string | number }>(
      "select provider_scope, provider_owner, provider, count(*) as n from environments where owner = $1 and state <> 'deleted' group by 1, 2, 3",
      [owner],
    );
    return new Map(rows.map((r) => [`${r.provider_scope}/${r.provider_owner}/${r.provider}`, Number(r.n)]));
  }

  async liveEnvsOnUserProvider(owner: string, name: string): Promise<number> {
    const raw = await this.#one(
      "select count(*) as n from environments where provider_scope = 'user' and provider_owner = $1 and provider = $2 and state <> 'deleted'",
      [owner, name],
    );
    return Number(raw?.n ?? 0);
  }

  async setState(envId: string, state: State): Promise<void> {
    await this.#updateEnv(envId, "update environments set state = $2 where env_id = $1", [envId, state]);
  }

  /** A move (next.md section 19): the environment is now on this provider, with this spec (a region override). */
  async setProvider(envId: string, provider: { scope: ProviderScope; owner: string; name: string }, spec: ResolvedSpec, hash: string): Promise<void> {
    await this.#updateEnv(
      envId,
      "update environments set provider_scope = $2, provider_owner = $3, provider = $4, spec = $5, spec_hash = $6, generation = generation + 1 where env_id = $1",
      [envId, provider.scope, provider.owner, provider.name, jsonb(spec), hash],
    );
  }

  async setUseRepoConfig(envId: string, use: boolean): Promise<void> {
    await this.#updateEnv(envId, "update environments set use_repo_config = $2 where env_id = $1", [envId, use]);
  }

  /** A move's record (MoveRecord), written before each step; undefined once it is done. */
  async setMove(envId: string, move: MoveRecord | undefined): Promise<void> {
    await this.#updateEnv(envId, "update environments set move = $2 where env_id = $1", [envId, move === undefined ? null : jsonb(move)]);
  }

  /** Environments with a move record: a move whose broker died, or a moved one's source still to delete. */
  async moving(): Promise<EnvRow[]> {
    return (await this.db.query("select * from environments where move is not null and move->>'phase' <> 'abandoned' order by env_id")).rows.map(envFrom);
  }

  /** The level an environment paused at, and when the reaper next looks at it; undefined clears both (a resume). */
  async setPause(envId: string, pause: PauseRecord | undefined, escalateAt: string | undefined): Promise<void> {
    await this.#updateEnv(envId, "update environments set pause = $2, escalate_at = $3 where env_id = $1", [envId, pause === undefined ? null : jsonb(pause), escalateAt ?? null]);
  }

  /**
   * Write an archive's next step only while it is still that archive (same deadline) and nothing resumed
   * the environment: a compare-and-set, so a resume landing between a check and this write wins. `state`
   * also sets the row's state. False when the archive is no longer there to write.
   */
  /**
   * The lifecycle lease (next.md section 5): every change to an environment's lifecycle (pause, resume, an
   * archive step, escalation, ttl, recovery, delete, recreate) holds it, so they never interleave. Taken in
   * one conditional update, only while free or expired, by `token` for `ms`; the row as it is now comes back,
   * for the holder to decide from. Times are the database's (`now()`), never one broker's clock against
   * another's; `at` stands in for it where a test drives the clock.
   */
  async acquireLease(envId: string, token: string, ms: number, at?: string): Promise<EnvRow | undefined> {
    const now = at ? "$4::timestamptz" : "now()";
    const raw = await this.#one(
      `update environments set lease_token = $2, lease_until = ${now} + make_interval(secs => $3::double precision / 1000)
       where env_id = $1 and (lease_until is null or lease_until <= ${now}) returning *`,
      [envId, token, ms, ...(at ? [at] : [])],
    );
    return raw && envFrom(raw);
  }

  /** The holder keeps its lease another `ms`; false when it is not the holder any more (it expired and was taken). */
  async renewLease(envId: string, token: string, ms: number, at?: string): Promise<boolean> {
    const now = at ? "$4::timestamptz" : "now()";
    const result = await this.db.query(
      `update environments set lease_until = ${now} + make_interval(secs => $3::double precision / 1000)
       where env_id = $1 and lease_token = $2 returning env_id`,
      [envId, token, ms, ...(at ? [at] : [])],
    );
    return result.rows.length > 0;
  }

  /** The holder lets go; a holder whose lease was taken over lets go of nothing. */
  async releaseLease(envId: string, token: string): Promise<void> {
    await this.db.query("update environments set lease_token = null, lease_until = null where env_id = $1 and lease_token = $2", [envId, token]);
  }

  /** Who holds the lease now, if anyone (tests). */
  async leaseHolder(envId: string): Promise<string | undefined> {
    const raw = await this.#one("select lease_token from environments where env_id = $1", [envId]);
    return str(raw?.lease_token);
  }

  /** Paused environments whose next pause step, or archive, is due. */
  async escalationCandidates(now: string): Promise<EnvRow[]> {
    return (await this.db.query("select * from environments where state <> 'deleted' and escalate_at <= $1 order by env_id", [now])).rows.map(envFrom);
  }

  async setDesired(envId: string, desired: DesiredState): Promise<void> {
    // A user's (or the reaper's) lifecycle change starts afresh: a drift check left from before goes, with its backoff.
    await this.#updateEnv(envId, "update environments set desired_state = $2, drift_check_at = null, drift_failures = 0 where env_id = $1", [envId, desired]);
  }

  /** A create or start is waiting for the environment to be ready. */
  async awaitReady(envId: string, start: ReadyWait["start"], since: string): Promise<void> {
    await this.#updateEnv(envId, "update environments set ready_wait = $2 where env_id = $1", [envId, jsonb({ since, start })]);
  }

  /** Forget waits that began before `before` (the reaper). */
  async expireReadyWaits(before: string): Promise<void> {
    await this.db.query("update environments set ready_wait = null where ready_wait is not null and ready_wait->>'since' < $1", [before]);
  }

  /** The wait, cleared in the same statement, so of several replicas only one gets it. */
  async takeReadyWait(envId: string): Promise<ReadyWait | undefined> {
    const raw = await this.#one("with old as (select ready_wait from environments where env_id = $1 and ready_wait is not null for update) update environments e set ready_wait = null from old where e.env_id = $1 returning old.ready_wait as wait", [envId]);
    return (raw?.wait ?? undefined) as ReadyWait | undefined;
  }

  async setRecovery(envId: string, recovery: RecoveryRecord | undefined): Promise<void> {
    await this.#updateEnv(envId, "update environments set recovery = $2 where env_id = $1", [envId, recovery === undefined ? null : jsonb(recovery)]);
  }

  async touch(envIds: readonly string[], at: string): Promise<void> {
    if (envIds.length === 0) return;
    await this.db.query(
      `update environments set last_active_at = $2, idle_at = $2::timestamptz + make_interval(secs => idle_seconds), ttl_at = $2::timestamptz + make_interval(secs => ttl_seconds)
       where env_id = any($1::text[]) and last_active_at < $2`,
      [[...envIds], at],
    );
  }

  // Users, sessions and API tokens

  /** HMAC with the deployment's key (CSRF tokens). */
  /** Runs `fn` while no other broker on this database runs one with the same `key` (Db.lock); in-process, as it is. */
  async exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.db.lock ? this.db.lock(`islet.${key}`, fn) : fn();
  }

  /** `value` encrypted with the broker's key, URL-safe: what the caller may hold without reading (a page cursor). */
  seal(value: string): string {
    return Buffer.from(this.#box.encrypt(value), "base64").toString("base64url");
  }

  /** What seal() sealed; undefined for anything else. */
  unseal(sealed: string): string | undefined {
    try {
      return this.#box.decrypt(Buffer.from(sealed, "base64url").toString("base64"));
    } catch {
      return undefined;
    }
  }

  mac(value: string): string {
    return this.#box.mac(value);
  }

  /** Without `emailVerified`, an unchanged email keeps its verification and a changed one has none. */
  async upsertUser(user: UserRow & { source: UserSource }, login: boolean): Promise<void> {
    await this.db.query(
      `insert into users (id, name, email, admin, source, last_login_at, email_verified) values ($1, $2, $3, $4, $5, case when $6 then now() end, coalesce($7, false))
       on conflict (id) do update set name = excluded.name, email = excluded.email, admin = excluded.admin, source = excluded.source,
         last_login_at = case when $6 then now() else users.last_login_at end,
         email_verified = coalesce($7, users.email_verified and users.email is not distinct from excluded.email)`,
      [user.id, user.name ?? null, user.email ?? null, user.admin, user.source, login, user.emailVerified ?? null],
    );
  }

  async createSession(tokenHash: string, userId: string, expiresAt: string): Promise<void> {
    await this.db.query("insert into sessions (token_hash, user_id, expires_at) values ($1, $2, $3)", [tokenHash, userId, expiresAt]);
  }

  async sessionUser(tokenHash: string, now: string): Promise<(UserRow & { sessionExpiresAt: string }) | undefined> {
    const raw = await this.#one("select u.*, s.expires_at as session_expires_at from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > $2", [tokenHash, now]);
    return raw && { ...userFrom(raw), sessionExpiresAt: iso(raw.session_expires_at) };
  }

  async getUser(id: string): Promise<UserRow | undefined> {
    const raw = await this.#one("select * from users where id = $1", [id]);
    return raw && userFrom(raw);
  }

  /** A new user, if nobody has the id yet: false when someone does (a concurrent first sign-in took it). */
  async insertUser(user: UserRow & { source: UserSource }): Promise<boolean> {
    const { rows } = await this.db.query(
      "insert into users (id, name, email, admin, source, last_login_at, email_verified) values ($1, $2, $3, $4, $5, now(), $6) on conflict (id) do nothing returning id",
      [user.id, user.name ?? null, user.email ?? null, user.admin, user.source, user.emailVerified ?? false],
    );
    return rows.length > 0;
  }

  /** Deletes a user that no identity has (one claimed by a sign-in that lost a race for its identity). */
  async deleteUnusedUser(id: string): Promise<void> {
    await this.db.query("delete from users where id = $1 and not exists (select 1 from identities where user_id = $1)", [id]);
  }

  /** Users with this email, verified, compared without case. */
  async usersByEmail(email: string): Promise<UserRow[]> {
    return (await this.db.query("select * from users where lower(email) = lower($1) and email_verified", [email])).rows.map(userFrom);
  }

  /** The user an identity at a sign-in provider belongs to, marking it signed in. */
  async identityUser(providerId: string, subject: string): Promise<string | undefined> {
    const raw = await this.#one("update identities set last_login_at = now() where provider_id = $1 and subject = $2 returning user_id", [providerId, subject]);
    return str(raw?.user_id);
  }

  /** False when the identity already belongs to someone (a concurrent first sign-in). */
  async insertIdentity(providerId: string, subject: string, userId: string): Promise<boolean> {
    const { rows } = await this.db.query("insert into identities (provider_id, subject, user_id, last_login_at) values ($1, $2, $3, now()) on conflict do nothing returning user_id", [providerId, subject, userId]);
    return rows.length > 0;
  }

  async passwordHash(userId: string): Promise<string | undefined> {
    return str((await this.#one("select hash from passwords where user_id = $1", [userId]))?.hash);
  }

  async setPasswordHash(userId: string, hash: string): Promise<void> {
    await this.db.query("insert into passwords (user_id, hash) values ($1, $2) on conflict (user_id) do update set hash = excluded.hash, updated_at = now()", [userId, hash]);
  }

  /** Every session of a user (a password change ends the others). */
  async deleteSessionsOf(userId: string, except?: string): Promise<void> {
    await this.db.query("delete from sessions where user_id = $1 and token_hash <> $2", [userId, except ?? ""]);
  }

  async insertInvite(tokenHash: string, invite: InviteRow): Promise<void> {
    await this.db.query("insert into invites (token_hash, user_id, name, email, admin, created_by, expires_at, keep_tokens, reset) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
      tokenHash, invite.userId, invite.name ?? null, invite.email ?? null, invite.admin, invite.createdBy, invite.expiresAt, invite.keepTokens ?? false, invite.reset ?? false,
    ]);
  }

  /** Whether an invite for `userId` is still valid: its id is spoken for until it is used or expires. */
  async invitePending(userId: string, now: string): Promise<boolean> {
    return !!(await this.#one("select 1 from invites where user_id = $1 and expires_at > $2 limit 1", [userId, now]));
  }

  /** The sign-in providers a user has identities at. */
  async identityProvidersOf(userId: string): Promise<string[]> {
    return (await this.db.query<{ provider_id: string }>("select distinct provider_id from identities where user_id = $1 order by provider_id", [userId])).rows.map((row) => row.provider_id);
  }

  /** The invite, if it is still valid, without using it. */
  async peekInvite(tokenHash: string, now: string): Promise<InviteRow | undefined> {
    const raw = await this.#one("select * from invites where token_hash = $1 and expires_at > $2", [tokenHash, now]);
    return raw && { userId: String(raw.user_id), name: str(raw.name), email: str(raw.email), admin: raw.admin === true, createdBy: String(raw.created_by), expiresAt: iso(raw.expires_at), reset: raw.reset === true };
  }

  /** The invite, deleted in the same statement: one use. */
  async takeInvite(tokenHash: string, now: string): Promise<InviteRow | undefined> {
    const raw = await this.#one("delete from invites where token_hash = $1 returning *", [tokenHash]);
    if (!raw || iso(raw.expires_at) <= now) return undefined;
    return { userId: String(raw.user_id), name: str(raw.name), email: str(raw.email), admin: raw.admin === true, createdBy: String(raw.created_by), expiresAt: iso(raw.expires_at), keepTokens: raw.keep_tokens === true, reset: raw.reset === true };
  }

  async insertOidcFlow(stateHash: string, flow: OidcFlowRow): Promise<void> {
    await this.db.query(
      "insert into oidc_flows (state_hash, provider_id, nonce, verifier, browser_hash, return_to, remember, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [stateHash, flow.providerId, this.#box.encrypt(flow.nonce), this.#box.encrypt(flow.verifier), flow.browserHash, flow.returnTo, flow.remember, flow.expiresAt],
    );
  }

  /** The sign-in in progress for this state, deleted in the same statement: a state works once. */
  async takeOidcFlow(stateHash: string, now: string): Promise<OidcFlowRow | undefined> {
    const raw = await this.#one("delete from oidc_flows where state_hash = $1 returning *", [stateHash]);
    if (!raw || iso(raw.expires_at) <= now) return undefined;
    return {
      providerId: String(raw.provider_id),
      nonce: this.#box.decrypt(String(raw.nonce)),
      verifier: this.#box.decrypt(String(raw.verifier)),
      browserHash: String(raw.browser_hash),
      returnTo: String(raw.return_to),
      remember: raw.remember === true,
      expiresAt: iso(raw.expires_at),
    };
  }

  async deleteExpiredSignIns(now: string): Promise<void> {
    await this.db.query("delete from oidc_flows where expires_at <= $1", [now]);
    await this.db.query("delete from invites where expires_at <= $1", [now]);
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.db.query("delete from sessions where token_hash = $1", [tokenHash]);
  }

  async deleteExpiredSessions(now: string): Promise<void> {
    await this.db.query("delete from sessions where expires_at <= $1", [now]);
  }

  async insertApiToken(token: Omit<ApiTokenRow, "lastUsedAt" | "createdAt">, tokenHash: string): Promise<ApiTokenRow> {
    const raw = await unique(`you already have a token named ${token.name}`, () =>
      this.#one("insert into api_tokens (id, user_id, name, token_hash, expires_at, scopes, limits) values ($1, $2, $3, $4, $5, $6, $7) returning *", [
        token.id,
        token.userId,
        token.name,
        tokenHash,
        token.expiresAt ?? null,
        jsonb(token.scopes),
        token.limits ? jsonb(token.limits) : null,
      ]),
    );
    return tokenFrom(raw!);
  }

  async listApiTokens(userId: string): Promise<ApiTokenRow[]> {
    return (await this.db.query("select * from api_tokens where user_id = $1 order by created_at, id", [userId])).rows.map(tokenFrom);
  }

  /** Revokes every API token of the user; how many there were. */
  async deleteApiTokensOf(userId: string): Promise<number> {
    return (await this.db.query("delete from api_tokens where user_id = $1 returning id", [userId])).rows.length;
  }

  async deleteApiToken(userId: string, id: string): Promise<boolean> {
    return (await this.db.query("delete from api_tokens where user_id = $1 and id = $2 returning id", [userId, id])).rows.length > 0;
  }

  async apiTokenUser(tokenHash: string, now: string): Promise<{ token: ApiTokenRow; user: UserRow } | undefined> {
    const raw = await this.#one(
      `select t.*, u.name as user_name, u.email as user_email, u.admin as user_admin from api_tokens t join users u on u.id = t.user_id
       where t.token_hash = $1 and (t.expires_at is null or t.expires_at > $2)`,
      [tokenHash, now],
    );
    if (!raw) return undefined;
    const token = tokenFrom(raw);
    return { token, user: userFrom({ id: token.userId, name: raw.user_name, email: raw.user_email, admin: raw.user_admin }) };
  }

  /**
   * One more sign-in try for `key`, counted before it is checked, and the count with this one; a window that
   * ended before `since` starts again at `at`. One statement, so concurrent tries each see their own count.
   */
  async loginAttempt(key: string, at: string, since: string): Promise<{ count: number; since: string }> {
    const { rows } = await this.db.query(
      `insert into login_failures (key_hash, count, since) values ($1, 1, $2)
       on conflict (key_hash) do update set
         count = case when login_failures.since <= $3 then 1 else login_failures.count + 1 end,
         since = case when login_failures.since <= $3 then $2::timestamptz else login_failures.since end
       returning count, since`,
      [key, at, since],
    );
    return { count: Number(rows[0]!.count), since: iso(rows[0]!.since) };
  }

  /** Gives back a try counted by loginAttempt that was never checked. */
  async releaseLoginAttempt(keys: string[]): Promise<void> {
    await this.db.query("update login_failures set count = greatest(count - 1, 0) where key_hash = any($1::text[])", [keys]);
  }

  async clearLoginFailures(keys: string[]): Promise<void> {
    await this.db.query("delete from login_failures where key_hash = any($1::text[])", [keys]);
  }

  async pruneLoginFailures(since: string): Promise<void> {
    await this.db.query("delete from login_failures where since <= $1", [since]);
  }

  // Orgs

  async insertOrg(org: { id: string; slug: string; name: string; createdBy: string }): Promise<boolean> {
    const { rows } = await this.db.query("insert into orgs (id, slug, name, created_by) values ($1, $2, $3, $4) on conflict do nothing returning id", [org.id, org.slug, org.name, org.createdBy]);
    return rows.length > 0;
  }

  /** The org with `slug`, or its tombstone (`deleted`: its slug still taken, nothing else of it there). */
  async orgBySlug(slug: string): Promise<{ id: string; slug: string; name: string; createdAt: string; deleted: boolean } | undefined> {
    const raw = await this.#one("select * from orgs where slug = $1", [slug]);
    return raw && { id: String(raw.id), slug: String(raw.slug), name: String(raw.name), createdAt: iso(raw.created_at), deleted: raw.deleted_at !== null && raw.deleted_at !== undefined };
  }

  async renameOrg(id: string, name: string): Promise<void> {
    await this.db.query("update orgs set name = $2 where id = $1", [id, name]);
  }

  /**
   * Deletes the org: its members, its shares with others, every share on its environments (deleted ones,
   * which can come back), its retention choice, its gateways (detached from what they served) and its webhooks. The row
   * stays as a tombstone, its slug taken, until `purgeOrgTombstones` finds nothing kept under it.
   */
  async deleteOrg(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const raw = (await tx.query("update orgs set deleted_at = now() where id = $1 and deleted_at is null returning slug", [id])).rows[0];
      if (!raw) return;
      const owner = `org:${String(raw.slug)}`;
      await tx.query("delete from org_members where org_id = $1", [id]);
      await tx.query("delete from shares where kind = 'org' and subject = $1", [String(raw.slug)]);
      await tx.query("delete from shares s using environments e where s.env_id = e.env_id and e.owner = $1", [owner]);
      await tx.query("delete from retention where owner = $1", [owner]);
      await tx.query("update providers set settings = settings - 'gateway', updated_at = now() where settings->>'gateway' in (select id from gateways where owner = $1)", [owner]);
      await tx.query("delete from gateways where owner = $1", [owner]);
      await tx.query("delete from webhooks where owner = $1", [owner]);
    });
  }

  /** Forgets deleted orgs nothing is kept under any more (environments, snapshots, audit entries), freeing their slugs. */
  async purgeOrgTombstones(): Promise<number> {
    const { rows } = await this.db.query(
      `delete from orgs o where o.deleted_at is not null
         and not exists (select 1 from environments e where e.owner = 'org:' || o.slug)
         and not exists (select 1 from snapshots s where s.owner = 'org:' || o.slug)
         and not exists (select 1 from audit_entries a where a.owner = 'org:' || o.slug)
       returning slug`,
    );
    return rows.length;
  }

  /** The orgs `user` is in, with their role in each. */
  async orgsOf(user: string): Promise<{ slug: string; name: string; role: "owner" | "admin" | "member"; createdAt: string }[]> {
    const { rows } = await this.db.query("select o.slug, o.name, o.created_at, m.role from org_members m join orgs o on o.id = m.org_id where m.user_id = $1 order by o.slug", [user]);
    return rows.map((r) => ({ slug: String(r.slug), name: String(r.name), role: r.role as "owner" | "admin" | "member", createdAt: iso(r.created_at) }));
  }

  async membershipsOf(user: string): Promise<Map<string, "owner" | "admin" | "member">> {
    return new Map((await this.orgsOf(user)).map((org) => [org.slug, org.role]));
  }

  async orgMembers(orgId: string): Promise<{ user: string; name?: string; role: "owner" | "admin" | "member"; joinedAt: string }[]> {
    const { rows } = await this.db.query("select m.user_id, m.role, m.joined_at, u.name from org_members m left join users u on u.id = m.user_id where m.org_id = $1 order by m.user_id", [orgId]);
    return rows.map((r) => ({ user: String(r.user_id), ...(r.name ? { name: String(r.name) } : {}), role: r.role as "owner" | "admin" | "member", joinedAt: iso(r.joined_at) }));
  }

  async putOrgMember(orgId: string, user: string, role: "owner" | "admin" | "member"): Promise<void> {
    await this.db.query("insert into org_members (org_id, user_id, role) values ($1, $2, $3) on conflict (org_id, user_id) do update set role = excluded.role", [orgId, user, role]);
  }

  /** Removes the member, and the shares made with them on the org's environments: leaving ends them all. */
  async removeOrgMember(orgId: string, user: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const raw = (await tx.query("delete from org_members where org_id = $1 and user_id = $2 returning (select slug from orgs where id = $1) as slug", [orgId, user])).rows[0];
      if (!raw?.slug) return;
      await tx.query("delete from shares s using environments e where s.env_id = e.env_id and e.owner = $1 and s.kind = 'user' and s.subject = $2", [`org:${String(raw.slug)}`, user]);
    });
  }

  /** The live environments `member` made in the org `owner` is. */
  async envsMadeBy(owner: string, member: string): Promise<EnvRow[]> {
    return (await this.db.query("select * from environments where owner = $1 and created_by = $2 and state <> 'deleted' order by env_id", [owner, member])).rows.map(envFrom);
  }

  async setOffboarding(envId: string, offboarding: Offboarding | undefined, createdBy?: string): Promise<void> {
    await this.db.query(`update environments set offboarding = $2${createdBy ? ", created_by = $3" : ""} where env_id = $1`, [envId, offboarding ? jsonb(offboarding) : null, ...(createdBy ? [createdBy] : [])]);
  }

  /** Environments whose offboarding has a step due. */
  async offboardingDue(now: string, limit: number): Promise<EnvRow[]> {
    return (await this.db.query("select * from environments where offboarding is not null and state <> 'deleted' and offboarding->>'next' <= $1 order by env_id limit $2", [now, limit])).rows.map(envFrom);
  }

  // Shares

  async listShares(envId: string): Promise<ShareRow[]> {
    return (await this.db.query("select * from shares where env_id = $1 order by created_at, kind, subject", [envId])).rows.map(shareFrom);
  }

  /** A share with `kind`/`subject` at `role`; sharing again changes the role. */
  async putShare(row: Omit<ShareRow, "createdAt">): Promise<void> {
    await this.db.query(
      `insert into shares (env_id, kind, subject, role, granted_by) values ($1, $2, $3, $4, $5)
       on conflict (env_id, kind, subject) do update set role = excluded.role, granted_by = excluded.granted_by`,
      [row.envId, row.kind, row.subject, row.role, row.grantedBy],
    );
  }

  async deleteShare(envId: string, kind: ShareRow["kind"], subject: string): Promise<boolean> {
    return (await this.db.query("delete from shares where env_id = $1 and kind = $2 and subject = $3 returning env_id", [envId, kind, subject])).rows.length > 0;
  }

  /** The roles shares give `user` (directly, or through the orgs named) on each of these environments. */
  async shareRoles(envIds: readonly string[], user: string, orgs: readonly string[] = []): Promise<Map<string, ShareRow["role"][]>> {
    if (!envIds.length) return new Map();
    const { rows } = await this.db.query(
      "select env_id, role from shares where env_id = any($1::text[]) and ((kind = 'user' and subject = $2) or (kind = 'org' and subject = any($3::text[])))",
      [[...envIds], user, [...orgs]],
    );
    const out = new Map<string, ShareRow["role"][]>();
    for (const r of rows) out.set(String(r.env_id), [...(out.get(String(r.env_id)) ?? []), r.role as ShareRow["role"]]);
    return out;
  }

  /** A user row for someone who authenticates without one (a static token), so they can be shared with. */
  async ensureUser(user: UserRow & { source: UserSource }): Promise<void> {
    await this.db.query("insert into users (id, name, email, admin, source) values ($1, $2, $3, $4, $5) on conflict do nothing", [user.id, user.name ?? null, user.email ?? null, user.admin, user.source]);
  }

  async touchApiToken(id: string, at: string): Promise<void> {
    await this.db.query("update api_tokens set last_used_at = $2 where id = $1", [id, at]);
  }

  // Overrides and credentials

  async getOverrides(user: string): Promise<Spec | undefined> {
    return (await this.#one("select spec from overrides where user_id = $1", [user]))?.spec as Spec | undefined;
  }

  async setOverrides(user: string, spec: Spec | undefined): Promise<void> {
    if (spec === undefined) await this.db.query("delete from overrides where user_id = $1", [user]);
    else {
      await this.db.query(
        "insert into overrides (user_id, spec) values ($1, $2) on conflict (user_id) do update set spec = excluded.spec, updated_at = now()",
        [user, jsonb(spec)],
      );
    }
  }

  async credentialNames(user: string): Promise<string[]> {
    return (await this.db.query<{ name: string }>("select name from credentials where user_id = $1 order by name", [user])).rows.map((r) => r.name);
  }

  async getCredential(user: string, name: string): Promise<string | undefined> {
    const raw = await this.#one("select value from credentials where user_id = $1 and name = $2", [user, name]);
    return raw && this.#box.decrypt(String(raw.value));
  }

  async setCredential(user: string, name: string, value: string | undefined): Promise<void> {
    if (value === undefined) await this.db.query("delete from credentials where user_id = $1 and name = $2", [user, name]);
    else {
      await this.db.query(
        "insert into credentials (user_id, name, value) values ($1, $2, $3) on conflict (user_id, name) do update set value = excluded.value, updated_at = now()",
        [user, name, this.#box.encrypt(value)],
      );
    }
  }

  // User-defined providers

  #providerFrom = (r: Raw): ProviderRow => ({
    owner: String(r.owner),
    name: String(r.name),
    kind: r.kind as ProviderRow["kind"],
    description: str(r.description),
    settings: r.settings as ProviderSettingsRow,
    auth: JSON.parse(this.#box.decrypt(String(r.auth))) as ProviderAuthRow,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    lastTest: (r.last_test ?? undefined) as ProviderTestResult | undefined,
  });

  async listProviders(owner: string): Promise<ProviderRow[]> {
    return (await this.db.query("select * from providers where owner = $1 order by name", [owner])).rows.map(this.#providerFrom);
  }

  async getProvider(owner: string, name: string): Promise<ProviderRow | undefined> {
    const raw = await this.#one("select * from providers where owner = $1 and name = $2", [owner, name]);
    return raw && this.#providerFrom(raw);
  }

  async insertProvider(row: Pick<ProviderRow, "owner" | "name" | "kind" | "description" | "settings" | "auth">): Promise<ProviderRow> {
    const raw = await unique(`you already have a provider named ${row.name}`, () =>
      this.#one(
        "insert into providers (owner, name, kind, description, settings, auth_method, auth) values ($1, $2, $3, $4, $5, $6, $7) returning *",
        [row.owner, row.name, row.kind, row.description ?? null, jsonb(row.settings), row.auth.method ?? "none", this.#box.encrypt(JSON.stringify(row.auth))],
      ),
    );
    return this.#providerFrom(raw!);
  }

  /** Clears the last test result: it described the old settings. */
  async updateProvider(row: Pick<ProviderRow, "owner" | "name" | "kind" | "description" | "settings" | "auth">): Promise<ProviderRow | undefined> {
    const raw = await this.#one(
      `update providers set kind = $3, description = $4, settings = $5, auth_method = $6, auth = $7, last_test = null, updated_at = now()
       where owner = $1 and name = $2 returning *`,
      [row.owner, row.name, row.kind, row.description ?? null, jsonb(row.settings), row.auth.method ?? "none", this.#box.encrypt(JSON.stringify(row.auth))],
    );
    return raw && this.#providerFrom(raw);
  }

  async deleteProvider(owner: string, name: string): Promise<boolean> {
    return (await this.db.query("delete from providers where owner = $1 and name = $2 returning name", [owner, name])).rows.length > 0;
  }

  async setProviderTest(owner: string, name: string, result: ProviderTestResult): Promise<void> {
    await this.db.query("update providers set last_test = $3 where owner = $1 and name = $2", [owner, name, jsonb(result)]);
  }

  // Templates

  async listTemplates(owner: string): Promise<TemplateRow[]> {
    return (await this.db.query("select * from templates where owner = $1 order by name", [owner])).rows.map(templateFrom);
  }

  async getTemplate(owner: string, name: string): Promise<TemplateRow | undefined> {
    const raw = await this.#one("select * from templates where owner = $1 and name = $2", [owner, name]);
    return raw && templateFrom(raw);
  }

  async insertTemplate(row: Pick<TemplateRow, "owner" | "name" | "description" | "source" | "visibility" | "tags">): Promise<TemplateRow> {
    const raw = await unique(`you already have a template named ${row.name}`, () =>
      this.#one("insert into templates (owner, name, description, source, visibility, tags) values ($1, $2, $3, $4, $5, $6) returning *", [
        row.owner,
        row.name,
        row.description ?? null,
        row.source,
        row.visibility,
        jsonb(row.tags),
      ]),
    );
    return templateFrom(raw!);
  }

  async updateTemplate(row: Pick<TemplateRow, "owner" | "name" | "description" | "source" | "visibility" | "tags">): Promise<TemplateRow | undefined> {
    const raw = await this.#one(
      "update templates set description = $3, source = $4, visibility = $5, tags = $6, updated_at = now() where owner = $1 and name = $2 returning *",
      [row.owner, row.name, row.description ?? null, row.source, row.visibility, jsonb(row.tags)],
    );
    return raw && templateFrom(raw);
  }

  async deleteTemplate(owner: string, name: string): Promise<boolean> {
    return (await this.db.query("delete from templates where owner = $1 and name = $2 returning name", [owner, name])).rows.length > 0;
  }

  async countTemplateUse(owner: string, name: string): Promise<void> {
    await this.db.query("update templates set uses = uses + 1 where owner = $1 and name = $2", [owner, name]);
  }

  async catalog(query: CatalogFilter): Promise<TemplateRow[]> {
    const where = ["visibility = 'public'"];
    const params: unknown[] = [];
    if (query.q) {
      params.push(`%${query.q.replace(/[\\%_]/g, "\\$&")}%`);
      where.push(`(name ilike $${params.length} or description ilike $${params.length} or owner ilike $${params.length})`);
    }
    if (query.tag) {
      params.push(jsonb([query.tag]));
      where.push(`tags @> $${params.length}::jsonb`);
    }
    const order = query.sort === "newest" ? "created_at desc, owner, name" : "uses desc, updated_at desc, owner, name";
    params.push(query.limit, query.offset);
    const sql = `select * from templates where ${where.join(" and ")} order by ${order} limit $${params.length - 1} offset $${params.length}`;
    return (await this.db.query(sql, params)).rows.map(templateFrom);
  }

  // Images

  async listImages(owner: string): Promise<ImageRow[]> {
    return (await this.db.query("select * from images where owner = $1 order by created_at, id", [owner])).rows.map(imageFrom);
  }

  async insertImage(row: Omit<ImageRow, "createdAt">): Promise<ImageRow> {
    const raw = await unique(`you already have an image ${row.ref}`, () =>
      this.#one("insert into images (id, owner, ref, label, description, default_user) values ($1, $2, $3, $4, $5, $6) returning *", [
        row.id,
        row.owner,
        row.ref,
        row.label,
        row.description ?? null,
        row.defaultUser ?? null,
      ]),
    );
    return imageFrom(raw!);
  }

  async deleteImage(owner: string, id: string): Promise<boolean> {
    return (await this.db.query("delete from images where owner = $1 and id = $2 returning id", [owner, id])).rows.length > 0;
  }

  // Forge accounts and OAuth flows

  #forgeFrom = (r: Raw): ForgeAccountRow => ({
    owner: String(r.owner),
    host: String(r.host),
    kind: r.kind as ForgeAccountRow["kind"],
    via: r.via as ForgeAccountRow["via"],
    accessToken: this.#box.decrypt(String(r.access_token)),
    refreshToken: r.refresh_token === null || r.refresh_token === undefined ? undefined : this.#box.decrypt(String(r.refresh_token)),
    expiresAt: isoOpt(r.expires_at),
    scopes: r.scopes as string[],
    account: str(r.account),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    lastRefreshedAt: isoOpt(r.last_refreshed_at),
    lastError: str(r.last_error),
  });

  async listForgeAccounts(owner: string): Promise<ForgeAccountRow[]> {
    return (await this.db.query("select * from forge_accounts where owner = $1 order by host", [owner])).rows.map(this.#forgeFrom);
  }

  async getForgeAccount(owner: string, host: string): Promise<ForgeAccountRow | undefined> {
    const raw = await this.#one("select * from forge_accounts where owner = $1 and host = $2", [owner, host]);
    return raw && this.#forgeFrom(raw);
  }

  /** Connecting again replaces the account, token and error. */
  async putForgeAccount(row: Pick<ForgeAccountRow, "owner" | "host" | "kind" | "via" | "accessToken" | "refreshToken" | "expiresAt" | "scopes" | "account">, at: string): Promise<void> {
    await this.db.query(
      `insert into forge_accounts (owner, host, kind, via, access_token, refresh_token, expires_at, scopes, account, created_at, updated_at, last_refreshed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $10)
       on conflict (owner, host) do update set kind = excluded.kind, via = excluded.via, access_token = excluded.access_token,
         refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, scopes = excluded.scopes, account = excluded.account,
         updated_at = excluded.updated_at, last_refreshed_at = excluded.last_refreshed_at, last_error = null, refreshing_until = null`,
      [
        row.owner,
        row.host,
        row.kind,
        row.via,
        this.#box.encrypt(row.accessToken),
        row.refreshToken === undefined ? null : this.#box.encrypt(row.refreshToken),
        row.expiresAt ?? null,
        jsonb(row.scopes),
        row.account ?? null,
        at,
      ],
    );
  }

  async setForgeTokens(owner: string, host: string, tokens: { accessToken: string; refreshToken: string | undefined; expiresAt: string | undefined; scopes: string[] }, at: string): Promise<void> {
    await this.db.query(
      `update forge_accounts set access_token = $3, refresh_token = $4, expires_at = $5, scopes = $6, last_refreshed_at = $7, updated_at = $7,
         last_error = null, refreshing_until = null where owner = $1 and host = $2`,
      [owner, host, this.#box.encrypt(tokens.accessToken), tokens.refreshToken === undefined ? null : this.#box.encrypt(tokens.refreshToken), tokens.expiresAt ?? null, jsonb(tokens.scopes), at],
    );
  }

  async setForgeError(owner: string, host: string, error: string): Promise<void> {
    await this.db.query("update forge_accounts set last_error = $3, refreshing_until = null where owner = $1 and host = $2", [owner, host, error]);
  }

  async deleteForgeAccount(owner: string, host: string): Promise<boolean> {
    return (await this.db.query("delete from forge_accounts where owner = $1 and host = $2 returning host", [owner, host])).rows.length > 0;
  }

  /** A short lease so only one replica refreshes an account at a time (GitLab rotates refresh tokens). */
  async claimForgeRefresh(owner: string, host: string, now: string, until: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "update forge_accounts set refreshing_until = $4 where owner = $1 and host = $2 and (refreshing_until is null or refreshing_until < $3) returning host",
      [owner, host, now, until],
    );
    return rows.length > 0;
  }

  /** OAuth accounts that can refresh and expire before `before`. */
  async forgeAccountsExpiringBefore(before: string): Promise<{ owner: string; host: string }[]> {
    const { rows } = await this.db.query<{ owner: string; host: string }>(
      "select owner, host from forge_accounts where refresh_token is not null and expires_at is not null and expires_at < $1 order by expires_at",
      [before],
    );
    return rows.map((r) => ({ owner: r.owner, host: r.host }));
  }

  async insertOAuthState(stateHash: string, row: OAuthStateRow): Promise<void> {
    await this.db.query("insert into oauth_states (state_hash, owner, host, verifier, browser_hash, expires_at) values ($1, $2, $3, $4, $5, $6)", [
      stateHash,
      row.owner,
      row.host,
      this.#box.encrypt(row.verifier),
      row.browserHash,
      row.expiresAt,
    ]);
  }

  /** Single use: the state is deleted as it is read. */
  async takeOAuthState(stateHash: string): Promise<OAuthStateRow | undefined> {
    const raw = await this.#one("delete from oauth_states where state_hash = $1 returning *", [stateHash]);
    if (!raw) return undefined;
    return { owner: String(raw.owner), host: String(raw.host), verifier: this.#box.decrypt(String(raw.verifier)), browserHash: String(raw.browser_hash), expiresAt: iso(raw.expires_at) };
  }

  async deleteExpiredOAuthStates(now: string): Promise<void> {
    await this.db.query("delete from oauth_states where expires_at <= $1", [now]);
  }

  // Artifactory accounts

  async getArtifactoryAccount(owner: string): Promise<ArtifactoryAccountRow | undefined> {
    const raw = await this.#one("select * from artifactory_accounts where owner = $1", [owner]);
    if (!raw) return undefined;
    return { owner: String(raw.owner), token: this.#box.decrypt(String(raw.token)), username: str(raw.username), expiresAt: isoOpt(raw.expires_at), createdAt: iso(raw.created_at), updatedAt: iso(raw.updated_at) };
  }

  async putArtifactoryAccount(row: Pick<ArtifactoryAccountRow, "owner" | "token" | "username" | "expiresAt">, at: string): Promise<void> {
    await this.db.query(
      `insert into artifactory_accounts (owner, token, username, expires_at, created_at, updated_at) values ($1, $2, $3, $4, $5, $5)
       on conflict (owner) do update set token = excluded.token, username = excluded.username, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      [row.owner, this.#box.encrypt(row.token), row.username ?? null, row.expiresAt ?? null, at],
    );
  }

  async deleteArtifactoryAccount(owner: string): Promise<boolean> {
    return (await this.db.query("delete from artifactory_accounts where owner = $1 returning owner", [owner])).rows.length > 0;
  }

  // Environment credentials

  async setEnvToken(envId: string, tokenHash: string | undefined): Promise<void> {
    await this.#updateEnv(envId, "update environments set env_token_hash = $2 where env_id = $1", [envId, tokenHash ?? null]);
  }

  /** `includeDeleted`: a snapshot taken while a deleted environment shut down still arrives after the row says deleted. */
  async envByToken(tokenHash: string, options: { includeDeleted?: boolean } = {}): Promise<EnvRow | undefined> {
    const raw = await this.#one(`select * from environments where env_token_hash = $1${options.includeDeleted ? "" : " and state <> 'deleted'"}`, [tokenHash]);
    return raw && envFrom(raw);
  }

  async setRestoreFrom(envId: string, snapshotId: string | undefined): Promise<void> {
    await this.#updateEnv(envId, "update environments set restore_from = $2 where env_id = $1", [envId, snapshotId ?? null]);
  }

  /** An environment still starting that is to restore `snapshotId` and has not been served it yet. */
  async restoringFrom(snapshotId: string): Promise<EnvRow | undefined> {
    const raw = await this.#one(
      "select env_id from environments where restore_from = $1 and restored_from is distinct from $1 and state in ('pending', 'provisioning', 'bootstrapping') limit 1",
      [snapshotId],
    );
    return raw ? this.getEnv(String(raw.env_id)) : undefined;
  }

  /** The digest of a snapshot recorded without one, as it was first read; one it has already is kept. */
  async setSnapshotDigest(id: string, digest: string): Promise<void> {
    await this.db.query("update snapshots set digest = $2 where id = $1 and digest is null", [id, digest]);
  }

  async setRestoredFrom(envId: string, snapshotId: string): Promise<void> {
    await this.#updateEnv(envId, "update environments set restored_from = $2 where env_id = $1", [envId, snapshotId]);
  }

  /**
   * Inserts a snapshot. With `namedMax`, a named one goes in only while its owner has fewer named snapshots,
   * counted under a lock on the owner, so saves at the same moment never pass the quota together: it throws
   * NamedQuotaFull otherwise.
   */
  async insertSnapshot(row: SnapshotRow, namedMax?: number, storeSettings?: SnapshotStoreRow["settings"]): Promise<void> {
    if (namedMax !== undefined && row.name) return this.#withinNamedQuota(row.owner, namedMax, (tx) => this.#insertSnapshot(tx, row, storeSettings));
    if (row.store?.startsWith("bucket:")) return this.db.transaction((tx) => this.#insertSnapshot(tx, row, storeSettings));
    await this.#insertSnapshot(this.db, row);
  }

  /**
   * In a bucket, it goes in only while that bucket is still set up, and, given `storeSettings` (those its archive was
   * put with), while they are still the bucket's: checked under a lock on its row in the same transaction. A bucket
   * deleted or changed meanwhile (which locks its row to count what it holds) throws StoreGone instead.
   */
  async #insertSnapshot(db: Pick<Db, "query">, row: SnapshotRow, storeSettings?: SnapshotStoreRow["settings"]): Promise<void> {
    if (row.store?.startsWith("bucket:")) {
      const { rows } = await db.query<{ same: boolean }>("select ($2::jsonb is null or settings = $2::jsonb) as same from snapshot_stores where id = $1 for share", [row.store.slice("bucket:".length), storeSettings ? jsonb(storeSettings) : null]);
      if (!rows.length) throw new StoreGone();
      if (!rows[0]!.same) throw new StoreGone(true);
    }
    await db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at, name, kind, store, handle, pending, digest) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)", [
      row.id,
      row.envId,
      row.owner,
      row.key,
      row.size,
      row.reason,
      row.createdAt,
      row.name ?? null,
      row.kind ?? "light",
      row.store ?? null,
      row.handle ?? null,
      row.pending ?? false,
      row.digest ?? null,
    ]);
  }

  /**
   * Names a snapshot. False when the environment already has a snapshot of that name (the unique index), so
   * two saves racing for one name cannot both win. With `quota`, as insertSnapshot's `namedMax`.
   */
  async nameSnapshot(id: string, name: string, quota?: { owner: string; max: number }): Promise<boolean> {
    const name_ = async (db: Pick<Db, "query">) => {
      const { rows } = await db.query("update snapshots set name = $2 where id = $1 returning id", [id, name]);
      return rows.length > 0;
    };
    try {
      return quota ? await this.#withinNamedQuota(quota.owner, quota.max, name_) : await name_(this.db);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return false;
      throw error;
    }
  }

  /** `fn` in a transaction holding the owner's named-snapshot lock, while they have fewer than `max`. */
  async #withinNamedQuota<T>(owner: string, max: number, fn: (tx: Pick<Db, "query">) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`islet.named-snapshots:${owner}`]);
      const { rows } = await tx.query<{ n: unknown }>("select count(*) as n from snapshots where owner = $1 and name is not null", [owner]);
      const count = Number(rows[0]?.n ?? 0);
      if (count >= max) throw new NamedQuotaFull(count);
      return fn(tx as Pick<Db, "query">);
    });
  }

  async setSnapshotReady(id: string, size: number | undefined): Promise<void> {
    await this.db.query("update snapshots set pending = false, failed = null, size = coalesce($2, size) where id = $1", [id, size ?? null]);
  }

  /** A disk snapshot its provider could not finish: no longer pending, and why; `checkedAt`, when it was asked. */
  async setSnapshotFailed(id: string, reason: string, checkedAt?: string): Promise<void> {
    await this.db.query("update snapshots set pending = false, failed = $2, checked_at = $3 where id = $1", [id, reason, checkedAt ?? null]);
  }

  /** Disk snapshots their provider is still taking, oldest first: the reaper settles them. */
  async pendingSnapshots(limit = 100): Promise<SnapshotRow[]> {
    const { rows } = await this.db.query("select * from snapshots where pending order by created_at limit $1", [limit]);
    return rows.map(snapshotFrom);
  }

  /**
   * Failed disk snapshots taken since `failedSince` and not asked about since `checkedBefore`, the ones never
   * asked again first: the reaper asks again, in case the failure was passing.
   */
  async failedSnapshotsToRecheck(failedSince: string, checkedBefore: string, limit = 20): Promise<SnapshotRow[]> {
    const { rows } = await this.db.query(
      "select * from snapshots where failed is not null and handle is not null and created_at >= $1 and (checked_at is null or checked_at < $2) order by checked_at nulls first, created_at limit $3",
      [failedSince, checkedBefore, limit],
    );
    return rows.map(snapshotFrom);
  }

  /** One of an environment's snapshots, by its id or its name. */
  async findSnapshot(envId: string, ref: string): Promise<SnapshotRow | undefined> {
    const raw = await this.#one("select * from snapshots where env_id = $1 and (id = $2 or name = $2) order by created_at desc limit 1", [envId, ref]);
    return raw && snapshotFrom(raw);
  }

  /** A user's named snapshots: how many, and the bytes of their archives (disk ones are the provider's), for the quota. */
  async namedSnapshotUsage(owner: string): Promise<{ count: number; bytes: number }> {
    const { rows } = await this.db.query("select count(*) as n, coalesce(sum(size) filter (where kind = 'light'), 0) as bytes from snapshots where owner = $1 and name is not null", [owner]);
    return { count: Number(rows[0]?.n ?? 0), bytes: Number(rows[0]?.bytes ?? 0) };
  }

  async getSnapshot(id: string): Promise<SnapshotRow | undefined> {
    const raw = await this.#one("select * from snapshots where id = $1", [id]);
    return raw && snapshotFrom(raw);
  }

  /** Newest first. */
  async listSnapshots(envId: string): Promise<SnapshotRow[]> {
    const { rows } = await this.db.query("select * from snapshots where env_id = $1 order by created_at desc, id desc", [envId]);
    return rows.map(snapshotFrom);
  }

  async deleteSnapshot(id: string): Promise<void> {
    await this.db.query("delete from snapshots where id = $1", [id]);
  }

  /** Why a snapshot's store could not be reached as it was to be deleted; undefined clears it. */
  async setSnapshotUnreachable(id: string, reason: string | undefined): Promise<void> {
    await this.db.query("update snapshots set unreachable = $2 where id = $1", [id, reason ?? null]);
  }

  /** Clears `unreachable` on every snapshot in a store (its keys were changed, so try again). */
  async clearUnreachable(ref: string): Promise<void> {
    await this.db.query("update snapshots set unreachable = null where store = $1 and unreachable is not null", [ref]);
  }

  // ---- Snapshot stores (buckets people and orgs add) and storage use ----

  /** A bucket of an owner's own: one per owner (the unique index), so two adds at once give one bucket and a conflict. */
  async insertSnapshotStore(row: Omit<SnapshotStoreRow, "id" | "createdAt" | "provider">): Promise<SnapshotStoreRow> {
    const raw = await unique(`${row.owner.startsWith("org:") ? row.owner.slice(4) : "you"} already ${row.owner.startsWith("org:") ? "has" : "have"} a bucket; remove it first`, () =>
      this.#one("insert into snapshot_stores (id, owner, name, kind, settings, credentials, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning *", [
        newStoreId(),
        row.owner,
        row.name,
        row.kind,
        jsonb(row.settings),
        this.#box.encrypt(JSON.stringify(row.credentials)),
        row.createdBy,
      ]),
    );
    return this.#storeFrom(raw!);
  }

  /** The buckets of these owners (a person, `org:<slug>`), oldest first; not providers' buckets. */
  async listSnapshotStores(owners: readonly string[]): Promise<SnapshotStoreRow[]> {
    const { rows } = await this.db.query("select * from snapshot_stores where owner = any($1::text[]) and provider is null order by created_at, name", [[...owners]]);
    return rows.map((raw) => this.#storeFrom(raw));
  }

  async getSnapshotStore(owner: string, name: string): Promise<SnapshotStoreRow | undefined> {
    const raw = await this.#one("select * from snapshot_stores where owner = $1 and name = $2 and provider is null", [owner, name]);
    return raw && this.#storeFrom(raw);
  }

  async getSnapshotStoreById(id: string): Promise<SnapshotStoreRow | undefined> {
    const raw = await this.#one("select * from snapshot_stores where id = $1", [id]);
    return raw && this.#storeFrom(raw);
  }

  async listSnapshotStoresById(ids: readonly string[]): Promise<SnapshotStoreRow[]> {
    const { rows } = await this.db.query("select * from snapshot_stores where id = any($1::text[])", [[...ids]]);
    return rows.map((raw) => this.#storeFrom(raw));
  }

  /**
   * New settings or keys for a store, if its settings are still `before`. Its row is locked while `check` is given how
   * many snapshots it holds (and may throw), so a snapshot being recorded at the same moment is either counted or finds
   * the new settings and is refused. Undefined when the store is gone; `changed` when its settings moved meanwhile.
   */
  async updateSnapshotStore(
    id: string,
    before: SnapshotStoreRow["settings"],
    settings: SnapshotStoreRow["settings"],
    credentials: SnapshotStoreRow["credentials"],
    check: (held: number) => void,
  ): Promise<SnapshotStoreRow | "changed" | undefined> {
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ same: boolean }>("select settings = $2::jsonb as same from snapshot_stores where id = $1 for update", [id, jsonb(before)]);
      if (!rows.length) return undefined;
      if (!rows[0]!.same) return "changed" as const;
      const held = await tx.query<{ n: unknown }>("select count(*) as n from snapshots where store = $1", [`bucket:${id}`]);
      check(Number(held.rows[0]?.n ?? 0));
      const { rows: updated } = await tx.query("update snapshot_stores set settings = $2, credentials = $3 where id = $1 returning *", [id, jsonb(settings), this.#box.encrypt(JSON.stringify(credentials))]);
      return updated[0] && this.#storeFrom(updated[0]);
    });
  }

  /**
   * Deletes a store unless snapshots reference it: returns how many do (0 once deleted). Its row is locked while
   * they are counted, so a snapshot being recorded in it at the same moment either is counted or finds it gone.
   */
  async deleteSnapshotStore(id: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query("select id from snapshot_stores where id = $1 for update", [id]);
      if (!rows.length) return 0;
      const held = await tx.query<{ n: unknown }>("select count(*) as n from snapshots where store = $1", [`bucket:${id}`]);
      const count = Number(held.rows[0]?.n ?? 0);
      if (count === 0) await tx.query("delete from snapshot_stores where id = $1", [id]);
      return count;
    });
  }

  /**
   * The store row of a provider's bucket with these settings: the newest one with the same settings (its keys brought
   * up to date), else a new one. Rows for settings snapshots went to before stay, so those snapshots keep their bucket.
   */
  async providerSnapshotStore(owner: string, provider: string, settings: SnapshotStoreRow["settings"], credentials: SnapshotStoreRow["credentials"]): Promise<SnapshotStoreRow> {
    const sealed = this.#box.encrypt(JSON.stringify(credentials));
    const found = await this.#one("select * from snapshot_stores where owner = $1 and provider = $2 and settings = $3::jsonb order by created_at desc limit 1", [owner, provider, jsonb(settings)]);
    if (found) {
      const current = this.#storeFrom(found);
      if (JSON.stringify(current.credentials) === JSON.stringify(credentials)) return current;
      return this.#storeFrom((await this.#one("update snapshot_stores set credentials = $2 where id = $1 returning *", [current.id, sealed]))!);
    }
    const raw = await this.#one("insert into snapshot_stores (id, owner, name, provider, kind, settings, credentials, created_by) values ($1, $2, $3, $3, 's3', $4, $5, $2) returning *", [newStoreId(), owner, provider, jsonb(settings), sealed]);
    return this.#storeFrom(raw!);
  }

  /** Snapshots in a provider's buckets (every row it has had). */
  async snapshotsInProviderStores(owner: string, provider: string): Promise<number> {
    const raw = await this.#one("select count(*) as n from snapshots s join snapshot_stores b on s.store = 'bucket:' || b.id where b.owner = $1 and b.provider = $2", [owner, provider]);
    return Number(raw?.n ?? 0);
  }

  /** Forgets a provider's bucket rows that hold no snapshots (as the provider is deleted). */
  async deleteProviderStores(owner: string, provider: string): Promise<void> {
    await this.db.query("delete from snapshot_stores b where b.owner = $1 and b.provider = $2 and not exists (select 1 from snapshots s where s.store = 'bucket:' || b.id)", [owner, provider]);
  }

  #storeFrom(raw: Raw): SnapshotStoreRow {
    return {
      id: String(raw.id),
      owner: String(raw.owner),
      name: String(raw.name),
      ...(raw.provider ? { provider: String(raw.provider) } : {}),
      kind: "s3",
      settings: raw.settings as SnapshotStoreRow["settings"],
      credentials: JSON.parse(this.#box.decrypt(String(raw.credentials))) as SnapshotStoreRow["credentials"],
      createdBy: String(raw.created_by),
      createdAt: iso(raw.created_at),
    };
  }

  /** Snapshots and their bytes per store reference, of these refs. */
  async snapshotsInStores(refs: readonly string[]): Promise<Map<string, { snapshots: number; bytes: number }>> {
    const { rows } = await this.db.query("select store, count(*)::int as n, coalesce(sum(size), 0)::bigint as bytes from snapshots where store = any($1::text[]) group by store", [[...refs]]);
    return new Map(rows.map((r) => [String(r.store), { snapshots: Number(r.n), bytes: Number(r.bytes) }]));
  }

  /** Bytes an owner's light snapshots take in one store (the hosted store's quota). */
  async bytesInStore(owner: string, ref: string): Promise<number> {
    const raw = await this.#one("select coalesce(sum(size), 0)::bigint as bytes from snapshots where owner = $1 and store = $2", [owner, ref]);
    return Number(raw?.bytes ?? 0);
  }

  /**
   * Snapshot storage per environment (next.md section 6, "Storage usage"): every environment `viewer` owns (theirs, their
   * orgs' as an org admin, what they made in an org they are in), live, or deleted with snapshots kept.
   */
  async storageUsage(viewer: string, orgs: { all: readonly string[]; admin: readonly string[] }): Promise<StorageRow[]> {
    const { rows } = await this.db.query(
      `select e.env_id, e.name, e.owner, e.state, e.template, e.provider,
              count(s.id) filter (where s.unreachable is not null)::int as unreachable,
              count(s.id) filter (where s.kind is distinct from 'disk')::int as light,
              count(s.id) filter (where s.kind = 'disk')::int as disk,
              coalesce(sum(s.size) filter (where s.kind is distinct from 'disk'), 0)::bigint as bytes,
              coalesce(array_agg(distinct coalesce(s.store, '')) filter (where s.id is not null and s.kind is distinct from 'disk'), '{}') as stores,
              max(s.created_at) as last_at
         from environments e left join snapshots s on s.env_id = e.env_id
        where (e.owner = $1 or e.owner = any($2::text[]) or (e.created_by = $1 and e.owner = any($3::text[])))
        group by e.env_id, e.name, e.owner, e.state, e.template, e.provider
       having e.state <> 'deleted' or count(s.id) > 0`,
      [viewer, orgs.admin.map((slug) => `org:${slug}`), orgs.all.map((slug) => `org:${slug}`)],
    );
    return rows.map((r) => ({
      envId: String(r.env_id),
      name: String(r.name),
      owner: String(r.owner),
      state: String(r.state),
      ...(r.template ? { template: String(r.template) } : {}),
      provider: String(r.provider ?? ""),
      unreachable: Number(r.unreachable),
      snapshots: Number(r.light),
      diskSnapshots: Number(r.disk),
      bytes: Number(r.bytes),
      // An empty one is a row from before stores were recorded: the broker's own store.
      stores: r.stores as string[],
      lastSnapshotAt: isoOpt(r.last_at),
    }));
  }

  /**
   * Snapshots to delete: beyond each environment's newest `keep`, and every snapshot older than `before` of
   * an environment that no longer exists (resuming a deleted environment is possible until then).
   */
  async expiredSnapshots(before: string, keep: number, deleted?: { now: string; rule: RetentionRule }): Promise<SnapshotRow[]> {
    // Named snapshots are never pruned, and do not count toward `keep`.
    const params: unknown[] = [before, keep];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    const ofDeleted = deleted
      ? `(e.env_id is null and ranked.created_at < $1) or (e.state = 'deleted' and e.deleted_at < ${p(deleted.now)}::timestamptz - ${keptFor(p, "e.owner", "deletedDays", deleted.rule)})`
      : `(ranked.created_at < $1 and (e.env_id is null or e.state = 'deleted'))`;
    const { rows } = await this.db.query(
      `select ranked.* from (select *, row_number() over (partition by env_id order by created_at desc, id desc) as n from snapshots where name is null) ranked
       left join environments e on e.env_id = ranked.env_id
       where ranked.n > $2 or ${ofDeleted}`,
      params,
    );
    return rows.map(snapshotFrom);
  }

  // Signing key

  /** The broker's signing JWK, shared by every replica; `generate` runs only when none is stored yet. */
  async signingKey(generate: () => Promise<string>): Promise<string> {
    const existing = await this.#one("select jwk from signing_keys order by created_at, id limit 1", []);
    if (existing) return this.#box.decrypt(String(existing.jwk));
    await this.db.query("insert into signing_keys (id, jwk) values ('primary', $1) on conflict do nothing", [this.#box.encrypt(await generate())]);
    const raw = await this.#one("select jwk from signing_keys order by created_at, id limit 1", []);
    return this.#box.decrypt(String(raw!.jwk));
  }

  /** The workload identity issuer's keys, newest first, decrypted: current ones and retired ones still verifying. */
  async identityKeys(): Promise<{ kid: string; privateJwk: string; createdAt: string; retiredAt?: string }[]> {
    const { rows } = await this.db.query<Record<string, unknown>>("select * from identity_keys order by created_at desc, kid desc");
    return rows.map((r) => ({
      kid: String(r.kid),
      privateJwk: this.#box.decrypt(String(r.private_jwk)),
      createdAt: new Date(String(r.created_at)).toISOString(),
      ...(r.retired_at ? { retiredAt: new Date(String(r.retired_at)).toISOString() } : {}),
    }));
  }

  /** Adds a key (encrypted), retiring the ones before it at `at`; keys retired before `dropBefore` are deleted. */
  async rotateIdentityKey(kid: string, privateJwk: string, at: string, dropBefore: string, unlessNewerThan?: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.query("lock table identity_keys in share row exclusive mode");
      // Another replica rotated meanwhile: its key serves.
      if (unlessNewerThan && (await tx.query("select 1 from identity_keys where created_at > $1 limit 1", [unlessNewerThan])).rows.length) return false;
      await tx.query("update identity_keys set retired_at = $1 where retired_at is null", [at]);
      await tx.query("insert into identity_keys (kid, private_jwk, created_at) values ($1, $2, $3)", [kid, this.#box.encrypt(privateJwk), at]);
      await tx.query("delete from identity_keys where retired_at is not null and retired_at < $1", [dropBefore]);
      return true;
    });
  }

  async insertZone(row: ZoneRow): Promise<void> {
    await this.db.query(
      `insert into zones (zone_id, env_id, owner, kind, target, size, state, handle, rule, reason, duration, created_at, expires_at, keep_until, checkpoint, warnings, message, options, zone_provider)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [
        row.zoneId, row.envId, row.owner, row.kind, jsonb(row.target), jsonb(row.size), row.state, row.handle ?? null, row.rule, row.reason, row.duration ?? null,
        row.createdAt, row.expiresAt ?? null, row.keepUntil ?? null, row.checkpoint ? jsonb(row.checkpoint) : null, jsonb(row.warnings), row.message ?? null,
        jsonb(row.options), row.zoneProvider ?? null,
      ],
    );
  }

  /** Only the fields given change; `null` clears an optional one. */
  async updateZone(zoneId: string, fields: Partial<{ [K in keyof ZoneRow]: ZoneRow[K] | null }>): Promise<void> {
    const columns: Record<string, string> = {
      size: "size", state: "state", handle: "handle", expiresAt: "expires_at", keepUntil: "keep_until", checkpoint: "checkpoint", warnings: "warnings", message: "message",
    };
    const sets: string[] = [];
    const values: unknown[] = [zoneId];
    for (const [key, value] of Object.entries(fields)) {
      const column = columns[key];
      if (!column) throw new Error(`zone field ${key} cannot be updated`);
      values.push(value === null || value === undefined ? null : ["size", "checkpoint", "warnings"].includes(key) ? jsonb(value) : value);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length) await this.db.query(`update zones set ${sets.join(", ")} where zone_id = $1`, values);
  }

  async getZone(zoneId: string): Promise<ZoneRow | undefined> {
    const raw = await this.#one("select * from zones where zone_id = $1", [zoneId]);
    return raw && zoneFrom(raw);
  }

  async zonesOfEnv(envId: string): Promise<ZoneRow[]> {
    const { rows } = await this.db.query("select * from zones where env_id = $1 order by created_at, zone_id", [envId]);
    return rows.map(zoneFrom);
  }

  /** Zones that hold (or may come to hold) capacity: everything not yet released, denied or failed. */
  async liveZones(): Promise<ZoneRow[]> {
    const { rows } = await this.db.query("select * from zones where state not in ('released', 'denied', 'failed') order by created_at, zone_id");
    return rows.map(zoneFrom);
  }

  async insertZoneRequest(row: ZoneRequestRow): Promise<void> {
    await this.db.query(
      `insert into zone_requests (id, zone_id, env_id, owner, type, size, until, reason, exceeds, rule, state, created_at, decide_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [row.id, row.zoneId, row.envId, row.owner, row.type, row.size ? jsonb(row.size) : null, row.until ?? null, row.reason, row.exceeds, row.rule, row.state, row.createdAt, row.decideBy],
    );
  }

  async getZoneRequest(id: string): Promise<ZoneRequestRow | undefined> {
    const raw = await this.#one("select * from zone_requests where id = $1", [id]);
    return raw && zoneRequestFrom(raw);
  }

  async pendingZoneRequests(zoneId?: string): Promise<ZoneRequestRow[]> {
    const { rows } = zoneId
      ? await this.db.query("select * from zone_requests where state = 'pending' and zone_id = $1 order by created_at, id", [zoneId])
      : await this.db.query("select * from zone_requests where state = 'pending' order by created_at, id");
    return rows.map(zoneRequestFrom);
  }

  /** Settle a pending request once: false when someone else already did. */
  async decideZoneRequest(id: string, state: "approved" | "denied" | "expired", by: string | undefined, note: string | undefined, at: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "update zone_requests set state = $2, decided_by = $3, note = $4, decided_at = $5 where id = $1 and state = 'pending' returning id",
      [id, state, by ?? null, note ?? null, at],
    );
    return rows.length === 1;
  }

  /** A user's deleted environments that have snapshots, newest first. */
  async resumableEnvsOf(owner: string): Promise<EnvRow[]> {
    const { rows } = await this.db.query(
      `select e.* from environments e where e.owner = $1 and e.state = 'deleted' and exists (select 1 from snapshots s where s.env_id = e.env_id)
       order by e.last_active_at desc limit 50`,
      [owner],
    );
    return rows.map(envFrom);
  }
}
