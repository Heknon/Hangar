import { randomBytes } from "node:crypto";
import type { Transport } from "@hangar/aws";
import { hcloudApi, hcloudClient, isHcloudError } from "./api.ts";
import { checkHetznerBucket, createHetznerBucket, type HetznerBucketOptions } from "./bucket.ts";
import { ed25519FromSeed } from "./keys.ts";

export interface ConnectionCheck {
  name: string;
  ok: boolean;
  message: string;
  warning?: boolean;
}

export interface HetznerConnectionOptions {
  token: string;
  endpoint?: string;
  transport?: Transport;
  /** The locations the provider may use: each is asked which server types it can make now. */
  locations: readonly string[];
  /** The provider's name prefix: resources of another prefix are counted as not this provider's. */
  namePrefix: string;
  bucket?: (HetznerBucketOptions & { create?: boolean }) | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const said = (error: unknown) => (isHcloudError(error) ? `Hetzner answered ${error.hcloud}` : "Hetzner could not be reached");

/**
 * The connection test (next.md section 9, "Hetzner"): the token reads, the token writes (it makes and deletes a
 * labelled SSH key, the cheapest write there is), the locations can make servers now, what the project already
 * holds (a token reaches its whole project, so a project of Hangar's own is the advice), and the snapshot bucket.
 * Messages carry Hetzner's error code, never its text.
 */
export async function testHetznerConnection(options: HetznerConnectionOptions): Promise<ConnectionCheck[]> {
  const checks: ConnectionCheck[] = [];
  const api = hcloudApi(
    hcloudClient({
      token: options.token,
      endpoint: options.endpoint ?? "https://api.hetzner.cloud/v1",
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    }),
  );
  let servers: Awaited<ReturnType<typeof api.servers>>;
  try {
    servers = await api.servers({});
    checks.push({ name: "reads", ok: true, message: "Hetzner accepted the token" });
  } catch (error) {
    checks.push({ name: "reads", ok: false, message: isHcloudError(error, "unauthorized") ? "Hetzner refused the token (unauthorized): make an API token in the project's Security page" : `the token could not read the project (${said(error)})` });
    return checks;
  }

  // A write that costs nothing: an SSH key, labelled, deleted at once.
  try {
    const probe = ed25519FromSeed(randomBytes(32), "hangar-connection-test");
    const key = await api.createSshKey({ name: `${options.namePrefix}-test-${randomBytes(4).toString("hex")}`, public_key: probe.publicKey, labels: { "hangar-managed": "true", "hangar-provider": options.namePrefix, "hangar-role": "test" } });
    await api.deleteSshKey(key.id);
    checks.push({ name: "writes", ok: true, message: "The token may make and delete resources (it made and deleted a test SSH key)" });
  } catch (error) {
    checks.push({ name: "writes", ok: false, message: isHcloudError(error, "token_readonly", "forbidden") ? "the token is read-only: make one with Read & Write permission" : `the token could not make a resource (${said(error)})` });
  }

  try {
    const [types, datacenters] = await Promise.all([api.serverTypes(), api.datacenters()]);
    const names = new Map(types.map((t) => [t.id, t.name]));
    const missing: string[] = [];
    const offering: string[] = [];
    for (const location of options.locations) {
      const available = new Set(datacenters.filter((d) => d.location.name === location).flatMap((d) => d.server_types.available.map((id) => names.get(id)).filter(Boolean)));
      if (available.size) offering.push(`${location} (${available.size} types)`);
      else missing.push(location);
    }
    checks.push(
      offering.length === 0
        ? { name: "locations", ok: false, message: `none of ${options.locations.join(", ")} can make a server now` }
        : missing.length
          ? { name: "locations", ok: true, warning: true, message: `${missing.join(", ")} can make no server now; ${offering.join(", ")} can` }
          : { name: "locations", ok: true, message: `${offering.join(", ")} can make servers now` },
    );
  } catch (error) {
    checks.push({ name: "locations", ok: false, warning: true, message: `the server types could not be read (${said(error)})` });
  }

  try {
    const [volumes, ips] = await Promise.all([api.volumes({}), api.primaryIps()]);
    const foreign = servers.filter((s) => s.labels["hangar-provider"] !== options.namePrefix).length + volumes.filter((v) => v.labels["hangar-provider"] !== options.namePrefix).length;
    checks.push({
      name: "project",
      ok: true,
      warning: true,
      message: `A Hetzner token reaches its whole project, not only Hangar's resources: use a project of Hangar's own. This one holds ${servers.length} servers, ${volumes.length} Volumes and ${ips.length} primary IPs${foreign ? `, ${foreign} of them not this provider's` : ""}. Hetzner's API does not say the project's limits (a new project allows few servers): a create past them is refused, so ask Hetzner to raise them before many environments run`,
    });
  } catch (error) {
    checks.push({ name: "project", ok: false, warning: true, message: `the project's resources could not be counted (${said(error)})` });
  }

  if (options.bucket) {
    const result = options.bucket.create ? await createHetznerBucket(options.bucket) : await checkHetznerBucket(options.bucket);
    checks.push(result.ok ? { name: "snapshot bucket", ok: true, message: options.bucket.create ? "Made the bucket (private, with Hangar's lifecycle rule) and wrote, read and deleted a test object" : "Wrote, read and deleted a test object" } : { name: "snapshot bucket", ok: false, message: `the bucket failed at ${result.step}: ${result.reason}` });
  }
  return checks;
}
