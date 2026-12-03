import { randomBytes } from "node:crypto";
import {
  CreatePreviewLinkRequest,
  durationMs,
  ExposePortRequest,
  HangarError,
  PortNumber,
  PREVIEW_LINK_PARAM,
  PREVIEW_LINK_PREFIX,
  previewRuntime,
  type ExposedPort,
  type Policy,
  type PortVisibility,
  type PreviewLink,
  type PreviewLinkInfo,
} from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { addSecrets } from "@hangar/telemetry";
import type { Db } from "./db.ts";
import { sha256Hex } from "./secretbox.ts";

/** A share link lasts this long unless the request says otherwise (next.md section 4). */
export const DEFAULT_LINK_TTL = "1h";

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

type PortRow = {
  env_id: string;
  port: number;
  protocol: "http";
  visibility: PortVisibility;
  source: "forwardPorts" | "user";
  created_at: unknown;
};

type LinkRow = {
  id: string;
  env_id: string;
  port: number;
  created_at: unknown;
  expires_at: unknown;
};

/**
 * An environment's exposed ports and their share links (next.md section 4). A port is previewed through the
 * gateway at the runtime `p<port>`; a link is a secret only its hash of is kept, which the gateway redeems for a
 * short-lived token to that one preview. Authorization is the broker's (`#verb`): these methods take an
 * environment the caller may already use.
 */
export class Ports {
  readonly #db: Db;
  readonly #policy: Policy;
  readonly #now: () => number;
  readonly #url: (envId: string, runtime: string) => Promise<string>;
  /** Whether previews have their own origin (gatewayHostSuffix): share links need one. */
  readonly #hostRouting: boolean;

  constructor(options: { db: Db; policy: Policy; now: () => number; gatewayUrl: (envId: string, runtime: string) => Promise<string>; hostRouting: boolean }) {
    this.#db = options.db;
    this.#policy = options.policy;
    this.#now = options.now;
    this.#url = options.gatewayUrl;
    this.#hostRouting = options.hostRouting;
  }

  /** The preview's URL, without a token: at the gateway that serves the environment. */
  url(envId: string, port: number): Promise<string> {
    return this.#url(envId, previewRuntime(port));
  }

  async list(envId: string): Promise<ExposedPort[]> {
    const { rows } = await this.#db.query<PortRow>("select * from env_ports where env_id = $1 order by port", [envId]);
    const links = await this.#liveLinks(envId);
    return Promise.all(rows.map((row) => this.#view(row, links.filter((link) => link.port === row.port))));
  }

  async get(envId: string, port: number): Promise<ExposedPort | undefined> {
    const { rows } = await this.#db.query<PortRow>("select * from env_ports where env_id = $1 and port = $2", [envId, port]);
    return rows[0] && this.#view(rows[0], await this.#liveLinks(envId, port));
  }

  /**
   * Expose a port (private unless asked otherwise), or change an exposed one's visibility when one is given;
   * back to `private` revokes its links. Exposing an exposed port without a visibility changes nothing.
   */
  async expose(envId: string, user: string, body: unknown, source: "forwardPorts" | "user" = "user"): Promise<ExposedPort> {
    const request = parseOrThrow(ExposePortRequest, body, "request");
    if (request.visibility === "link") this.#linksAllowed();
    await this.#db.query(
      `insert into env_ports (env_id, port, protocol, visibility, source, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (env_id, port) do ${request.visibility === undefined ? "nothing" : "update set visibility = excluded.visibility"}`,
      [envId, request.port, request.protocol, request.visibility ?? "private", source, user, new Date(this.#now()).toISOString()],
    );
    if (request.visibility === "private") await this.revokeLinks(envId, request.port);
    return (await this.get(envId, request.port))!;
  }

  /**
   * `devcontainer.json`'s forwardPorts, exposed privately at create: numbers, and strings naming a port on this
   * machine (`"3000"`, `"localhost:3000"`). Another host's port (`"db:5432"`), a port out of range and control's
   * own are left out: a preview reaches the environment's own loopback only.
   */
  async exposeForwarded(envId: string, user: string, forwardPorts: unknown): Promise<number[]> {
    const ports = forwardedPorts(forwardPorts);
    for (const port of ports) await this.expose(envId, user, { port, visibility: "private" }, "forwardPorts");
    return ports;
  }

  /** Close a port: its previews stop answering (a link at once, a token within its lifetime) and its links go. `ref` names it in errors. */
  async close(envId: string, port: number, ref = envId): Promise<void> {
    const { rows } = await this.#db.query("delete from env_ports where env_id = $1 and port = $2 returning port", [envId, port]);
    if (!rows.length) throw notExposed(ref, port);
  }

  /** Every port of an environment that is deleted: nothing of it can be previewed any more. */
  async forget(envId: string): Promise<void> {
    await this.#db.query("delete from env_ports where env_id = $1", [envId]);
  }

  async createLink(envId: string, user: string, port: number, body: unknown, ref = envId): Promise<PreviewLink> {
    const request = parseOrThrow(CreatePreviewLinkRequest, body ?? {}, "request");
    this.#linksAllowed();
    const exposed = await this.get(envId, port);
    if (!exposed) throw notExposed(ref, port);
    if (exposed.visibility !== "link") {
      throw new HangarError("conflict", `port ${port} is private, so it takes no share links; expose it with visibility link first (hangar port preview ${ref} ${port} --link 1h)`, { path: "visibility" });
    }
    const ttl = durationMs(request.expiresIn ?? DEFAULT_LINK_TTL);
    const max = durationMs(this.#policy.ports.linkMaxTtl);
    if (ttl > max) throw new HangarError("policy_denied", `a share link may last at most ${this.#policy.ports.linkMaxTtl} (policy ports.linkMaxTtl)`, { path: "expiresIn" });
    const secret = `${PREVIEW_LINK_PREFIX}${randomBytes(32).toString("base64url")}`;
    addSecrets([secret]);
    const id = `lnk-${randomBytes(6).toString("hex")}`;
    const createdAt = new Date(this.#now()).toISOString();
    const expiresAt = new Date(this.#now() + ttl).toISOString();
    await this.#db.query(
      "insert into env_port_links (id, env_id, port, secret_hash, created_by, created_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7)",
      [id, envId, port, sha256Hex(secret), user, createdAt, expiresAt],
    );
    const url = new URL((await this.url(envId, port)).replace(/^ws/, "http"));
    url.searchParams.set(PREVIEW_LINK_PARAM, secret);
    return { id, port, createdAt, expiresAt, url: url.toString() };
  }

  /** Revoke every live link to a port; the gateway stops taking them within its cache's lifetime (30 s). */
  async revokeLinks(envId: string, port: number): Promise<number> {
    const { rows } = await this.#db.query(
      "update env_port_links set revoked_at = $3 where env_id = $1 and port = $2 and revoked_at is null and expires_at > $3 returning id",
      [envId, port, new Date(this.#now()).toISOString()],
    );
    return rows.length;
  }

  /** Revoke every live link `user` made to `envId`, when they may no longer make them; the ids, for the gateways. */
  async revokeLinksBy(envId: string, user: string): Promise<string[]> {
    const { rows } = await this.#db.query<{ id: string }>(
      "update env_port_links set revoked_at = $3 where env_id = $1 and created_by = $2 and revoked_at is null and expires_at > $3 returning id",
      [envId, user, new Date(this.#now()).toISOString()],
    );
    return rows.map((row) => row.id);
  }

  /**
   * The link a secret names, if it opens `port` of `envId` now: not expired or revoked, its port still exposed
   * with visibility link, and links still allowed by policy. Undefined otherwise, without saying which.
   */
  async redeem(envId: string, port: number, secret: string): Promise<{ id: string; expiresAt: string; createdBy: string } | undefined> {
    if (!this.#policy.ports.links || !this.#hostRouting || !secret.startsWith(PREVIEW_LINK_PREFIX)) return undefined;
    const { rows } = await this.#db.query<LinkRow & { created_by: string }>(
      `select l.id, l.env_id, l.port, l.created_at, l.expires_at, l.created_by from env_port_links l
       join env_ports p on p.env_id = l.env_id and p.port = l.port
       where l.secret_hash = $1 and l.env_id = $2 and l.port = $3 and l.revoked_at is null and l.expires_at > $4 and p.visibility = 'link'`,
      [sha256Hex(secret), envId, port, new Date(this.#now()).toISOString()],
    );
    const row = rows[0];
    return row && { id: row.id, expiresAt: iso(row.expires_at), createdBy: row.created_by };
  }

  /**
   * An org lost Team (billing.md "Grace and downgrade"): what anyone but the environment's maker opened of it goes.
   * The ports they exposed are closed, and every live share link that someone else made, or that opens one of
   * those ports, is revoked. The link ids, for the gateways.
   */
  async cutNotMadeBy(envId: string, maker: string): Promise<string[]> {
    const now = new Date(this.#now()).toISOString();
    // The links first: a closed port's go with it (on delete cascade), and the gateways must still hear of them.
    const { rows } = await this.#db.query<{ id: string }>(
      `update env_port_links l set revoked_at = $3 where l.env_id = $1 and l.revoked_at is null and l.expires_at > $3
         and (l.created_by <> $2 or exists (select 1 from env_ports p where p.env_id = l.env_id and p.port = l.port and p.created_by <> $2))
       returning l.id`,
      [envId, maker, now],
    );
    await this.#db.query("delete from env_ports where env_id = $1 and created_by <> $2", [envId, maker]);
    return rows.map((row) => row.id);
  }

  #linksAllowed(): void {
    if (!this.#policy.ports.links) throw new HangarError("policy_denied", "share links are turned off by policy (ports.links); open the preview privately instead", { path: "visibility" });
    // At a path, a preview shares the gateway's origin with every other environment's runtimes there, and a
    // visitor's browser would hand it their cookies for those: only a preview with an origin of its own is shared.
    if (!this.#hostRouting) throw new HangarError("unsupported_field", "share links need previews on their own hostnames, and this Hangar serves them at a path; ask the operator to set gatewayHostSuffix", { path: "visibility" });
  }

  async #liveLinks(envId: string, port?: number): Promise<(PreviewLinkInfo & { port: number })[]> {
    const { rows } = await this.#db.query<LinkRow>(
      `select id, env_id, port, created_at, expires_at from env_port_links where env_id = $1 and revoked_at is null and expires_at > $2 ${port === undefined ? "" : "and port = $3"} order by created_at`,
      [envId, new Date(this.#now()).toISOString(), ...(port === undefined ? [] : [port])],
    );
    return rows.map((row) => ({ id: row.id, port: row.port, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at) }));
  }

  async #view(row: PortRow, links: (PreviewLinkInfo & { port: number })[]): Promise<ExposedPort> {
    return {
      port: row.port,
      protocol: row.protocol,
      visibility: row.visibility,
      url: (await this.url(row.env_id, row.port)).replace(/^ws/, "http"),
      createdAt: iso(row.created_at),
      source: row.source,
      links: links.map(({ id, createdAt, expiresAt }) => ({ id, createdAt, expiresAt })),
    };
  }
}

/**
 * Refuses, at create, a `forwardPorts` entry that is not one of the environment's own ports: a preview reaches
 * the environment's loopback only, so another host's port (`"db:5432"`) or an object would silently be no
 * preview at all. Environments made before keep theirs: `forwardedPorts` skips what it cannot expose.
 */
export function checkForwardPorts(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new HangarError("unsupported_field", "forwardPorts must be a list of ports", { path: "forwardPorts" });
  value.forEach((entry: unknown, i) => {
    const path = `forwardPorts.${i}`;
    const text = typeof entry === "number" ? String(entry) : typeof entry === "string" ? entry : undefined;
    if (text !== undefined && /^[^:]+:\d+$/.test(text) && !/^(localhost|127\.0\.0\.1):/.test(text)) {
      throw new HangarError("unsupported_field", `forwardPorts[${i}] ${JSON.stringify(entry)} is another host's port; Hangar previews the environment's own ports only (3000, "localhost:3000")`, { path });
    }
    const bare = text?.replace(/^(localhost|127\.0\.0\.1):/, "");
    if (bare === undefined || !/^\d+$/.test(bare)) throw new HangarError("unsupported_field", `forwardPorts[${i}] ${JSON.stringify(entry)} is not a port number (3000, or "localhost:3000")`, { path });
    const port = Number(bare);
    if (port < 1 || port > 65_535) throw new HangarError("unsupported_field", `forwardPorts[${i}] ${port} is not a port: ports go from 1 to 65535`, { path });
    const own = PortNumber.safeParse(port);
    if (!own.success) throw new HangarError("unsupported_field", `forwardPorts[${i}]: ${own.error.issues[0]?.message ?? "not a port"}`, { path });
  });
}

/** The ports in a `forwardPorts` value that are this environment's own. */
export function forwardedPorts(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<number>();
  for (const entry of value) {
    const text = typeof entry === "number" ? String(entry) : typeof entry === "string" ? entry.replace(/^(localhost|127\.0\.0\.1):/, "") : "";
    if (!/^\d+$/.test(text)) continue;
    const port = PortNumber.safeParse(Number(text));
    if (port.success) out.add(port.data);
  }
  return [...out];
}

export const notExposed = (env: string, port: number) => new HangarError("not_found", `port ${port} of ${env} is not exposed; preview it first: hangar port preview ${env} ${port}`);
