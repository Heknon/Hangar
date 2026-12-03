import { randomBytes } from "node:crypto";
import { HangarError, PEER_ADDRESSES, peerAddress, type NetworkPair, type NetworkPath, type PeerNames } from "@hangar/protocol";
import type { Db } from "./db.ts";

/**
 * Environment networks' records (next.md section 19; docs/architecture.md, "Environment networks"): networks, their
 * members (by envId, so a move keeps them), the ports each environment publishes to each network, each member's
 * control runtime key, the loopback address each environment gives each peer, and each pair's last path. Who may do
 * what is the broker's (Broker.*Network*); these methods take what it has already allowed.
 */

const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

export interface NetworkRow {
  id: string;
  name: string;
  owner: string;
  createdBy: string;
  createdAt: string;
}

export interface MemberRow {
  networkId: string;
  envId: string;
  addedBy: string;
  addedAt: string;
}

export interface KeyRow {
  envId: string;
  key: string;
  names: PeerNames;
  joinedAt: string;
}

type Raw = Record<string, unknown>;
const network = (row: Raw): NetworkRow => ({ id: String(row.id), name: String(row.name), owner: String(row.owner), createdBy: String(row.created_by), createdAt: iso(row.created_at) });
const member = (row: Raw): MemberRow => ({ networkId: String(row.network_id), envId: String(row.env_id), addedBy: String(row.added_by), addedAt: iso(row.added_at) });

export class Networks {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(options: { db: Db; now: () => number }) {
    this.#db = options.db;
    this.#now = options.now;
  }

  async create(owner: string, createdBy: string, name: string): Promise<NetworkRow> {
    const id = `net-${randomBytes(8).toString("hex")}`;
    const { rows } = await this.#db.query<Raw>(
      "insert into networks (id, name, owner, created_by, created_at) values ($1, $2, $3, $4, $5) on conflict (owner, name) do nothing returning *",
      [id, name, owner, createdBy, new Date(this.#now()).toISOString()],
    );
    if (!rows[0]) throw new HangarError("conflict", `there is already a network named ${name}`, { path: "name" });
    return network(rows[0]);
  }

  async get(id: string): Promise<NetworkRow | undefined> {
    const { rows } = await this.#db.query<Raw>("select * from networks where id = $1", [id]);
    return rows[0] && network(rows[0]);
  }

  async byName(owner: string, name: string): Promise<NetworkRow | undefined> {
    const { rows } = await this.#db.query<Raw>("select * from networks where owner = $1 and name = $2", [owner, name]);
    return rows[0] && network(rows[0]);
  }

  /** The networks these owners (a person and their orgs) have, by name. */
  async ownedBy(owners: readonly string[]): Promise<NetworkRow[]> {
    const { rows } = await this.#db.query<Raw>("select * from networks where owner = any($1::text[]) order by owner, name", [[...owners]]);
    return rows.map(network);
  }

  /** The networks an environment is in. */
  async of(envId: string): Promise<NetworkRow[]> {
    const { rows } = await this.#db.query<Raw>("select n.* from networks n join network_members m on m.network_id = n.id where m.env_id = $1 order by n.name", [envId]);
    return rows.map(network);
  }

  /** Deletes the network; its members' envIds, so their peers can be told. */
  async delete(id: string): Promise<string[]> {
    const members = (await this.members(id)).map((m) => m.envId);
    await this.#db.query("delete from networks where id = $1", [id]);
    await this.#db.query("delete from network_paths where from_env = any($1::text[]) and not exists (select 1 from network_members a join network_members b on a.network_id = b.network_id where a.env_id = from_env and b.env_id = to_env)", [members]);
    return members;
  }

  async members(networkId: string): Promise<MemberRow[]> {
    const { rows } = await this.#db.query<Raw>("select * from network_members where network_id = $1 order by added_at, env_id", [networkId]);
    return rows.map(member);
  }

  /** Every member of the given networks. */
  async membersOf(networkIds: readonly string[]): Promise<MemberRow[]> {
    if (!networkIds.length) return [];
    const { rows } = await this.#db.query<Raw>("select * from network_members where network_id = any($1::text[]) order by added_at, env_id", [[...networkIds]]);
    return rows.map(member);
  }

  async add(networkId: string, envId: string, by: string): Promise<boolean> {
    const { rows } = await this.#db.query<Raw>(
      "insert into network_members (network_id, env_id, added_by, added_at) values ($1, $2, $3, $4) on conflict do nothing returning env_id",
      [networkId, envId, by, new Date(this.#now()).toISOString()],
    );
    return rows.length > 0;
  }

  /** Takes the environment out of the network; whether it was in it. Its addresses for that network's peers go too. */
  async remove(networkId: string, envId: string): Promise<boolean> {
    const { rows } = await this.#db.query<Raw>("delete from network_members where network_id = $1 and env_id = $2 returning env_id", [networkId, envId]);
    await this.#db.query("delete from network_addresses where network_id = $1 and (env_id = $2 or peer_env_id = $2)", [networkId, envId]);
    await this.#db.query("delete from network_ports where network_id = $1 and env_id = $2", [networkId, envId]);
    return rows.length > 0;
  }

  /** Everything about a deleted environment: its memberships, ports, key, addresses and paths. Its networks' ids. */
  async forget(envId: string): Promise<string[]> {
    const { rows } = await this.#db.query<Raw>("delete from network_members where env_id = $1 returning network_id", [envId]);
    await this.#db.query("delete from network_ports where env_id = $1", [envId]);
    await this.#db.query("delete from network_keys where env_id = $1", [envId]);
    await this.#db.query("delete from network_addresses where env_id = $1 or peer_env_id = $1", [envId]);
    await this.#db.query("delete from network_paths where from_env = $1 or to_env = $1", [envId]);
    return rows.map((row) => String(row.network_id));
  }

  /** The ports published in these networks, keyed `<networkId> <envId>`. */
  async portsIn(networkIds: readonly string[]): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (!networkIds.length) return out;
    const { rows } = await this.#db.query<Raw>("select network_id, env_id, port from network_ports where network_id = any($1::text[]) order by port", [[...networkIds]]);
    for (const row of rows) {
      const key = `${String(row.network_id)} ${String(row.env_id)}`;
      out.set(key, [...(out.get(key) ?? []), Number(row.port)]);
    }
    return out;
  }

  /** The ports `envId` publishes, by network id. */
  async portsByNetwork(envId: string): Promise<Map<string, number[]>> {
    const { rows } = await this.#db.query<Raw>("select network_id, port from network_ports where env_id = $1 order by port", [envId]);
    const out = new Map<string, number[]>();
    for (const row of rows) out.set(String(row.network_id), [...(out.get(String(row.network_id)) ?? []), Number(row.port)]);
    return out;
  }

  /** Lets the other members of `networkId` (only) reach `port` on `envId`. */
  async publish(networkId: string, envId: string, port: number, by: string): Promise<void> {
    await this.#db.query(
      "insert into network_ports (network_id, env_id, port, created_by, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing",
      [networkId, envId, port, by, new Date(this.#now()).toISOString()],
    );
  }

  /** Stops publishing `port` to `networkId`, or to every network; whether it was published there. */
  async unpublish(envId: string, port: number, networkId?: string): Promise<boolean> {
    const { rows } = networkId
      ? await this.#db.query<Raw>("delete from network_ports where env_id = $1 and port = $2 and network_id = $3 returning port", [envId, port, networkId])
      : await this.#db.query<Raw>("delete from network_ports where env_id = $1 and port = $2 returning port", [envId, port]);
    return rows.length > 0;
  }

  /** The control runtime's key and where it put its peers' names, registered as it starts. */
  async join(envId: string, key: string, names: PeerNames): Promise<void> {
    await this.#db.query(
      "insert into network_keys (env_id, key, names, joined_at) values ($1, $2, $3, $4) on conflict (env_id) do update set key = excluded.key, names = excluded.names, joined_at = excluded.joined_at",
      [envId, key, names, new Date(this.#now()).toISOString()],
    );
  }

  /** A stopped or moved environment's key is no longer its control runtime's: the next one registers its own. */
  async leave(envId: string): Promise<void> {
    await this.#db.query("delete from network_keys where env_id = $1", [envId]);
  }

  async keys(envIds: readonly string[]): Promise<Map<string, KeyRow>> {
    const out = new Map<string, KeyRow>();
    if (!envIds.length) return out;
    const { rows } = await this.#db.query<Raw>("select * from network_keys where env_id = any($1::text[])", [[...envIds]]);
    for (const row of rows) out.set(String(row.env_id), { envId: String(row.env_id), key: String(row.key), names: row.names as PeerNames, joinedAt: iso(row.joined_at) });
    return out;
  }

  /**
   * The loopback address `envId` gives each of its peers (one per peer and network, so a peer in two networks has
   * a name in each), numbering new ones with the smallest free index. Addresses of pairs no longer in a network
   * together are let go first, so the numbers are reused.
   */
  async addresses(envId: string, peers: readonly { peer: string; network: string }[]): Promise<Map<string, string>> {
    return this.#db.transaction(async (tx) => {
      // One environment's numbering at a time, across brokers.
      await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`network-addresses:${envId}`]);
      const wanted = new Set(peers.map((p) => `${p.peer} ${p.network}`));
      const { rows } = await tx.query<Raw>("select peer_env_id, network_id, idx from network_addresses where env_id = $1", [envId]);
      const out = new Map<string, string>();
      const used = new Set<number>();
      for (const row of rows) {
        const key = `${String(row.peer_env_id)} ${String(row.network_id)}`;
        if (!wanted.has(key)) {
          await tx.query("delete from network_addresses where env_id = $1 and peer_env_id = $2 and network_id = $3", [envId, row.peer_env_id, row.network_id]);
          continue;
        }
        used.add(Number(row.idx));
        out.set(key, peerAddress(Number(row.idx)));
      }
      let next = 0;
      for (const key of wanted) {
        if (out.has(key)) continue;
        while (used.has(next)) next++;
        if (next >= PEER_ADDRESSES) throw new HangarError("quota_exceeded", "this environment has as many peers as it can number");
        const [peer, networkId] = key.split(" ") as [string, string];
        await tx.query("insert into network_addresses (env_id, peer_env_id, network_id, idx) values ($1, $2, $3, $4)", [envId, peer, networkId, next]);
        used.add(next);
        out.set(key, peerAddress(next));
      }
      return out;
    });
  }

  async reportPaths(from: string, items: readonly { envId: string; path: NetworkPath; latencyMs?: number | undefined; reason?: string | undefined }[]): Promise<void> {
    const at = new Date(this.#now()).toISOString();
    for (const item of items) {
      await this.#db.query(
        `insert into network_paths (from_env, to_env, path, latency_ms, reason, at) values ($1, $2, $3, $4, $5, $6)
         on conflict (from_env, to_env) do update set path = excluded.path, latency_ms = excluded.latency_ms, reason = excluded.reason, at = excluded.at`,
        [from, item.envId, item.path, item.latencyMs ?? null, item.reason ?? null, at],
      );
    }
  }

  /** The last path each pair among `envIds` reported. */
  async pairs(envIds: readonly string[]): Promise<NetworkPair[]> {
    if (!envIds.length) return [];
    const { rows } = await this.#db.query<Raw>("select * from network_paths where from_env = any($1::text[]) and to_env = any($1::text[]) order by from_env, to_env", [[...envIds]]);
    return rows.map((row) => ({
      from: String(row.from_env),
      to: String(row.to_env),
      path: row.path as NetworkPath,
      ...(row.latency_ms === null || row.latency_ms === undefined ? {} : { latencyMs: Number(row.latency_ms) }),
      ...(row.reason ? { reason: String(row.reason) } : {}),
      at: iso(row.at),
    }));
  }
}
