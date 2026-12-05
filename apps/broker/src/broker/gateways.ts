import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { GatewayRequest, IsletError, type GatewayCreated, type GatewayView } from "@islet/protocol";
import { parseOrThrow } from "@islet/core";
import { addSecrets } from "@islet/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { Signer } from "./keys.ts";
import { orgOwner, orgSlugOf, type Orgs } from "./orgs.ts";
import type { GatewayRow, Store } from "./store.ts";
import type { Logger } from "@islet/telemetry";
import { allowList, checkedGet, OutboundRefused } from "./outbound.ts";

/** What a registered gateway's activity token starts with, so it is never taken for a user's API token. */
export const GATEWAY_TOKEN_PREFIX = "islw_";
/** The audience of the broker's check token: never an envId, so it opens no environment. */
export const CHECK_AUDIENCE = "islet-gateway-check";
/** Where a gateway answers the broker's check. */
export const CHECK_PATH = "/.islet/check";

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * What a failed check says, whatever failed: the address refused, nothing listening, another server, another
 * registration, a wrong proof. One answer for all, so a check tells its caller nothing about what is at an
 * address; the broker's log says which, by gateway id.
 */
/**
 * Why the broker did not reach a registered gateway, to its user: the same whatever answered there (or did not),
 * since what is behind its name may be no gateway at all. The reason goes to the broker's log.
 */
export const GATEWAY_UNREACHABLE = "the broker could not reach your gateway: check that it runs at the address it was registered with, reachable at a public address (or one broker.yaml allows), then check it again";

export const GATEWAY_CHECK_FAILED =
  "the gateway did not pass the check: start it with this registration's token, at this address, reachable from the broker at a public address (or one broker.yaml's gateways.allowPrivate allows), then check again";

/** The gateway's answer to a check: the nonce, keyed by (the hash of) its token, which only it and the broker hold. */
export const checkProof = (tokenHash: string, nonce: string) => createHmac("sha256", tokenHash).update(`islet gateway check\0${nonce}`).digest("base64url");

/**
 * Gateways people run themselves (next.md section 11, bring-your-own gateway): registered to a user or an
 * org, attached to their own providers, and reached by connect in place of the broker's. Each gets a token
 * (`islw_…`, shown once, stored hashed) it reports activity with; connect's tokens for its environments carry
 * its id as `gw`, so a token minted for one gateway is refused by every other, the broker's included.
 * Connect uses a gateway only after a signed round trip (`:check`) has worked, and stops when one fails.
 */
export class Gateways {
  readonly #o: { store: Store; audited: Audited; orgs: Orgs; signer: Signer; publicUrl: string; now: () => number; logger: Logger; allowPrivate: ReturnType<typeof allowList> };

  /** The addresses broker.yaml allows a registered gateway at, though they are not public. */
  get allowPrivate(): ReturnType<typeof allowList> {
    return this.#o.allowPrivate;
  }

  constructor(options: { store: Store; audited: Audited; orgs: Orgs; signer: Signer; publicUrl: string; now: () => number; logger: Logger; allowPrivate?: readonly string[] }) {
    this.#o = { ...options, allowPrivate: allowList(options.allowPrivate ?? []) };
  }

  async create(user: Principal, body: unknown): Promise<GatewayCreated> {
    const request = parseOrThrow(GatewayRequest, body, "gateway");
    let owner: string | undefined;
    return this.#o.audited(user.id, "gateways.create", async () => {
      if (request.org !== undefined) await this.#o.orgs.require(user, request.org, "admin");
      owner = request.org !== undefined ? orgOwner(request.org) : user.id;
      const token = `${GATEWAY_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      addSecrets([token]);
      const row = await this.#o.store.insertGateway({
        id: `gw-${randomBytes(6).toString("hex")}`,
        owner,
        url: request.url.replace(/\/$/, ""),
        hostSuffix: request.hostSuffix,
        tokenHash: sha256Hex(token),
        createdBy: user.id,
      });
      const broker = this.#o.publicUrl.replace(/\/$/, "");
      return { ...view(row), token, command: `ISLET_GATEWAY_TOKEN=<token> islet gateway start --broker ${broker} --listen 0.0.0.0:8081` };
    }, () => owner);
  }

  /** The caller's gateways and those of the orgs they are in. */
  async list(user: Principal): Promise<GatewayView[]> {
    const orgs = [...(await this.#o.orgs.memberships(user.id)).keys()].map(orgOwner);
    const rows = await this.#o.store.gatewaysOf([user.id, ...orgs]);
    const agents = await this.#agents(rows.map((row) => row.id));
    return rows.map((row) => view(row, agents.get(row.id)));
  }

  /** The live agents that registered these gateways, by gateway id. */
  async #agents(ids: string[]): Promise<Map<string, { id: string; name: string }>> {
    if (!ids.length) return new Map();
    const { rows } = await this.#o.store.db.query<{ id: string; name: string; gateway_id: string }>("select id, name, gateway_id from agents where gateway_id = any($1) and revoked_at is null", [ids]);
    return new Map(rows.map((row) => [row.gateway_id, { id: row.id, name: row.name }]));
  }

  async delete(user: Principal, id: string): Promise<void> {
    let owner: string | undefined;
    await this.#o.audited(user.id, `gateways.delete:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      // Whatever it serves is detached (whose providers those are is theirs, not the gateway's owners', to know);
      // their connects then say the gateway is gone.
      await this.#o.store.detachGateway(row.id);
      await this.#o.store.deleteGateway(row.id);
    }, () => owner);
  }

  /**
   * The signed round trip: the broker sends a token it signed (audience CHECK_AUDIENCE, `gw` the gateway's
   * id, a nonce) to the gateway's CHECK_PATH; the gateway verifies it with the broker's keys and answers with
   * the nonce keyed by its own token. Either side failing leaves the gateway unused until a check works.
   */
  async check(user: Principal, id: string): Promise<GatewayView> {
    let owner: string | undefined;
    return this.#o.audited(user.id, `gateways.check:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      // An agent's gateway was verified by the agent's registration; the control plane never dials it (it may be
      // behind NAT or on 127.0.0.1), so a check could only fail it for no reason.
      const agent = (await this.#agents([row.id])).get(row.id);
      if (agent) return view(row, agent);
      const nonce = randomBytes(16).toString("base64url");
      const token = await this.#o.signer.sign({ envId: CHECK_AUDIENCE, user: user.id, upstream: "http://check.invalid", runtime: "check", gw: row.id, nonce }, new Date(this.#o.now() + 60_000));
      // Why it failed, for the broker's log only (`reason` is one of a few fixed words, never the address).
      let reason: string | undefined;
      try {
        const response = await checkedGet(new URL(`${row.url}${CHECK_PATH}`), { headers: { authorization: `Bearer ${token}` }, allow: this.#o.allowPrivate, timeoutMs: 5000 });
        let body: { gateway?: unknown; proof?: unknown } = {};
        try {
          body = JSON.parse(response.body) as typeof body;
        } catch {
          // Not JSON: no proof.
        }
        if (response.status !== 200) reason = `status-${response.status}`;
        else if (body.gateway !== row.id) reason = "other-registration";
        else if (typeof body.proof !== "string" || !safeEqual(body.proof, checkProof(row.tokenHash, nonce))) reason = "bad-proof";
      } catch (cause) {
        reason = cause instanceof OutboundRefused ? "refused" : "no-answer";
      }
      if (reason) this.#o.logger.info("A gateway check failed", { gateway_id: row.id, reason });
      await this.#o.store.setGatewayCheck(row.id, new Date(this.#o.now()).toISOString(), reason ? GATEWAY_CHECK_FAILED : undefined);
      return view((await this.#o.store.getGateway(row.id))!);
    }, () => owner);
  }

  /** The gateway a token belongs to (a gateway's own calls: activity, self). */
  async byToken(authorization: string | undefined): Promise<GatewayRow> {
    const token = /^Bearer\s+(islw_\S+)$/i.exec(authorization ?? "")?.[1];
    const row = token ? await this.#o.store.gatewayByTokenHash(sha256Hex(token)) : undefined;
    if (!row) throw new IsletError("unauthorized", "invalid gateway token");
    return row;
  }

  /** What a gateway started with its token needs: its id, who signs, and where its keys are. */
  async self(authorization: string | undefined): Promise<{ id: string; issuer: string; jwksUrl: string; hostSuffix?: string }> {
    const row = await this.byToken(authorization);
    const issuer = this.#o.publicUrl;
    return { id: row.id, issuer, jwksUrl: `${issuer.replace(/\/$/, "")}/.well-known/jwks.json`, ...(row.hostSuffix ? { hostSuffix: row.hostSuffix } : {}) };
  }

  /**
   * For a provider: the gateway `id`, when the user may attach it: theirs, or an org's they are an owner or
   * admin of (what an org's gateway serves is the org's admins' to decide). Anyone else, a plain member
   * included, reads it as not there.
   */
  async attachable(user: Principal, id: string): Promise<void> {
    const row = await this.#o.store.getGateway(id);
    if (!row || !(await this.#mayUse(user.id, row))) throw new IsletError("invalid_spec", `no gateway ${id} you can attach; register one with POST /v1/gateways`, { path: "gateway" });
  }

  /** Whether `owner`'s providers may go through gateway `row`: their own, or an org's they administer now. */
  async #mayUse(owner: string, row: GatewayRow): Promise<boolean> {
    if (row.owner === owner) return true;
    const slug = orgSlugOf(row.owner);
    const role = slug === undefined ? undefined : (await this.#o.orgs.memberships(owner)).get(slug);
    return role === "owner" || role === "admin";
  }

  /**
   * The gateway connect uses for `owner`'s provider, refusing (backend_unavailable) until a check has worked,
   * and once its owner may no longer use it (no longer an admin of the org it is registered to).
   */
  async usable(id: string, provider: string, owner: string): Promise<GatewayRow> {
    const row = await this.#o.store.getGateway(id);
    if (!row) throw new IsletError("backend_unavailable", `provider ${provider} names gateway ${id}, which is gone; attach another or none`);
    if (!(await this.#mayUse(owner, row))) throw new IsletError("backend_unavailable", `provider ${provider} names gateway ${id}, which you may no longer use; attach another or none`);
    if ((await this.#agents([row.id])).has(row.id)) return row;
    if (!row.verifiedAt) throw new IsletError("backend_unavailable", `gateway ${id} has not passed a check yet; start it, then check it (POST /v1/gateways/${id}:check)`);
    if (row.lastError) throw new IsletError("backend_unavailable", `gateway ${id} failed its last check (${row.lastError}); fix it, then check it again`);
    return row;
  }

  /** Someone left org `slug`: their providers stop going through its gateways. */
  async left(slug: string, member: string): Promise<void> {
    await this.#o.store.detachGatewaysOf(orgOwner(slug), member);
  }

  /** The gateway's own registration, or an org's the caller administers; anyone else gets not found. */
  async #manage(user: Principal, id: string): Promise<GatewayRow> {
    const row = await this.#o.store.getGateway(id);
    const slug = row && orgSlugOf(row.owner);
    if (row && row.owner === user.id) return row;
    if (row && slug !== undefined && (await this.#o.orgs.memberships(user.id)).has(slug)) {
      await this.#o.orgs.require(user, slug, "admin");
      return row;
    }
    throw new IsletError("not_found", `no gateway ${id}`);
  }
}

function safeEqual(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

function view(row: GatewayRow, agent?: { id: string; name: string }): GatewayView {
  if (agent) {
    const { lastError: _, ...rest } = view({ ...row, lastError: undefined });
    return { ...rest, verifiedAt: row.verifiedAt ?? row.createdAt, agent };
  }
  return {
    id: row.id,
    url: row.url,
    ...(row.hostSuffix ? { hostSuffix: row.hostSuffix } : {}),
    owner: orgSlugOf(row.owner) ?? row.owner,
    createdAt: row.createdAt,
    ...(row.verifiedAt && !row.lastError ? { verifiedAt: row.verifiedAt } : {}),
    ...(row.lastError ? { lastError: row.lastError } : {}),
  };
}
