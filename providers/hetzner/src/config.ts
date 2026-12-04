import { z } from "zod";
import { HangarError, HETZNER_LOCATIONS, HETZNER_NETWORK_ZONES, Region } from "@hangar/protocol";

/** Hetzner's network zones and the locations in each (a private Network spans one zone). */
export const ZONE_LOCATIONS: Record<(typeof HETZNER_NETWORK_ZONES)[number], readonly (typeof HETZNER_LOCATIONS)[number][]> = {
  "eu-central": ["fsn1", "nbg1", "hel1"],
  "us-east": ["ash"],
  "us-west": ["hil"],
  "ap-southeast": ["sin"],
};

/**
 * Each location in Hangar's portable words (next.md section 9, "Placement"): what a spec's `region: eu-de`
 * means here. Falkenstein and Nuremberg are both `eu-de`.
 */
export const PORTABLE_LOCATIONS: Record<string, string> = { fsn1: "eu-de", nbg1: "eu-de", hel1: "eu-fi", ash: "us-east", hil: "us-west", sin: "asia-sg" };

const Cidr = z.string().regex(/^[0-9a-fA-F:.]+\/\d{1,3}$/, "expected a CIDR like 203.0.113.7/32 or 2001:db8::/64");

export const HetznerConfig = z.strictObject({
  /** The zone environments run in; a private Network (address modes ipv6 and private) spans one zone. */
  networkZone: z.enum(HETZNER_NETWORK_ZONES).default("eu-central"),
  /** The locations to use, in order of preference; empty: every location of the zone. */
  locations: z.array(z.enum(HETZNER_LOCATIONS)).default([]),
  /**
   * Who may reach the servers' SSH and published ports through the Hetzner Firewall: the broker's and the
   * gateway's addresses. Nothing else is let in.
   */
  allowFrom: z.array(Cidr).min(1),
  /**
   * `ipv4`: each server gets a primary IPv4 (and IPv6) address, released when the server is deleted (park).
   * `ipv6`: IPv6 only, plus a private Network whose small NAT server gives every environment IPv4 egress.
   * `private`: no public address at all, the broker reaches the private Network (a VPN, or a server in it).
   */
  address: z.enum(["ipv4", "ipv6", "private"]).default("ipv4"),
  /** The server image (Hetzner's name, the same on x86 and Arm). */
  image: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/).default("ubuntu-24.04"),
  /** Prefix of every resource's name, label and docker name, so two providers can share a project. */
  namePrefix: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/).default("hangar"),
  /** The bundle image the servers' container engine pulls (the docker provider's bundleImage). */
  bundleImage: z.string().optional(),
  /** A bundle directory on the server instead (tests, or an image that carries one). */
  bundleDir: z.string().optional(),
  /** The data volume's size when the spec asks for none (Hetzner's smallest is 10 GB). */
  diskGb: z.number().int().min(10).max(10_240).default(20),
  /** The hcloud API (a fake's in tests). */
  endpoint: z.url().default("https://api.hetzner.cloud/v1"),
  /** The private Network's range (address modes ipv6 and private); its first subnet is the zone's. */
  networkRange: z.string().regex(/^10\.\d{1,3}\.0\.0\/16$/).default("10.88.0.0/16"),
  /** The NAT server's size. */
  natType: z.string().regex(/^[a-z0-9]{2,16}$/).default("cx22"),
  /** How long the NAT server outlives the last environment that needs it. */
  natIdleMs: z.number().int().nonnegative().default(15 * 60_000),
  /** The local `ssh` binary. */
  sshBin: z.string().default("ssh"),
  /** The servers' SSH port (a fake's in tests). */
  sshPort: z.number().int().min(1).max(65535).default(22),
  /** Where the provider keeps its derived keys, known hosts and control sockets; short (socket paths are limited). */
  stateDir: z.string().optional(),
  /**
   * Environment networks (next.md section 19): with address modes ipv6 and private every server is in the
   * provider's private Network, so environments here dial each other's control runtime at its private address.
   */
  directNetwork: z.boolean().default(true),
  /** How often a wait polls Hetzner. */
  pollMs: z.number().int().positive().default(3000),
  /** How long lists are shared between status calls, so a busy console stays well under the rate limit. */
  listCacheMs: z.number().int().nonnegative().default(10_000),
  /** How long a server may take to boot and finish its setup before its create fails. */
  bootTimeoutMs: z.number().int().positive().default(10 * 60_000),
  /** How long one command over SSH may run. */
  commandTimeoutMs: z.number().int().positive().default(15 * 60_000),
  /** How long delete waits for a volume to detach before it leaves the rest to the reaper. */
  detachTimeoutMs: z.number().int().positive().default(3 * 60_000),
});
export type HetznerConfig = z.output<typeof HetznerConfig>;
export type HetznerConfigInput = z.input<typeof HetznerConfig>;

export function parseConfig(input: unknown): HetznerConfig {
  const parsed = HetznerConfig.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HangarError("invalid_spec", `hetzner provider config: ${issue.path.join(".")}: ${issue.message}`);
  }
  const config = parsed.data;
  if (!config.bundleImage && !config.bundleDir) throw new HangarError("invalid_spec", "hetzner provider config: set bundleImage (or bundleDir)");
  if (config.bundleImage && config.bundleDir) throw new HangarError("invalid_spec", "hetzner provider config: set bundleImage or bundleDir, not both");
  const outside = config.locations.filter((location) => !ZONE_LOCATIONS[config.networkZone].includes(location));
  if (outside.length) throw new HangarError("invalid_spec", `hetzner provider config: ${outside.join(", ")} is not in the ${config.networkZone} zone`);
  return config;
}

/** The locations environments may run in, in order of preference. */
export const locationsOf = (config: Pick<HetznerConfig, "networkZone" | "locations">): string[] => (config.locations.length ? [...config.locations] : [...ZONE_LOCATIONS[config.networkZone]]);

/** The regions a spec may ask for here: each location's portable name (`eu-de`, which also meets `eu`), then its own. */
export function offeredRegions(locations: readonly string[]): string[] {
  const names = new Set<string>();
  for (const location of locations) {
    const portable = PORTABLE_LOCATIONS[location];
    if (portable) names.add(portable);
  }
  for (const location of locations) names.add(location);
  return [...names].filter((r) => Region.safeParse(r).success);
}

/** The locations a spec's region (portable, a parent like `eu`, or a location's own name) admits, in preference order. */
export function locationsFor(region: string | undefined, locations: readonly string[]): string[] {
  if (!region) return [...locations];
  return locations.filter((location) => location === region || PORTABLE_LOCATIONS[location] === region || PORTABLE_LOCATIONS[location]?.startsWith(`${region}-`));
}
