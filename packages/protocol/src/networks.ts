import { z } from "zod";
import { EnvironmentName } from "./api.ts";
import { PortNumber } from "./ports.ts";

/**
 * Environment networks (next.md section 19): a named group of environments, owned by a person or an org,
 * whose members reach each other's published ports by name, on any provider. The control runtimes carry the
 * bytes, directly when both ends share a private network, else relayed through the gateway, and encrypted end
 * to end (Noise) so neither the gateway nor the private network sees them. docs/architecture.md, "Environment
 * networks", has the whole design.
 */

/** A network's name: what peers' names end in (`<env>.<network>.hangar`), so DNS-label shaped. */
export const NetworkName = EnvironmentName;
export type NetworkName = z.infer<typeof NetworkName>;

/** The domain every peer name ends in. */
export const NETWORK_DOMAIN = "hangar";
/** A peer's name inside the others: `<env-name>.<network>.hangar`. */
export const peerHost = (env: string, network: string) => `${env}.${network}.${NETWORK_DOMAIN}`;

/** POST /v1/networks. `org` makes it the org's (its slug), which needs that org's admin role. */
export const CreateNetworkRequest = z.object({ name: NetworkName, org: z.string().optional() });
export type CreateNetworkRequest = z.input<typeof CreateNetworkRequest>;

/** POST /v1/networks/{id}/members: an environment by name, `owner/name` or envId. Needs the admin role on it. */
export const AddNetworkMemberRequest = z.object({ env: z.string().min(1) });
export type AddNetworkMemberRequest = z.infer<typeof AddNetworkMemberRequest>;

/**
 * POST /v1/environments/{id}/network-ports: let the other members of one of the environment's networks reach this
 * port. `network` is that network's name, `owner/name` or id; it may be left out when the environment is in one
 * network only. A port published to one network is not reachable from another.
 */
export const PublishNetworkPortRequest = z.object({ port: PortNumber, network: z.string().min(1).max(200).optional() });
export type PublishNetworkPortRequest = z.infer<typeof PublishNetworkPortRequest>;

/** GET /v1/environments/{id}/network-ports (and the answer to POST and DELETE): what it publishes, per network. */
export const NetworkPortList = z.object({
  /** Every port it publishes to some network. */
  items: z.array(z.number().int()),
  /** Each network it is in, with the ports published to it. */
  networks: z.array(z.object({ id: z.string(), name: z.string(), org: z.string().optional(), ports: z.array(z.number().int()) })).default([]),
});
export type NetworkPortList = z.infer<typeof NetworkPortList>;

/** How a pair of members reach each other: over a private network they share, or through the gateway. */
export const NetworkPath = z.enum(["direct", "relay"]);
export type NetworkPath = z.infer<typeof NetworkPath>;

/**
 * Where a member's peer names are: `hosts` (written to /etc/hosts, so every program resolves them) or `file`
 * (only in the file `HANGAR_PEERS` names and `hangar network hosts`, when the environment cannot write
 * /etc/hosts, as under OpenShift's restricted SCC). Absent until its control runtime has said.
 */
export const PeerNames = z.enum(["hosts", "file"]);
export type PeerNames = z.infer<typeof PeerNames>;

export const NetworkMember = z.object({
  envId: z.string(),
  name: z.string(),
  /** `owner/name` for someone else's environment; the name alone for the network owner's. */
  ref: z.string(),
  /** Its name inside the other members. */
  host: z.string(),
  /** Its ports the other members of this network may reach. */
  ports: z.array(z.number().int()),
  /** Its provider's name; shown so people can see why a pair is relayed. */
  provider: z.string(),
  /** Whether its control runtime has joined (registered its key with the broker since it last started). */
  joined: z.boolean(),
  names: PeerNames.optional(),
  addedAt: z.string(),
});
export type NetworkMember = z.infer<typeof NetworkMember>;

/** A pair's path as the dialing side last saw it, with the round trip it measured. */
export const NetworkPair = z.object({
  from: z.string(),
  to: z.string(),
  path: NetworkPath,
  latencyMs: z.number().nonnegative().optional(),
  /** Why it is relayed when the pair could be direct (both providers share a private network), in the runtime's words. */
  reason: z.string().optional(),
  at: z.string(),
});
export type NetworkPair = z.infer<typeof NetworkPair>;

export const Network = z.object({
  id: z.string(),
  name: z.string(),
  /** A user id, or `org:<slug>`. */
  owner: z.string(),
  org: z.string().optional(),
  createdAt: z.string(),
  members: z.array(NetworkMember).default([]),
  /** Each pair that has talked, by envIds (GET /v1/networks/{id} only). */
  pairs: z.array(NetworkPair).optional(),
});
export type Network = z.infer<typeof Network>;

export const NetworkList = z.object({ items: z.array(Network) });
export type NetworkList = z.infer<typeof NetworkList>;

/**
 * A way to reach a peer's control runtime, with the token for it: a broker-signed assertion whose audience is
 * the peer, whose subject is `env:<the caller's envId>` and whose scope (`control: peer`) opens only a peer
 * channel. Through the gateway it goes in `Authorization`; on a direct dial, in `X-Hangar-Assertion`, which the
 * gateway would have set.
 */
export const PeerRoute = z.object({ url: z.string(), token: z.string(), expiresAt: z.string() });
export type PeerRoute = z.infer<typeof PeerRoute>;

/** One peer as its control runtime needs it (GET /v1/environment/network). */
export const EnvironmentPeer = z.object({
  envId: z.string(),
  network: z.string(),
  host: z.string(),
  /** Its loopback address inside this environment (`127.77.x.y`), so ports keep their real numbers. */
  address: z.string(),
  /** Its ports this environment may reach: those it published to this network. */
  ports: z.array(z.number().int()),
  /**
   * This environment's own ports the peer may reach: those published to this network. Absent from a broker before
   * ports were published per network, when `published` is what every peer may reach.
   */
  allowed: z.array(z.number().int()).optional(),
  /** Its control runtime's Noise static public key (X25519, base64url); absent until it has registered one. */
  key: z.string().optional(),
  relay: PeerRoute.optional(),
  /** Addresses on a private network both providers say they share, best first; the runtime tries them before the relay. */
  direct: z.array(PeerRoute).default([]),
});
export type EnvironmentPeer = z.infer<typeof EnvironmentPeer>;

/** GET /v1/environment/network: what an environment's control runtime keeps in step with. */
export const EnvironmentNetwork = z.object({
  envId: z.string(),
  /** The networks it is in, by name. */
  networks: z.array(z.string()),
  /** Its own ports some peer may reach (each peer's `allowed` says which). */
  published: z.array(z.number().int()),
  peers: z.array(EnvironmentPeer),
  /** Ask again within this many seconds (tokens last 15 minutes; membership changes show up at the next ask). */
  refreshSeconds: z.number().int().positive(),
});
export type EnvironmentNetwork = z.infer<typeof EnvironmentNetwork>;

/** PUT /v1/environment/network: the control runtime's static key and where its peer names are. */
export const EnvironmentNetworkJoin = z.object({
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "an X25519 public key, base64url"),
  names: PeerNames,
});
export type EnvironmentNetworkJoin = z.infer<typeof EnvironmentNetworkJoin>;

/** POST /v1/environment/network/paths: what the dialing side measured, per peer it dialed. */
export const EnvironmentPathReport = z.object({
  items: z
    .array(z.object({ envId: z.string(), path: NetworkPath, latencyMs: z.number().nonnegative().max(600_000).optional(), reason: z.string().max(300).optional() }))
    .max(256),
});
export type EnvironmentPathReport = z.infer<typeof EnvironmentPathReport>;

/** The first loopback block peers' addresses come from (127.77.0.0/16); binding one needs no root. */
export const PEER_ADDRESS_PREFIX = "127.77.";
/**
 * The n-th loopback address an environment gives its peers (0 is 127.77.0.1; .0 and .255 are skipped). Each
 * environment numbers its own peers, so an address is unique inside it and stays while the pair does.
 */
export function peerAddress(index: number): string {
  return `${PEER_ADDRESS_PREFIX}${Math.floor(index / 254)}.${(index % 254) + 1}`;
}
/** How many peer addresses one environment can have. */
export const PEER_ADDRESSES = 254 * 256;
