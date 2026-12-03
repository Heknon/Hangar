import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { GatewayRequest, HangarError, type GatewayCreated, type GatewayView } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { addSecrets } from "@hangar/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { Signer } from "./keys.ts";
import { orgOwner, orgSlugOf, type Orgs } from "./orgs.ts";
import type { GatewayRow, Store } from "./store.ts";

/** What a registered gateway's activity token starts with, so it is never taken for a user's API token. */
export const GATEWAY_TOKEN_PREFIX = "hgw_";
/** The audience of the broker's check token: never an envId, so it opens no environment. */
export const CHECK_AUDIENCE = "hangar-gateway-check";
/** Where a gateway answers the broker's check. */
export const CHECK_PATH = "/.hangar/check";

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

/** The gateway's answer to a check: the nonce, keyed by (the hash of) its token, which only it and the broker hold. */
export const checkProof = (tokenHash: string, nonce: string) => createHmac("sha256", tokenHash).update(`hangar gateway check\0${nonce}`).digest("base64url");

/**
 * Gateways people run themselves (next.md section 11, bring-your-own gateway): registered to a user or an
 * org, attached to their own providers, and reached by connect in place of the broker's. Each gets a token
 * (`hgw_…`, shown once, stored hashed) it reports activity with; connect's tokens for its environments carry
 * its id as `gw`, so a token minted for one gateway is refused by every other, the broker's included.
 * Connect uses a gateway only after a signed round trip (`:check`) has worked, and stops when one fails.
 */
export class Gateways {
  readonly #o: { store: Store; audited: Audited; orgs: Orgs; signer: Signer; publicUrl: string; now: () => number; fetch: typeof fetch };

  constructor(options: { store: Store; audited: Audited; orgs: Orgs; signer: Signer; publicUrl: string; now: () => number; fetch?: typeof fetch }) {
    this.#o = { ...options, fetch: options.fetch ?? fetch };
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
      return { ...view(row), token, command: `HANGAR_GATEWAY_TOKEN=<token> hangar gateway start --broker ${broker} --listen 0.0.0.0:8081` };
    }, () => owner);
  }

  /** The caller's gateways and those of the orgs they are in. */
  async list(user: Principal): Promise<GatewayView[]> {
    const orgs = [...(await this.#o.orgs.memberships(user.id)).keys()].map(orgOwner);
    return (await this.#o.store.gatewaysOf([user.id, ...orgs])).map(view);
  }

  async delete(user: Principal, id: string): Promise<void> {
    let owner: string | undefined;
    await this.#o.audited(user.id, `gateways.delete:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      const providers = await this.#o.store.providersOnGateway(row.id);
      if (providers.length) throw new HangarError("conflict", `gateway ${id} is attached to provider${providers.length === 1 ? "" : "s"} ${providers.join(", ")}; detach ${providers.length === 1 ? "it" : "them"} first`);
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
      const nonce = randomBytes(16).toString("base64url");
      const token = await this.#o.signer.sign({ envId: CHECK_AUDIENCE, user: user.id, upstream: "http://check.invalid", runtime: "check", gw: row.id, nonce }, new Date(this.#o.now() + 60_000));
      let error: string | undefined;
      try {
        const response = await this.#o.fetch(`${row.url}${CHECK_PATH}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000), redirect: "manual" });
        const body = (await response.json().catch(() => ({}))) as { gateway?: unknown; proof?: unknown };
        if (response.status === 401) error = "the gateway refused the check: it runs with another registration's token, or does not trust this broker's keys";
        else if (!response.ok) error = `the gateway answered ${response.status}`;
        else if (body.gateway !== row.id) error = "the gateway answered for another registration; start it with this gateway's token";
        else if (typeof body.proof !== "string" || !safeEqual(body.proof, checkProof(row.tokenHash, nonce))) error = "the gateway could not prove it holds this registration's token";
      } catch (cause) {
        error = `the gateway did not answer at ${row.url}: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
      await this.#o.store.setGatewayCheck(row.id, new Date(this.#o.now()).toISOString(), error);
      return view((await this.#o.store.getGateway(row.id))!);
    }, () => owner);
  }

  /** The gateway a token belongs to (a gateway's own calls: activity, self). */
  async byToken(authorization: string | undefined): Promise<GatewayRow> {
    const token = /^Bearer\s+(hgw_\S+)$/i.exec(authorization ?? "")?.[1];
    const row = token ? await this.#o.store.gatewayByTokenHash(sha256Hex(token)) : undefined;
    if (!row) throw new HangarError("unauthorized", "invalid gateway token");
    return row;
  }

  /** What a gateway started with its token needs: its id, who signs, and where its keys are. */
  async self(authorization: string | undefined): Promise<{ id: string; issuer: string; jwksUrl: string; hostSuffix?: string }> {
    const row = await this.byToken(authorization);
    const issuer = this.#o.publicUrl;
    return { id: row.id, issuer, jwksUrl: `${issuer.replace(/\/$/, "")}/.well-known/jwks.json`, ...(row.hostSuffix ? { hostSuffix: row.hostSuffix } : {}) };
  }

  /** For a provider: the gateway `id`, when the user may attach it (theirs, or an org's they are in). */
  async attachable(user: Principal, id: string): Promise<void> {
    const row = await this.#o.store.getGateway(id);
    const slug = row && orgSlugOf(row.owner);
    const mine = row && (row.owner === user.id || (slug !== undefined && (await this.#o.orgs.memberships(user.id)).has(slug)));
    if (!mine) throw new HangarError("invalid_spec", `no gateway ${id}; register one with POST /v1/gateways`, { path: "gateway" });
  }

  /** The gateway connect uses for a provider, refusing (backend_unavailable) until a check has worked. */
  async usable(id: string, provider: string): Promise<GatewayRow> {
    const row = await this.#o.store.getGateway(id);
    if (!row) throw new HangarError("backend_unavailable", `provider ${provider} names gateway ${id}, which is gone; attach another or none`);
    if (!row.verifiedAt) throw new HangarError("backend_unavailable", `gateway ${id} has not passed a check yet; start it, then check it (POST /v1/gateways/${id}:check)`);
    if (row.lastError) throw new HangarError("backend_unavailable", `gateway ${id} failed its last check (${row.lastError}); fix it, then check it again`);
    return row;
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
    throw new HangarError("not_found", `no gateway ${id}`);
  }
}

function safeEqual(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

function view(row: GatewayRow): GatewayView {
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
