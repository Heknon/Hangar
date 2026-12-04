import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeXml, parseAuthorization, verifySignature } from "@hangar/aws";
import { stsErrorOf, type TrustPolicy, webIdentityAnswerXml, webIdentityAssumer } from "@hangar/aws/testing";
import { AWS_SKUS, bundledSheet } from "@hangar/pricing";
import { helpersScript } from "./scripts.ts";

/**
 * A fake AWS for tests (in the spirit of the kubernetes provider's fake-api.ts): one HTTP server on loopback that
 * answers EC2, STS, IAM's simulator, SSM (Run Command and Parameter Store), S3, the Price List API and Service
 * Quotas in AWS's wire shapes, and checks every request's SigV4 signature as AWS does.
 *
 * Its instances are directories: a launch runs the real user data's helper part (scripts.ts) there, so SSM
 * commands run the real hangar-ssm-exec and hangar-disk, with openssl and python3, against the instance's own
 * key. The container engine is the fake docker CLI (fake-docker.ts) or, with `docker: "real"`, the machine's
 * Docker daemon. Volumes and snapshots are directories too, so a fork or a restore carries files.
 */

export interface FakeAwsOptions {
  region?: string;
  /** The base credentials it accepts. */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** The role and its ExternalId, as AssumeRole checks them. */
  roleArn?: string;
  externalId?: string;
  /** `real`: the instances run containers on this machine's Docker daemon (named by the provider's prefix). */
  docker?: "fake" | "real";
  /** How long an instance takes to boot, stop and end. */
  stepMs?: number;
}

/** Keyless sign-in: the account's IAM OIDC providers and the role's trust policy, as AssumeRoleWithWebIdentity checks them. */
export interface FakeWebIdentity {
  providers: { url: string; clientIds: string[] }[];
  trust: TrustPolicy;
  /** Issuers on http (a test broker on loopback); AWS itself requires https. */
  allowHttp?: boolean;
  /** How STS fetches the issuer's discovery and keys (a test broker serving its issuer at another address). */
  fetch?: (url: string) => Promise<Response>;
}

interface FakeInstance {
  instanceId: string;
  state: string;
  az: string;
  type: string;
  privateIp: string;
  publicIp?: string;
  spot: boolean;
  hibernation: boolean;
  stateReason?: string;
  tags: Record<string, string>;
  dir: string;
  online: boolean;
  launchTime: string;
  clientToken: string;
  userData: string;
}
interface FakeVolume {
  volumeId: string;
  state: string;
  az: string;
  size: number;
  attachedTo?: string;
  tags: Record<string, string>;
  encrypted: boolean;
  createTime: string;
}
interface FakeSnapshot {
  snapshotId: string;
  startTime: string;
  state: string;
  volumeId: string;
  size: number;
  tags: Record<string, string>;
}
interface Invocation {
  status: string;
  stdout: string;
  stderr: string;
}

export interface FakeAws {
  url: string;
  /** The `endpoints` config for every service, all on this server. */
  endpoints: Record<string, string>;
  region: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
  roleArn: string;
  /** Settable: a broker test sets the one the broker minted for its user. */
  externalId: string;
  /** Settable: keyless sign-in's OIDC providers and trust policy; unset, AssumeRoleWithWebIdentity is refused. */
  webIdentity?: FakeWebIdentity;
  /** Every web identity token presented, and STS's answer (`ok` or its error code). */
  webIdentityCalls: { token: string; result: string }[];
  root: string;
  instances: Map<string, FakeInstance>;
  volumes: Map<string, FakeVolume>;
  snapshots: Map<string, FakeSnapshot>;
  parameters: Map<string, string>;
  buckets: Map<string, { objects: Map<string, Buffer>; config: Record<string, string> }>;
  /** Every call as `service:Action`, in order. */
  calls: string[];
  /** Every SSM command line sent. */
  commands: string[];
  /** Actions the simulator answers implicitDeny for. */
  denied: Set<string>;
  /** Off: spot launches fail with InsufficientInstanceCapacity. */
  spotCapacity: boolean;
  /** Off: the account has no EC2 Spot service-linked role (iam:GetRole answers NoSuchEntity). */
  spotRole: boolean;
  /** Tags on the fake's subnets and security groups (the default VPC's: untagged unless set here). */
  networkTags: Map<string, Record<string, string>>;
  /** Resource ARNs (substrings) the policy simulator answers implicitDeny for, whatever the action. */
  deniedResources: Set<string>;
  /** Zones where every launch fails with InsufficientInstanceCapacity. */
  noCapacityIn: Set<string>;
  /** Set: the instance's helper refuses every sealed command, answering this text (the leak test's echo of a secret). */
  instanceRefuses?: string;
  /** Reclaim a spot instance, as AWS does with two minutes' notice (here, at once). */
  interrupt(instanceId: string): void;
  /** Where the fake docker keeps an instance's inputs.json (tests read the secrets there). */
  inputsOf(instanceId: string): string[];
  close(): Promise<void>;
}

const xmlns = 'xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"';
const tagSet = (tags: Record<string, string>) => `<tagSet>${Object.entries(tags).map(([k, v]) => `<item><key>${escapeXml(k)}</key><value>${escapeXml(v)}</value></item>`).join("")}</tagSet>`;
const id = (prefix: string) => `${prefix}-${randomBytes(8).toString("hex").slice(0, 17)}`;
const indexed = (params: URLSearchParams, prefix: string) => [...params].filter(([k]) => new RegExp(`^${prefix.replace(/\./g, "\\.")}\\.\\d+$`).test(k)).map(([, v]) => v);

class AwsFault extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export async function startFakeAws(options: FakeAwsOptions = {}): Promise<FakeAws> {
  const region = options.region ?? "eu-central-1";
  const account = "123456789012";
  const credentials = { accessKeyId: options.accessKeyId ?? "AKIAFAKEBASE00000001", secretAccessKey: options.secretAccessKey ?? "fake-base-secret-key-0123456789abcdef" };
  const roleArn = options.roleArn ?? `arn:aws:iam::${account}:role/hangar`;
  const externalId = options.externalId ?? "fake-external-id-0123456789";
  const stepMs = options.stepMs ?? 30;
  const root = mkdtempSync(join(tmpdir(), "hangar-fake-aws-"));
  mkdirSync(join(root, "volumes"));
  mkdirSync(join(root, "snapshots"));
  const secrets = new Map<string, string>([[credentials.accessKeyId, credentials.secretAccessKey]]);
  const instances = new Map<string, FakeInstance>();
  const volumes = new Map<string, FakeVolume>();
  const snapshots = new Map<string, FakeSnapshot>();
  const parameters = new Map<string, string>([
    ["/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id", "ami-0fakeamd64000001"],
    ["/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id", "ami-0fakearm64000001"],
  ]);
  const buckets = new Map<string, { objects: Map<string, Buffer>; config: Record<string, string> }>();
  const invocations = new Map<string, Invocation>();
  const tokens = new Map<string, string>();
  const calls: string[] = [];
  const commands: string[] = [];
  const denied = new Set<string>();
  const zones = ["a", "b", "c"].map((z) => `${region}${z}`);
  const subnets = new Map(zones.map((az, i) => [`subnet-0fake00000000000${i}`, az]));
  const DEFAULT_GROUP = "sg-0fakedefault0000";
  const networkTags = new Map<string, Record<string, string>>();
  const deniedResources = new Set<string>();
  let ips = 10;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms = stepMs) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };
  const realDocker = options.docker === "real";
  const fakeDockerCli = join(import.meta.dirname, "fake-docker.ts");

  // ---- instances: directories that boot by running the real user data's helper part ----
  const boot = (instance: FakeInstance) => {
    const bin = join(instance.dir, "bin");
    const state = join(instance.dir, "state");
    mkdirSync(bin, { recursive: true });
    const done = spawnSync("sh", ["-c", helpersScript()], { env: { ...process.env, HANGAR_BIN: bin, HANGAR_STATE: state }, encoding: "utf8" });
    if (done.status !== 0) throw new Error(`the fake instance's user data failed: ${done.stderr}`);
    // The engine: the machine's docker, or the fake CLI; rootless Podman's wrapper is for real instances.
    writeFileSync(join(bin, "hangar-docker"), realDocker ? `#!/bin/sh\nexec docker "$@"\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeDockerCli}" "$@"\n`);
    chmodSync(join(bin, "hangar-docker"), 0o755);
  };
  const containersOf = (instance: FakeInstance, action: "stop" | "remove") => {
    const env = instance.tags["hangar-env"];
    if (realDocker) {
      // Only this provider's containers (its name prefix): another provider on the same Docker host (a move's
      // target) may run a container for the same envId.
      const prefix = `${instance.tags["hangar-provider"]}-`;
      const names = spawnSync("docker", ["ps", "-a", "--format", "{{.ID}} {{.Names}}"], { encoding: "utf8" })
        .stdout.split("\n")
        .map((line) => line.split(" "))
        .filter(([id, n]) => id && n?.startsWith(prefix) && n.endsWith(`-${env}`))
        .map(([id]) => id!);
      if (names.length) spawnSync("docker", action === "stop" ? ["stop", "-t", "2", ...names] : ["rm", "-fv", ...names], { stdio: "ignore" });
      return;
    }
    const file = join(instance.dir, "state", "fake-docker.json");
    if (!existsSync(file)) return;
    if (action === "remove") return rmSync(file, { force: true });
    const containers = JSON.parse(readFileSync(file, "utf8")) as Record<string, { status: string; exitCode: number }>;
    for (const c of Object.values(containers)) Object.assign(c, { status: "exited", exitCode: 143 });
    writeFileSync(file, JSON.stringify(containers));
  };
  const detachAll = (instanceId: string) => {
    for (const volume of volumes.values()) if (volume.attachedTo === instanceId) Object.assign(volume, { attachedTo: undefined, state: "available" });
  };
  const end = (instance: FakeInstance, reason: string) => {
    instance.state = "shutting-down";
    instance.online = false;
    instance.stateReason = reason;
    later(() => {
      containersOf(instance, "remove");
      instance.state = "terminated";
      detachAll(instance.instanceId);
    });
  };

  // ---- the wire ----
  const ec2Instance = (i: FakeInstance) =>
    `<item><instanceId>${i.instanceId}</instanceId><instanceState><name>${i.state}</name></instanceState><placement><availabilityZone>${i.az}</availabilityZone></placement><instanceType>${i.type}</instanceType><privateIpAddress>${i.privateIp}</privateIpAddress>${i.publicIp && i.state === "running" ? `<ipAddress>${i.publicIp}</ipAddress>` : ""}${i.stateReason ? `<stateReason><code>${i.stateReason}</code></stateReason>` : ""}${i.spot ? "<instanceLifecycle>spot</instanceLifecycle>" : ""}<hibernationOptions><configured>${i.hibernation}</configured></hibernationOptions><launchTime>${i.launchTime}</launchTime>${tagSet(i.tags)}</item>`;
  const ec2Volume = (v: FakeVolume) =>
    `<item><volumeId>${v.volumeId}</volumeId><status>${v.state}</status><availabilityZone>${v.az}</availabilityZone><size>${v.size}</size><encrypted>${v.encrypted}</encrypted><createTime>${v.createTime}</createTime><attachmentSet>${v.attachedTo ? `<item><instanceId>${v.attachedTo}</instanceId><status>attached</status></item>` : ""}</attachmentSet>${tagSet(v.tags)}</item>`;
  const ec2Snapshot = (s: FakeSnapshot) => `<item><snapshotId>${s.snapshotId}</snapshotId><status>${s.state}</status><volumeId>${s.volumeId}</volumeId><volumeSize>${s.size}</volumeSize><startTime>${s.startTime}</startTime>${tagSet(s.tags)}</item>`;
  const tagFilters = (params: URLSearchParams) => {
    const out: { name: string; values: string[] }[] = [];
    for (let n = 1; params.has(`Filter.${n}.Name`); n++) out.push({ name: params.get(`Filter.${n}.Name`)!, values: indexed(params, `Filter.${n}.Value`) });
    return out;
  };
  const matches = (tags: Record<string, string>, fields: Record<string, string>, filters: { name: string; values: string[] }[]) =>
    filters.every((f) => (f.name.startsWith("tag:") ? f.values.includes(tags[f.name.slice(4)] ?? "\0") : f.values.includes(fields[f.name] ?? "\0")));
  const tagsFrom = (params: URLSearchParams, type: string) => {
    for (let n = 1; params.has(`TagSpecification.${n}.ResourceType`); n++) {
      if (params.get(`TagSpecification.${n}.ResourceType`) !== type) continue;
      const tags: Record<string, string> = {};
      for (let m = 1; params.has(`TagSpecification.${n}.Tag.${m}.Key`); m++) tags[params.get(`TagSpecification.${n}.Tag.${m}.Key`)!] = params.get(`TagSpecification.${n}.Tag.${m}.Value`) ?? "";
      return tags;
    }
    return {};
  };

  const ec2 = (action: string, p: URLSearchParams): string => {
    const wrap = (inner: string) => `<${action}Response ${xmlns}><requestId>fake</requestId>${inner}</${action}Response>`;
    switch (action) {
      case "RunInstances": {
        const token = p.get("ClientToken") ?? "";
        const prior = [...instances.values()].find((i) => i.clientToken && i.clientToken === token);
        if (prior) return wrap(`<instancesSet>${ec2Instance(prior)}</instancesSet>`);
        const spot = p.get("InstanceMarketOptions.MarketType") === "spot";
        if (spot && !fake.spotCapacity) throw new AwsFault("InsufficientInstanceCapacity", 500);
        if (p.get("MetadataOptions.HttpTokens") !== "required") throw new AwsFault("FakeRefusesIMDSv1");
        if (p.get("BlockDeviceMapping.1.Ebs.Encrypted") !== "true") throw new AwsFault("FakeRefusesUnencryptedRoot");
        const subnet = p.get("NetworkInterface.1.SubnetId") ?? p.get("SubnetId");
        const az = subnet ? subnets.get(subnet) : (p.get("Placement.AvailabilityZone") ?? zones[0]!);
        if (!az) throw new AwsFault("InvalidSubnetID.NotFound");
        if (fake.noCapacityIn.has(az)) throw new AwsFault("InsufficientInstanceCapacity", 500);
        const tags = tagsFrom(p, "instance");
        if (tags["hangar-managed"] !== "true") throw new AwsFault("UnauthorizedOperation", 403);
        const instanceId = id("i");
        const instance: FakeInstance = {
          instanceId,
          state: "pending",
          az,
          type: p.get("InstanceType")!,
          privateIp: `10.0.0.${ips++}`,
          ...(p.get("NetworkInterface.1.AssociatePublicIpAddress") === "false" ? {} : { publicIp: "127.0.0.1" }),
          spot,
          hibernation: p.get("HibernationOptions.Configured") === "true",
          tags,
          dir: join(root, "instances", instanceId),
          online: false,
          launchTime: new Date().toISOString(),
          clientToken: token,
          userData: Buffer.from(p.get("UserData") ?? "", "base64").toString("utf8"),
        };
        instances.set(instanceId, instance);
        later(() => {
          if (instance.state !== "pending") return;
          boot(instance);
          instance.state = "running";
          later(() => instance.state === "running" && (instance.online = true));
        });
        return wrap(`<instancesSet>${ec2Instance(instance)}</instancesSet>`);
      }
      case "DescribeInstances": {
        const filters = tagFilters(p);
        const found = [...instances.values()].filter((i) => matches(i.tags, { "instance-state-name": i.state }, filters));
        return wrap(`<reservationSet>${found.length ? `<item><instancesSet>${found.map(ec2Instance).join("")}</instancesSet></item>` : ""}</reservationSet>`);
      }
      case "StartInstances":
      case "StopInstances":
      case "TerminateInstances": {
        for (const instanceId of indexed(p, "InstanceId")) {
          const instance = instances.get(instanceId);
          if (!instance) throw new AwsFault("InvalidInstanceID.NotFound");
          if (instance.tags["hangar-managed"] !== "true") throw new AwsFault("UnauthorizedOperation", 403);
          if (action === "TerminateInstances") {
            if (!["terminated", "shutting-down"].includes(instance.state)) end(instance, "Client.UserInitiatedShutdown");
          } else if (action === "StopInstances") {
            if (instance.spot) throw new AwsFault("UnsupportedOperation");
            const hibernate = p.get("Hibernate") === "true";
            if (hibernate && !instance.hibernation) throw new AwsFault("UnsupportedHibernationConfiguration");
            instance.state = "stopping";
            instance.online = false;
            instance.stateReason = hibernate ? "Client.UserInitiatedHibernate" : "Client.UserInitiatedShutdown";
            later(() => {
              if (!hibernate) containersOf(instance, "stop");
              instance.state = "stopped";
            });
          } else if (instance.state === "stopped") {
            instance.state = "pending";
            later(() => {
              instance.state = "running";
              later(() => instance.state === "running" && (instance.online = true));
            });
          }
        }
        return wrap("<instancesSet/>");
      }
      case "CreateVolume": {
        const tags = tagsFrom(p, "volume");
        if (tags["hangar-managed"] !== "true") throw new AwsFault("UnauthorizedOperation", 403);
        if (p.get("Encrypted") !== "true") throw new AwsFault("FakeRefusesUnencryptedVolume");
        const token = p.get("ClientToken");
        const prior = token ? tokens.get(token) : undefined;
        // A reused token answers the volume it made, even one deleted since (EC2's idempotency, as documented).
        if (prior) return wrap(ec2Volume(volumes.get(prior) ?? { volumeId: prior, state: "deleted", az: p.get("AvailabilityZone")!, size: 0, tags, encrypted: true, createTime: "" }).replace(/^<item>|<\/item>$/g, ""));
        const snapshotId = p.get("SnapshotId");
        const from = snapshotId ? snapshots.get(snapshotId) : undefined;
        if (snapshotId && !from) throw new AwsFault("InvalidSnapshot.NotFound");
        const volume: FakeVolume = { volumeId: id("vol"), state: "creating", az: p.get("AvailabilityZone")!, size: Number(p.get("Size") ?? from?.size ?? 8), tags, encrypted: true, createTime: new Date().toISOString() };
        volumes.set(volume.volumeId, volume);
        if (token) tokens.set(token, volume.volumeId);
        const dir = join(root, "volumes", volume.volumeId);
        if (from) cpSync(join(root, "snapshots", from.snapshotId), dir, { recursive: true });
        else mkdirSync(dir);
        later(() => volume.state === "creating" && (volume.state = "available"));
        return wrap(ec2Volume(volume).replace(/^<item>|<\/item>$/g, ""));
      }
      case "DescribeVolumes": {
        const ids = indexed(p, "VolumeId");
        if (ids.length && ids.some((v) => !volumes.has(v))) throw new AwsFault("InvalidVolume.NotFound");
        const filters = tagFilters(p);
        const found = ids.length ? ids.map((v) => volumes.get(v)!) : [...volumes.values()].filter((v) => matches(v.tags, { status: v.state }, filters));
        return wrap(`<volumeSet>${found.map(ec2Volume).join("")}</volumeSet>`);
      }
      case "AttachVolume": {
        const volume = volumes.get(p.get("VolumeId")!);
        const instance = instances.get(p.get("InstanceId")!);
        if (!volume) throw new AwsFault("InvalidVolume.NotFound");
        if (!instance) throw new AwsFault("InvalidInstanceID.NotFound");
        if (volume.az !== instance.az) throw new AwsFault("InvalidVolume.ZoneMismatch");
        if (volume.state !== "available") throw new AwsFault("VolumeInUse");
        Object.assign(volume, { state: "in-use", attachedTo: instance.instanceId });
        return wrap("<status>attaching</status>");
      }
      case "DetachVolume": {
        const volume = volumes.get(p.get("VolumeId")!);
        if (!volume) throw new AwsFault("InvalidVolume.NotFound");
        later(() => Object.assign(volume, { state: "available", attachedTo: undefined }));
        return wrap("<status>detaching</status>");
      }
      case "DeleteVolume": {
        const volume = volumes.get(p.get("VolumeId")!);
        if (!volume) throw new AwsFault("InvalidVolume.NotFound");
        if (volume.tags["hangar-managed"] !== "true") throw new AwsFault("UnauthorizedOperation", 403);
        if (volume.state !== "available") throw new AwsFault("VolumeInUse");
        volumes.delete(volume.volumeId);
        rmSync(join(root, "volumes", volume.volumeId), { recursive: true, force: true });
        return wrap("<return>true</return>");
      }
      case "CreateSnapshot": {
        const volume = volumes.get(p.get("VolumeId")!);
        if (!volume) throw new AwsFault("InvalidVolume.NotFound");
        const tags = tagsFrom(p, "snapshot");
        if (tags["hangar-managed"] !== "true") throw new AwsFault("UnauthorizedOperation", 403);
        const snapshot: FakeSnapshot = { snapshotId: id("snap"), state: "pending", volumeId: volume.volumeId, size: volume.size, tags, startTime: new Date().toISOString() };
        snapshots.set(snapshot.snapshotId, snapshot);
        cpSync(join(root, "volumes", volume.volumeId), join(root, "snapshots", snapshot.snapshotId), { recursive: true });
        later(() => snapshot.state === "pending" && (snapshot.state = "completed"));
        return wrap(ec2Snapshot(snapshot).replace(/^<item>|<\/item>$/g, ""));
      }
      case "DescribeSnapshots": {
        const ids = indexed(p, "SnapshotId");
        if (ids.length && ids.some((s) => !snapshots.has(s))) throw new AwsFault("InvalidSnapshot.NotFound");
        const filters = tagFilters(p);
        const found = ids.length ? ids.map((s) => snapshots.get(s)!) : [...snapshots.values()].filter((s) => matches(s.tags, { status: s.state }, filters));
        return wrap(`<snapshotSet>${found.map(ec2Snapshot).join("")}</snapshotSet>`);
      }
      case "DeleteSnapshot": {
        const snapshot = snapshots.get(p.get("SnapshotId")!);
        if (!snapshot) throw new AwsFault("InvalidSnapshot.NotFound");
        snapshots.delete(snapshot.snapshotId);
        rmSync(join(root, "snapshots", snapshot.snapshotId), { recursive: true, force: true });
        return wrap("<return>true</return>");
      }
      case "DescribeInstanceTypeOfferings": {
        const filters = tagFilters(p);
        const types = filters.find((f) => f.name === "instance-type")?.values ?? AWS_SKUS.map((s) => s.name);
        const where = filters.find((f) => f.name === "location")?.values ?? zones;
        const offered = types.filter((t) => AWS_SKUS.some((s) => s.name === t)).flatMap((type) => where.map((az) => `<item><instanceType>${type}</instanceType><locationType>availability-zone</locationType><location>${az}</location></item>`));
        return wrap(`<instanceTypeOfferingSet>${offered.join("")}</instanceTypeOfferingSet>`);
      }
      case "DescribeInstanceTypes": {
        const types = indexed(p, "InstanceType");
        return wrap(`<instanceTypeSet>${types.map((t) => `<item><instanceType>${t}</instanceType><hibernationSupported>${/^(t3|c7i|m7i|c6i|r7i)\./.test(t)}</hibernationSupported></item>`).join("")}</instanceTypeSet>`);
      }
      case "DescribeSubnets": {
        // Named, or the default ones (every fake subnet is its zone's default).
        const named = indexed(p, "SubnetId");
        const ids = named.length ? named : tagFilters(p).some((f) => f.name === "default-for-az" && f.values.includes("true")) ? [...subnets.keys()] : [];
        return wrap(`<subnetSet>${ids.filter((s) => subnets.has(s)).map((s) => `<item><subnetId>${s}</subnetId><availabilityZone>${subnets.get(s)}</availabilityZone><vpcId>vpc-0fake</vpcId><defaultForAz>true</defaultForAz>${tagSet(networkTags.get(s) ?? {})}</item>`).join("")}</subnetSet>`);
      }
      case "DescribeSecurityGroups": {
        const named = indexed(p, "GroupId");
        const byFilter = tagFilters(p);
        const ids = named.length ? named : byFilter.some((f) => f.name === "group-name" && f.values.includes("default")) && byFilter.some((f) => f.name === "vpc-id" && f.values.includes("vpc-0fake")) ? [DEFAULT_GROUP] : [];
        return wrap(`<securityGroupInfo>${ids.map((g) => `<item><groupId>${g}</groupId><groupName>${g === DEFAULT_GROUP ? "default" : g}</groupName><vpcId>vpc-0fake</vpcId>${tagSet(networkTags.get(g) ?? {})}</item>`).join("")}</securityGroupInfo>`);
      }
      case "DescribeAvailabilityZones":
        return wrap(`<availabilityZoneInfo>${zones.map((z) => `<item><zoneName>${z}</zoneName><zoneState>available</zoneState></item>`).join("")}</availabilityZoneInfo>`);
      case "DescribeSpotPriceHistory": {
        const sheet = bundledSheet("aws", region) ?? bundledSheet("aws", "us-east-1")!;
        const at = new Date().toISOString();
        const rows = indexed(p, "InstanceType").flatMap((type) => zones.map((az, i) => `<item><instanceType>${type}</instanceType><productDescription>Linux/UNIX</productDescription><spotPrice>${((sheet.compute[type]?.onDemand ?? 0.1) * (0.3 + i * 0.01)).toFixed(6)}</spotPrice><timestamp>${at}</timestamp><availabilityZone>${az}</availabilityZone></item>`));
        return wrap(`<spotPriceHistorySet>${rows.join("")}</spotPriceHistorySet>`);
      }
      default:
        throw new AwsFault("InvalidAction");
    }
  };

  const sts = (action: string, p: URLSearchParams, by: string): string => {
    if (action === "AssumeRole") {
      if (by !== credentials.accessKeyId) throw new AwsFault("AccessDenied", 403);
      if (p.get("RoleArn") !== roleArn || p.get("ExternalId") !== fake.externalId) throw new AwsFault("AccessDenied", 403);
      const key = `ASIAFAKE${randomBytes(6).toString("hex").toUpperCase()}`;
      const secret = randomBytes(20).toString("hex");
      secrets.set(key, secret);
      const expires = new Date(Date.now() + 3600_000).toISOString();
      return `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>${key}</AccessKeyId><SecretAccessKey>${secret}</SecretAccessKey><SessionToken>fake-session-${key}</SessionToken><Expiration>${expires}</Expiration></Credentials><AssumedRoleUser><Arn>${roleArn.replace(":role/", ":assumed-role/")}/hangar</Arn></AssumedRoleUser></AssumeRoleResult></AssumeRoleResponse>`;
    }
    if (action === "GetCallerIdentity") return `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::${account}:user/hangar-broker</Arn><Account>${account}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`;
    throw new AwsFault("InvalidAction");
  };

  const iam = (action: string, p: URLSearchParams): string => {
    if (action === "GetRole") {
      if (denied.has("iam:GetRole")) throw new AwsFault("AccessDenied", 403);
      if (p.get("RoleName") !== "AWSServiceRoleForEC2Spot" || !fake.spotRole) throw new AwsFault("NoSuchEntity", 404);
      return `<GetRoleResponse><GetRoleResult><Role><RoleName>${p.get("RoleName")}</RoleName></Role></GetRoleResult></GetRoleResponse>`;
    }
    if (action !== "SimulatePrincipalPolicy") throw new AwsFault("InvalidAction");
    if (p.get("PolicySourceArn") !== roleArn) throw new AwsFault("NoSuchEntity", 404);
    const actions = indexed(p, "ActionNames.member");
    const resource = p.get("ResourceArns.member.1") ?? "*";
    const refused = (a: string) => denied.has(a) || [...deniedResources].some((r) => resource.includes(r));
    const results = actions.map((a) => `<member><EvalActionName>${a}</EvalActionName><EvalDecision>${refused(a) ? "implicitDeny" : "allowed"}</EvalDecision></member>`).join("");
    return `<SimulatePrincipalPolicyResponse><SimulatePrincipalPolicyResult><IsTruncated>false</IsTruncated><EvaluationResults>${results}</EvaluationResults></SimulatePrincipalPolicyResult></SimulatePrincipalPolicyResponse>`;
  };

  const runCommand = (instance: FakeInstance, line: string): string => {
    const commandId = randomBytes(16).toString("hex");
    const invocation: Invocation = { status: "InProgress", stdout: "", stderr: "" };
    invocations.set(`${commandId} ${instance.instanceId}`, invocation);
    commands.push(line);
    if (fake.instanceRefuses !== undefined && line.startsWith("hangar-ssm-exec ") && !line.includes("--pubkey")) {
      Object.assign(invocation, { status: "Failed", stdout: `HANGAR1 ERR ${fake.instanceRefuses}\n` });
      return commandId;
    }
    const child = spawn("sh", ["-c", line], {
      cwd: instance.dir,
      env: { ...process.env, PATH: `${join(instance.dir, "bin")}:${process.env.PATH}`, HANGAR_STATE: join(instance.dir, "state"), HANGAR_FAKE_VOLUMES: join(root, "volumes") },
    });
    child.stdout.setEncoding("utf8").on("data", (c: string) => (invocation.stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (invocation.stderr += c));
    child.on("close", (code) => {
      // AWS returns the first 24,000 characters of stdout.
      invocation.stdout = invocation.stdout.slice(0, 24_000);
      invocation.stderr = invocation.stderr.slice(0, 8000);
      invocation.status = code === 0 ? "Success" : "Failed";
    });
    return commandId;
  };

  const ssm = (action: string, body: Record<string, unknown>): unknown => {
    switch (action) {
      case "SendCommand": {
        if (body.DocumentName !== "AWS-RunShellScript") throw new AwsFault("InvalidDocument");
        const [instanceId] = body.InstanceIds as string[];
        const instance = instances.get(instanceId!);
        if (!instance || !instance.online) throw new AwsFault("InvalidInstanceId");
        if (instance.tags["hangar-managed"] !== "true") throw new AwsFault("AccessDeniedException");
        const line = ((body.Parameters as { commands: string[] }).commands ?? []).join("\n");
        if (line.length > 64_000) throw new AwsFault("FakeCommandTooLarge");
        return { Command: { CommandId: runCommand(instance, line), Status: "Pending" } };
      }
      case "GetCommandInvocation": {
        const invocation = invocations.get(`${body.CommandId} ${body.InstanceId}`);
        if (!invocation) throw new AwsFault("InvocationDoesNotExist");
        return { Status: invocation.status, StandardOutputContent: invocation.stdout, StandardErrorContent: invocation.stderr };
      }
      case "DescribeInstanceInformation": {
        const wanted = ((body.Filters as { Key: string; Values: string[] }[]) ?? []).find((f) => f.Key === "InstanceIds")?.Values ?? [];
        return { InstanceInformationList: [...instances.values()].filter((i) => wanted.includes(i.instanceId) && i.online).map((i) => ({ InstanceId: i.instanceId, PingStatus: "Online" })) };
      }
      case "PutParameter": {
        const name = body.Name as string;
        if (!name.startsWith("/hangar/")) throw new AwsFault("AccessDeniedException");
        if (parameters.has(name) && !body.Overwrite) throw new AwsFault("ParameterAlreadyExists");
        if (String(body.Value).length > 4096) throw new AwsFault("ParameterMaxVersionLimitExceeded");
        parameters.set(name, body.Value as string);
        return { Version: 1 };
      }
      case "GetParameter": {
        const value = parameters.get(body.Name as string);
        if (value === undefined) throw new AwsFault("ParameterNotFound");
        return { Parameter: { Name: body.Name, Value: value } };
      }
      case "GetParametersByPath": {
        const path = body.Path as string;
        const all = [...parameters].filter(([name]) => name.startsWith(path)).map(([Name, Value]) => ({ Name, Value }));
        const start = Number(body.NextToken ?? 0);
        const page = all.slice(start, start + 10);
        return { Parameters: page, ...(start + 10 < all.length ? { NextToken: String(start + 10) } : {}) };
      }
      case "DeleteParameter": {
        if (!parameters.delete(body.Name as string)) throw new AwsFault("ParameterNotFound");
        return {};
      }
      default:
        throw new AwsFault("InvalidAction");
    }
  };

  const pricing = (action: string, body: Record<string, unknown>): unknown => {
    if (action !== "GetProducts") throw new AwsFault("InvalidAction");
    const filters = Object.fromEntries(((body.Filters as { Field: string; Value: string }[]) ?? []).map((f) => [f.Field, f.Value]));
    const sheet = bundledSheet("aws", filters.regionCode ?? "") ?? bundledSheet("aws", "us-east-1")!;
    const product = (attributes: Record<string, string>, usd: number, unit: string) =>
      JSON.stringify({ product: { attributes }, terms: { OnDemand: { "X.JRTCKXETXF": { priceDimensions: { "X.JRTCKXETXF.6YS6EN2CT7": { unit, pricePerUnit: { USD: usd.toFixed(8) } } } } } } });
    if (filters.instanceType) {
      const price = sheet.compute[filters.instanceType];
      return { PriceList: price ? [product({ instanceType: filters.instanceType, regionCode: filters.regionCode ?? "" }, price.onDemand * 1.01, "Hrs")] : [] };
    }
    if (filters.productFamily === "Storage") return { PriceList: [product({ volumeApiName: "gp3" }, sheet.diskGbMonthly, "GB-Mo")] };
    if (filters.productFamily === "Storage Snapshot") return { PriceList: [product({ usagetype: "EBS:SnapshotArchiveStorage" }, 0.0125, "GB-Mo"), product({ usagetype: "EUC1-EBS:SnapshotUsage" }, sheet.snapshotGbMonthly ?? 0.05, "GB-Mo")] };
    return { PriceList: [] };
  };

  const s3 = (method: string, url: URL, body: Buffer): { status: number; body: string } => {
    const [, bucketName = "", ...keyParts] = url.pathname.split("/");
    const key = keyParts.map(decodeURIComponent).join("/");
    const bucket = buckets.get(bucketName);
    const sub = [...url.searchParams.keys()][0];
    if (!key && method === "PUT" && !sub) {
      if (bucket) return { status: 409, body: "<Error><Code>BucketAlreadyOwnedByYou</Code></Error>" };
      buckets.set(bucketName, { objects: new Map(), config: {} });
      return { status: 200, body: "" };
    }
    if (!bucket) return { status: 404, body: "<Error><Code>NoSuchBucket</Code></Error>" };
    if (!key && method === "HEAD") return { status: 200, body: "" };
    if (!key && method === "GET" && sub === "tagging") return bucket.config.tagging ? { status: 200, body: bucket.config.tagging } : { status: 404, body: "<Error><Code>NoSuchTagSet</Code></Error>" };
    if (!key && method === "GET" && url.searchParams.has("list-type")) return { status: 200, body: `<ListBucketResult><KeyCount>${Math.min(bucket.objects.size, Number(url.searchParams.get("max-keys") ?? 1000))}</KeyCount></ListBucketResult>` };
    if (!key && method === "PUT" && sub) {
      bucket.config[sub] = body.toString("utf8");
      return { status: 200, body: "" };
    }
    if (method === "PUT") {
      bucket.objects.set(key, body);
      return { status: 200, body: "" };
    }
    if (method === "GET") {
      const found = bucket.objects.get(key);
      return found ? { status: 200, body: found.toString("utf8") } : { status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" };
    }
    if (method === "DELETE") {
      bucket.objects.delete(key);
      return { status: 204, body: "" };
    }
    return { status: 405, body: "<Error><Code>MethodNotAllowed</Code></Error>" };
  };

  const answer = async (req: IncomingMessage): Promise<{ status: number; body: string; type: string }> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const by = parseAuthorization(req.headers.authorization);
    if (!by && req.method === "POST") {
      // STS's one unsigned action: the token is the proof (fake-sts.ts in @hangar/aws checks it as AWS does).
      const params = new URLSearchParams(body.toString("utf8"));
      if (params.get("Action") === "AssumeRoleWithWebIdentity") {
        calls.push("sts:AssumeRoleWithWebIdentity");
        const token = params.get("WebIdentityToken") ?? "";
        const requestId = randomBytes(8).toString("hex");
        try {
          const config = fake.webIdentity ?? { providers: [], trust: { Statement: [] } };
          const assumed = await webIdentityAssumer({ account, providers: config.providers, roles: [{ arn: roleArn, trust: config.trust }], ...(config.allowHttp ? { allowHttp: true } : {}), ...(config.fetch ? { fetch: config.fetch } : {}) }).assume(params);
          secrets.set(assumed.accessKeyId, assumed.secretAccessKey);
          fake.webIdentityCalls.push({ token, result: "ok" });
          return { status: 200, body: webIdentityAnswerXml(assumed, requestId), type: "text/xml" };
        } catch (error) {
          const answer = stsErrorOf(error, requestId);
          fake.webIdentityCalls.push({ token, result: /<Code>([^<]+)<\/Code>/.exec(answer.body)?.[1] ?? "error" });
          return { ...answer, type: "text/xml" };
        }
      }
    }
    if (!by) return { status: 403, body: "<Error><Code>MissingAuthenticationToken</Code></Error>", type: "text/xml" };
    const secret = secrets.get(by.accessKeyId);
    if (!secret || !verifySignature({ method: req.method!, url, headers: req.headers as Record<string, string>, body }, secret)) {
      return { status: 403, body: "<Error><Code>SignatureDoesNotMatch</Code></Error>", type: "text/xml" };
    }
    const service = by.service;
    try {
      if (service === "s3") {
        calls.push(`s3:${req.method}`);
        const out = s3(req.method!, url, body);
        return { ...out, type: "application/xml" };
      }
      const target = req.headers["x-amz-target"];
      if (typeof target === "string") {
        const action = target.slice(target.indexOf(".") + 1);
        calls.push(`${service}:${action}`);
        const payload = (body.length ? JSON.parse(body.toString("utf8")) : {}) as Record<string, unknown>;
        const out = service === "ssm" ? ssm(action, payload) : service === "pricing" ? pricing(action, payload) : service === "servicequotas" ? { Quota: { QuotaCode: payload.QuotaCode, Value: 64 } } : (() => { throw new AwsFault("UnknownOperationException"); })();
        return { status: 200, body: JSON.stringify(out), type: "application/x-amz-json-1.1" };
      }
      const params = new URLSearchParams(body.toString("utf8"));
      const action = params.get("Action") ?? "";
      calls.push(`${service}:${action}`);
      const out = service === "ec2" ? ec2(action, params) : service === "sts" ? sts(action, params, by.accessKeyId) : service === "iam" ? iam(action, params) : (() => { throw new AwsFault("InvalidAction"); })();
      return { status: 200, body: out, type: "text/xml" };
    } catch (error) {
      const fault = error instanceof AwsFault ? error : new AwsFault("InternalError", 500);
      if (!(error instanceof AwsFault)) console.error(error);
      if (req.headers["x-amz-target"]) return { status: fault.status, body: JSON.stringify({ __type: `com.amazonaws#${fault.code}`, message: "fake" }), type: "application/x-amz-json-1.1" };
      if (service === "ec2") return { status: fault.status, body: `<Response><Errors><Error><Code>${fault.code}</Code><Message>fake</Message></Error></Errors><RequestID>fake</RequestID></Response>`, type: "text/xml" };
      return { status: fault.status, body: `<ErrorResponse><Error><Type>Sender</Type><Code>${fault.code}</Code><Message>fake</Message></Error></ErrorResponse>`, type: "text/xml" };
    }
  };

  const server: Server = createServer((req, res) => {
    answer(req).then(
      (out) => res.writeHead(out.status, { "content-type": out.type }).end(out.body),
      (error: unknown) => res.writeHead(500).end(String(error)),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const services = ["ec2", "sts", "iam", "ssm", "s3", "pricing", "servicequotas", "ce"];

  const fake: FakeAws = {
    url,
    endpoints: Object.fromEntries(services.map((s) => [s, url])),
    region,
    credentials,
    roleArn,
    externalId,
    webIdentityCalls: [],
    root,
    instances,
    volumes,
    snapshots,
    parameters,
    buckets,
    calls,
    commands,
    denied,
    spotCapacity: true,
    spotRole: true,
    networkTags,
    deniedResources,
    noCapacityIn: new Set(),
    interrupt(instanceId) {
      const instance = instances.get(instanceId);
      if (instance) end(instance, "Server.SpotInstanceTermination");
    },
    inputsOf(instanceId) {
      const dir = join(root, "instances", instanceId, "state", "inputs");
      if (!existsSync(dir)) return [];
      return readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8"));
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      if (realDocker) for (const instance of instances.values()) containersOf(instance, "remove");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return fake;
}
