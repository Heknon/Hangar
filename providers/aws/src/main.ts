import { parseArgs } from "node:util";
import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { awsProvider } from "./index.ts";
import type { AwsConfigInput } from "./config.ts";

const list = (value: string | undefined) => (value ? value.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

/**
 * The provider's options from flags, then HANGAR_AWS_* variables. The base credentials are the standard
 * AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN variables, never a flag (a flag shows in `ps`).
 */
export function configFromArgs(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      region: { type: "string" },
      "role-arn": { type: "string" },
      "external-id": { type: "string" },
      "instance-profile": { type: "string" },
      subnets: { type: "string" },
      "security-groups": { type: "string" },
      capacity: { type: "string" },
      address: { type: "string" },
      "image-id": { type: "string" },
      "name-prefix": { type: "string" },
      "bundle-image": { type: "string" },
      "bundle-dir": { type: "string" },
      "disk-gb": { type: "string" },
      "direct-network": { type: "string" },
      serve: { type: "string" },
      host: { type: "string" },
      token: { type: "string" },
    },
  });
  const pick = (flag: string | undefined, name: string) => flag ?? (env[name] || undefined);
  const diskGb = pick(values["disk-gb"], "HANGAR_AWS_DISK_GB");
  const config = {
    region: pick(values.region, "HANGAR_AWS_REGION") ?? env.AWS_REGION,
    roleArn: pick(values["role-arn"], "HANGAR_AWS_ROLE_ARN"),
    externalId: pick(values["external-id"], "HANGAR_AWS_EXTERNAL_ID"),
    instanceProfile: pick(values["instance-profile"], "HANGAR_AWS_INSTANCE_PROFILE") ?? "hangar-instance",
    subnetIds: list(pick(values.subnets, "HANGAR_AWS_SUBNETS")),
    securityGroupIds: list(pick(values["security-groups"], "HANGAR_AWS_SECURITY_GROUPS")),
    capacity: pick(values.capacity, "HANGAR_AWS_CAPACITY"),
    address: pick(values.address, "HANGAR_AWS_ADDRESS"),
    imageId: pick(values["image-id"], "HANGAR_AWS_IMAGE_ID"),
    namePrefix: pick(values["name-prefix"], "HANGAR_AWS_NAME_PREFIX"),
    bundleImage: pick(values["bundle-image"], "HANGAR_AWS_BUNDLE_IMAGE"),
    bundleDir: pick(values["bundle-dir"], "HANGAR_AWS_BUNDLE_DIR"),
    diskGb: diskGb === undefined ? undefined : Number(diskGb),
    directNetwork: pick(values["direct-network"], "HANGAR_AWS_DIRECT_NETWORK"),
  };
  const serve = values.serve === undefined ? undefined : Number(values.serve);
  return {
    config: Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined)) as unknown as AwsConfigInput,
    positionals,
    serve: serve === undefined ? undefined : { port: serve, host: values.host ?? "127.0.0.1", token: pick(values.token, "HANGAR_AWS_TOKEN") },
  };
}

/** `hangar provider serve aws [options] <verb>`: one verb over the CLI transport, or `--serve <port>` for HTTP. */
export async function main(argv: string[], options: { self?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = options.env ?? process.env;
  const { config, positionals, serve } = configFromArgs(argv, env);
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error("set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (the base credentials the role is assumed with)");
  const sessionToken = env.AWS_SESSION_TOKEN;
  const provider = awsProvider(config, { credentials: () => ({ accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }), ...(env.HANGAR_AWS_TAG_KEY ? { tagKey: env.HANGAR_AWS_TAG_KEY } : {}) });
  if (serve) {
    if (!serve.token) throw new Error("--serve needs --token (or HANGAR_AWS_TOKEN)");
    await serveProvider(provider, serve.port, { token: serve.token }, serve.host);
    createLogger({ service: "hangar-provider-aws" }).info("Listening", { url: `http://${serve.host}:${serve.port}` });
  } else {
    await runCli(provider, positionals);
    // One verb per process: what it started (a create's provisioning, a pause) finishes before the process ends.
    await provider.settled();
  }
}
