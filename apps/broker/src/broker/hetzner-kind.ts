import { createHmac } from "node:crypto";
import { HangarError, HETZNER_LOCATIONS, HETZNER_NETWORK_ZONES, HetznerAuth, HetznerProviderSettings, type ProviderKindView, type ProviderPermission } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { Transport } from "@hangar/aws";
import { type HetznerConfigInput, hetznerProvider, OBJECT_STORAGE_LOCATIONS, objectStorageEndpoint, testHetznerConnection, ZONE_LOCATIONS } from "@hangar/provider-hetzner";
import { guardedTransport } from "./identity-kms.ts";
import type { KindContext, KindDefinition, ProviderKindDefinition } from "./provider-kinds.ts";
import type { ProviderAuthRow, ProviderRow, ProviderSettingsRow } from "./store.ts";

/**
 * The `hetzner` kind (next.md section 9, "Hetzner Cloud"): environments on Hetzner Cloud servers in the user's own
 * project, one server and one Volume each. It signs in with a project API token (read and write), stored encrypted
 * like every provider credential. Hetzner has no IAM: the token reaches its whole project, so the setup asks for a
 * project of Hangar's own, and the connection test says what else the project holds.
 *
 * Every hcloud and Object Storage call goes through the outbound guard. Servers are reached over SSH at the
 * addresses Hetzner gives them, with their host keys pinned (the provider's ssh-runner.ts).
 */

export interface HetznerKindOptions {
  /** The hcloud API instead of Hetzner's (tests: a fake's); default broker.yaml's `userProviders.hetzner.endpoint`. */
  endpoint?: string;
  /** Non-public addresses the calls may reach (tests: the fake's loopback); default broker.yaml's. */
  allowPrivate?: string[];
  /** How providers poll and wait, where they keep their SSH state, and which ssh they run (tests: a fake's). */
  tuning?: Partial<Pick<HetznerConfigInput, "pollMs" | "bootTimeoutMs" | "commandTimeoutMs" | "detachTimeoutMs" | "listCacheMs" | "sshBin" | "stateDir">> & { livePricing?: false };
}

type Settings = HetznerProviderSettings;
const settingsOf = (row: Pick<KindDefinition, "settings">) => row.settings as unknown as Settings;

export const HETZNER_PERMISSIONS: ProviderPermission[] = [
  {
    name: "API token (Read & Write)",
    need: "required",
    scope: "account",
    why: "Makes and deletes the environments' servers, Volumes, SSH keys, the firewall and, for IPv6-only or private servers, a Network and its NAT server. Hetzner tokens cannot be narrowed: it reaches the whole project, so give Hangar a project of its own.",
  },
  {
    name: "Object Storage S3 keys",
    need: "disks",
    scope: "account",
    why: "Optional: snapshots, archives and forks of this provider's environments go to your own bucket. Without them they go to the broker's snapshot store.",
  },
];

const zoneOptions: { value: (typeof HETZNER_NETWORK_ZONES)[number]; label: string; hint: string }[] = [
  { value: "eu-central", label: "Europe", hint: "Falkenstein, Nuremberg, Helsinki" },
  { value: "us-east", label: "US East", hint: "Ashburn" },
  { value: "us-west", label: "US West", hint: "Hillsboro" },
  { value: "ap-southeast", label: "Singapore", hint: "Singapore" },
];

export function hetznerKind(options: HetznerKindOptions = {}): ProviderKindDefinition {
  const { livePricing, ...tuning } = options.tuning ?? {};
  const config = (ctx: KindContext) => ctx.config.userProviders.hetzner;
  const endpoint = (ctx: KindContext) => options.endpoint ?? config(ctx).endpoint;
  /** The outbound guard as the client's transport: the address checked is the one dialled, no redirects. */
  const transport = (ctx: KindContext): Transport => guardedTransport(options.allowPrivate ?? config(ctx).allowPrivate);
  /** Each provider's own name in the project (resource names and labels), so two never touch each other's. */
  const prefixOf = (row: Partial<Pick<ProviderRow, "owner" | "name">>, ctx: KindContext) =>
    `h${createHmac("sha256", ctx.secret("hetzner-provider-prefix")).update(`${row.owner ?? ""}\0${row.name ?? ""}`).digest("hex").slice(0, 12)}`;
  const locationsOf = (s: Settings) => (s.locations.length ? s.locations : [...ZONE_LOCATIONS[s.networkZone]]);
  /** The snapshot bucket's endpoint and signing region: the one set, or Object Storage in the zone's first location that has it. */
  const bucketAt = (s: Settings) => {
    if (s.snapshotEndpoint) return { endpoint: s.snapshotEndpoint, region: "us-east-1" };
    const location = locationsOf(s).find((l) => (OBJECT_STORAGE_LOCATIONS as readonly string[]).includes(l)) ?? "fsn1";
    return { endpoint: objectStorageEndpoint(location), region: location };
  };
  const bucketOf = (s: Settings, auth: HetznerAuth, ctx: KindContext) =>
    s.snapshotBucket && auth.s3AccessKeyId && auth.s3SecretAccessKey ? { ...bucketAt(s), bucket: s.snapshotBucket, accessKeyId: auth.s3AccessKeyId, secretAccessKey: auth.s3SecretAccessKey, transport: transport(ctx) } : undefined;

  const view: ProviderKindView = {
    kind: "hetzner",
    label: "Hetzner Cloud",
    description:
      "Hetzner Cloud servers in your own project: one server per environment, with a data Volume that survives pauses. Parking deletes the server and keeps the Volume, so a parked environment costs only its disk. Forks and archives use light snapshots.",
    fields: [
      { key: "auth.token", label: "API token", type: "secret", required: true, code: true, pattern: { regex: "^[A-Za-z0-9]{32,128}$", message: "A Hetzner Cloud API token: letters and digits" }, hint: "Security, API tokens, Generate API token, with Read & Write" },
      { key: "networkZone", label: "Region", type: "choice", default: "eu-central", options: zoneOptions },
      { key: "locations", label: "Locations", type: "list", code: true, hint: `Empty: any location of the region that has the size. Of ${HETZNER_LOCATIONS.join(", ")}`, placeholder: "fsn1, nbg1" },
      {
        key: "allowFrom",
        label: "Allow from",
        type: "list",
        required: true,
        code: true,
        hint: "The public addresses of this Hangar's broker and gateways: the firewall lets only these reach the servers",
        placeholder: "203.0.113.7/32",
      },
      {
        key: "address",
        label: "Addresses",
        type: "choice",
        default: "ipv4",
        options: [
          { value: "ipv4", label: "Public IPv4", hint: "Each server has its own IPv4 address, billed while it exists" },
          { value: "ipv6", label: "IPv6 only", hint: "No IPv4 address per server; a small NAT server gives them IPv4 egress, and environments reach each other directly" },
          // No `private` here: the broker would dial addresses inside a project someone else controls, past the
          // outbound guard. An operator's shared provider (broker.yaml) can use it.
        ],
      },
      { key: "snapshotBucket", label: "Snapshot bucket", type: "text", code: true, pattern: { regex: "^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", message: "A bucket name: lowercase letters, digits, dots and dashes" }, hint: "Optional: Hetzner Object Storage, so snapshots stay in your project", placeholder: "my-hangar-snapshots" },
      { key: "auth.s3AccessKeyId", label: "S3 access key", type: "text", code: true, hint: "Object Storage, Manage credentials, Generate credentials" },
      { key: "auth.s3SecretAccessKey", label: "S3 secret key", type: "secret", code: true },
      { key: "createBucket", label: "Make the bucket", type: "boolean", hint: "The connection test makes it (private, with Hangar's lifecycle rule). One you already own is used as it is" },
      { key: "snapshotEndpoint", label: "S3 endpoint", type: "url", code: true, advanced: true, hint: "Empty: Hetzner Object Storage in your region. Any S3-compatible store works", placeholder: "https://fsn1.your-objectstorage.com" },
      { key: "image", label: "Image", type: "text", code: true, advanced: true, hint: "Empty: ubuntu-24.04", placeholder: "ubuntu-24.04" },
    ],
    setup: {
      title: "Give Hangar a Hetzner Cloud project",
      steps: [
        { text: "Make a new project in the Hetzner Cloud Console for Hangar alone. Hetzner's API tokens cannot be limited: a token reaches every server, Volume and key in its project, so nothing else should live there." },
        { text: "In the project, open Security, API tokens, and generate a token with Read & Write permission. Paste it here: Hangar stores it encrypted and never shows it again." },
        { text: "Optional, for snapshots in your own project: in Object Storage, generate S3 credentials, and name a bucket (Hangar can make it)." },
        { text: "Give the addresses this Hangar connects from (the operator knows them), choose a region, and test the connection: it reads and writes in the project, asks each location what it can make now, and checks the bucket." },
        { text: "A new project's limits are small (a few servers). Ask Hetzner to raise them before many environments run: a create past them is refused." },
      ],
      note: "Hangar labels everything it makes (hangar-managed, hangar-env, an opaque hangar-owner) and removes what it made when an environment is deleted. Hetzner bills a powered-off server in full: parking, the default pause, deletes the server and keeps only its Volume.",
    },
    permissions: HETZNER_PERMISSIONS,
  };

  return {
    view,
    define(input, given) {
      const s = parseOrThrow(HetznerProviderSettings, input, "provider");
      if (!given) throw new HangarError("invalid_spec", "a provider needs credentials (auth)", { path: "auth" });
      const auth = parseOrThrow(HetznerAuth, { method: "token", ...given }, "auth");
      const outside = s.locations.filter((l) => !(ZONE_LOCATIONS[s.networkZone] as readonly string[]).includes(l));
      if (outside.length) throw new HangarError("invalid_spec", `${outside.join(", ")} is not in the ${s.networkZone} region`, { path: "locations" });
      // The broker dials a server's address over SSH, outside the outbound guard: for a provider a person adds, only
      // the public addresses Hetzner gives (IPv4 or IPv6), never a private Network's.
      if (s.address === "private") throw new HangarError("invalid_spec", "private addresses are for a shared provider the operator runs; choose public IPv4 or IPv6 only", { path: "address" });
      if (s.createBucket && !s.snapshotBucket) throw new HangarError("invalid_spec", "name the bucket to make", { path: "snapshotBucket" });
      if (s.snapshotBucket && !(auth.s3AccessKeyId && auth.s3SecretAccessKey)) throw new HangarError("invalid_spec", "a snapshot bucket needs the store's S3 keys", { path: "auth.s3AccessKeyId" });
      const settings: ProviderSettingsRow = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined));
      return { settings, auth: auth as unknown as ProviderAuthRow };
    },
    identity(row) {
      const s = settingsOf(row);
      return [row.owner, row.name, s.snapshotBucket, s.snapshotEndpoint, ...(s.allowFrom ?? [])].filter((v): v is string => typeof v === "string" && v.length > 0);
    },
    async test(definition, ctx) {
      const s = settingsOf(definition);
      const auth = definition.auth as unknown as HetznerAuth;
      const bucket = bucketOf(s, auth, ctx);
      const checks = await testHetznerConnection({
        token: auth.token,
        endpoint: endpoint(ctx),
        transport: transport(ctx),
        locations: locationsOf(s),
        namePrefix: prefixOf(definition, ctx),
        ...(bucket ? { bucket: { ...bucket, create: s.createBucket } } : {}),
        now: ctx.now,
      });
      return { ok: checks.every((check) => check.ok || check.warning), testedAt: new Date(ctx.now()).toISOString(), checks };
    },
    provider(row, ctx) {
      const s = settingsOf(row);
      const auth = row.auth as unknown as HetznerAuth;
      return hetznerProvider(
        {
          networkZone: s.networkZone,
          locations: s.locations,
          allowFrom: s.allowFrom,
          address: s.address,
          ...(s.image ? { image: s.image } : {}),
          namePrefix: prefixOf(row, ctx),
          bundleImage: ctx.config.userProviders.bundleImage,
          endpoint: endpoint(ctx),
          sshBin: config(ctx).sshBin,
          ...tuning,
        },
        { name: "hetzner", token: auth.token, key: ctx.secret("hetzner-labels"), transport: transport(ctx), now: ctx.now, logger: ctx.logger, ...(livePricing === false ? { livePricing } : {}) },
      );
    },
    snapshotBucket(row, ctx) {
      const s = settingsOf(row);
      const auth = row.auth as unknown as HetznerAuth;
      const bucket = bucketOf(s, auth, ctx);
      if (!bucket) return undefined;
      return { endpoint: bucket.endpoint, region: bucket.region, bucket: bucket.bucket, prefix: "hangar/snapshots/", forcePathStyle: true, credentials: () => ({ accessKeyId: bucket.accessKeyId, secretAccessKey: bucket.secretAccessKey }) };
    },
  };
}
