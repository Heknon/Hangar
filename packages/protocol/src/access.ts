import { z } from "zod";
import { Me } from "./console.ts";

/**
 * Who may do what (next.md sections 8 and 17): sign-in providers, the console's cookie session, sharing,
 * scoped tokens, orgs, retention and gateways people bring.
 */

/** GET /v1/auth/providers: the sign-in methods this broker offers, for the sign-in page. Public. */
export const AuthProviderInfo = z.object({
  id: z.string(),
  kind: z.enum(["ldap", "oidc", "password"]),
  /** What the sign-in page shows: "Google", "Corporate directory". */
  label: z.string(),
  /** password only: people may create their own account. */
  signup: z.boolean().optional(),
});
export type AuthProviderInfo = z.infer<typeof AuthProviderInfo>;

/**
 * POST /v1/auth/session: the console's sign-in with a username and password (LDAP or local accounts). The
 * session is an HttpOnly cookie, never in the body, so a script on the page cannot read it; `csrf` goes in
 * the `X-Islet-CSRF` header of every request that changes something.
 */
export const SessionRequest = z.object({
  /** The provider's id from GET /v1/auth/providers; omitted: the only one that takes passwords. */
  provider: z.string().min(1).optional(),
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(1024),
  /** Keep the cookie after the browser closes (until the session expires). */
  remember: z.boolean().default(false),
});
export type SessionRequest = z.input<typeof SessionRequest>;

/** GET /v1/auth/session, and the answer to POST: who is signed in, until when, and the CSRF token. */
export const ConsoleSession = z.object({
  user: Me,
  expiresAt: z.string(),
  csrf: z.string(),
});
export type ConsoleSession = z.infer<typeof ConsoleSession>;

/** POST /v1/auth/invites (admins): a one-time link that lets someone set their password. */
export const CreateInviteRequest = z.object({
  /** The new account's id (or an existing local account's, to reset its password). */
  user: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "lowercase letters, digits, dots, dashes and underscores"),
  name: z.string().max(200).optional(),
  email: z.string().email().max(320).optional(),
  admin: z.boolean().default(false),
  /** Hours the link stays valid. */
  expiresInHours: z.number().int().min(1).max(24 * 14).default(72),
  /** For an existing account (a password reset): keep its API tokens. By default a reset revokes them. */
  keepTokens: z.boolean().default(false),
  /**
   * Reset an existing account that signs in elsewhere (an identity provider, the directory): its password is set by
   * whoever accepts, and whoever signs in there keeps the account too. Needed for such an account; a local one's
   * invite is always a reset.
   */
  reset: z.boolean().default(false),
});
export type CreateInviteRequest = z.input<typeof CreateInviteRequest>;
/** `reset`: the invite sets a new password for an existing account rather than making one. */
export const Invite = z.object({ user: z.string(), url: z.string(), expiresAt: z.string(), reset: z.boolean() });
export type Invite = z.infer<typeof Invite>;

/** POST /v1/auth/invites:accept: the invite's token and the password to set. Signs in, as POST /v1/auth/session. */
export const AcceptInviteRequest = z.object({ token: z.string().min(1), password: z.string().min(12).max(1024), remember: z.boolean().default(false) });
export type AcceptInviteRequest = z.input<typeof AcceptInviteRequest>;

/** PUT /v1/me/password: local accounts only. */
export const ChangePasswordRequest = z.object({
  current: z.string().min(1),
  password: z.string().min(12).max(1024),
  /** Also revoke every API token of the account (one may have leaked with the old password). */
  revokeTokens: z.boolean().default(false),
});

/** The role a share gives, from least to most. */
export const ShareRole = z.enum(["viewer", "user", "admin"]);
export type ShareRole = z.infer<typeof ShareRole>;

/** What the caller may do with an environment: its owner's, or a share's role. */
export const AccessRole = z.enum(["owner", "admin", "user", "viewer"]);
export type AccessRole = z.infer<typeof AccessRole>;

/** One share of an environment: with a user, or with every member of an org (`org:<slug>`). */
export const Share = z.object({
  /** A user's id, or `org:<slug>`. */
  with: z.string(),
  kind: z.enum(["user", "org"]),
  role: ShareRole,
  grantedBy: z.string(),
  createdAt: z.string(),
});
export type Share = z.infer<typeof Share>;

/** POST /v1/environments/{id}/shares: share with a user, or `org:<slug>`, at a role. A second call changes the role. */
export const ShareRequest = z.object({ with: z.string().min(1).max(200), role: ShareRole });
export type ShareRequest = z.infer<typeof ShareRequest>;

/** GET /v1/environments/{id}/shares, and the answer to a share: `notes` say what the role lets people do, to show as is. */
export const ShareList = z.object({ items: z.array(Share), notes: z.array(z.string()).default([]) });
export type ShareList = z.infer<typeof ShareList>;

export const OrgRole = z.enum(["owner", "admin", "member"]);
export type OrgRole = z.infer<typeof OrgRole>;

/** An org's short name: what `slug/name` addresses its environments by. */
export const OrgSlug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}$/, "lowercase letters, digits and dashes, at most 39")
  .refine((slug) => !slug.includes("--"), "cannot contain --")
  .refine((slug) => !/^(env|snap|z|org|tok|gw)-/.test(slug), "cannot start with env-, snap-, z-, org-, tok- or gw-");

/** GET /v1/orgs: the orgs the caller is in; GET /v1/orgs/{slug}: one, with its members. */
export const Org = z.object({
  slug: z.string(),
  name: z.string(),
  /** The caller's role in it. */
  role: OrgRole,
  createdAt: z.string(),
  members: z.array(z.object({ user: z.string(), name: z.string().optional(), role: OrgRole, joinedAt: z.string() })).optional(),
});
export type Org = z.infer<typeof Org>;
export const CreateOrgRequest = z.object({ slug: OrgSlug, name: z.string().min(1).max(100) });
export type CreateOrgRequest = z.input<typeof CreateOrgRequest>;
/** POST /v1/orgs/{slug}/members: add someone who has signed in at least once; PATCH changes the role. */
export const OrgMemberRequest = z.object({ user: z.string().min(1).max(200), role: OrgRole.default("member") });
export type OrgMemberRequest = z.input<typeof OrgMemberRequest>;

/**
 * GET/PUT /v1/me/retention and /v1/orgs/{slug}/retention: how long the owner keeps what is deleted. Days;
 * unset is the deployment's default. Policy may set a floor and a ceiling, returned as `bounds`.
 */
export const RetentionSettings = z.object({
  /** Deleted environments and their snapshots, for resume. */
  deletedDays: z.number().int().min(1).max(3650).optional(),
  /** The cost ledger (phase 7 fills it). */
  costLedgerDays: z.number().int().min(1).max(3650).optional(),
  /** The audit entries kept in the broker's own audit table. */
  auditDays: z.number().int().min(1).max(3650).optional(),
});
export type RetentionSettings = z.infer<typeof RetentionSettings>;
const Bounds = z.object({ min: z.number().int().optional(), max: z.number().int().optional(), default: z.number().int() });
export const RetentionView = z.object({
  settings: RetentionSettings,
  /** What applies now, per setting: the owner's choice within policy's bounds, or the default. */
  effective: z.object({ deletedDays: z.number().int(), costLedgerDays: z.number().int(), auditDays: z.number().int() }),
  bounds: z.object({ deletedDays: Bounds, costLedgerDays: Bounds, auditDays: Bounds }),
});
export type RetentionView = z.infer<typeof RetentionView>;

/** POST /v1/gateways: a gateway someone runs (`islet gateway start --broker <url>`), registered to them or their org. */
export const GatewayRequest = z.object({
  /** Where it listens: an address and a path, nothing the broker's check could append to (no query, fragment or credentials). */
  url: z.url({ protocol: /^(https?|wss?)$/ }).refine((value) => {
    const url = new URL(value);
    return !url.search && !url.hash && !value.includes("#") && !value.includes("?") && !url.username && !url.password;
  }, "a gateway URL is an address and a path, without a query, a fragment or credentials"),
  hostSuffix: z.string().max(200).optional(),
  /** Register it for this org (its admins) instead of for yourself. */
  org: z.string().optional(),
});
export type GatewayRequest = z.input<typeof GatewayRequest>;
export const GatewayView = z.object({
  id: z.string(),
  url: z.string(),
  hostSuffix: z.string().optional(),
  owner: z.string(),
  createdAt: z.string(),
  /** The last signed round trip that worked, and the last one's error, if it failed. */
  verifiedAt: z.string().optional(),
  lastError: z.string().optional(),
  /**
   * The agent that registered it (docs/agent.md): verified by that registration, since the agent's credential
   * registered it. The control plane never dials it (it may be behind NAT or on 127.0.0.1), so it has no check.
   */
  agent: z.object({ id: z.string(), name: z.string() }).optional(),
});
export type GatewayView = z.infer<typeof GatewayView>;
/** The answer to POST /v1/gateways: `token` (shown once) is what the gateway reports activity with. */
export const GatewayCreated = GatewayView.extend({ token: z.string(), command: z.string() });
export type GatewayCreated = z.infer<typeof GatewayCreated>;
