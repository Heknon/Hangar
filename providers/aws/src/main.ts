import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  // Each provider its own prefix (docs/aws.md), so two in one account never reap each other's resources: unset,
  // it is derived from what makes this provider (its region, role and ExternalId).
  config.namePrefix ??= `h${createHash("sha256").update(`${config.region ?? ""}\0${config.roleArn ?? ""}\0${config.externalId ?? ""}`).digest("hex").slice(0, 12)}`;
  return {
    config: Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined)) as unknown as AwsConfigInput,
    positionals,
    serve: serve === undefined ? undefined : { port: serve, host: values.host ?? "127.0.0.1", token: pick(values.token, "HANGAR_AWS_TOKEN") },
  };
}

/** Verbs whose work goes on after they answer (provisioning, stopping, a delete's cleanup). */
const LASTING = new Set(["create", "resume", "pause", "delete"]);
const WORKER = "HANGAR_AWS_WORKER";

/** Where the CLI's workers log: the user's own state directory ($XDG_STATE_HOME/hangar, else ~/.local/state/hangar). */
export function workerLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(base, "hangar", "provider-aws.log");
}

/**
 * Opens the workers' log for appending, safely in a directory others might write to: the directory is made 0700 and
 * must be this user's own real directory, the file is opened without following a symlink (O_NOFOLLOW) and must be
 * a regular file this user owns. A file planted by someone else, or a link to one, is refused, never written.
 */
export function openWorkerLog(path: string): number {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const at = lstatSync(dir);
  if (!at.isDirectory() || (uid !== undefined && at.uid !== uid)) throw new Error(`the worker log's directory ${dir} is not this user's own directory`);
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) {
    closeSync(fd);
    throw new Error(`the worker log ${path} is not a file this user owns`);
  }
  return fd;
}

/**
 * Runs `command` detached with `input` on its stdin and answers the first line it writes: the CLI transport's
 * caller gets the answer at once, and the worker carries on (its log is `logFile`) after this process exits.
 */
export async function detached(command: readonly string[], input: string, env: NodeJS.ProcessEnv, logFile: string): Promise<string> {
  const [bin, ...args] = command;
  const log = openWorkerLog(logFile);
  const child = spawn(bin!, args, { env, detached: true, stdio: ["pipe", "pipe", log] });
  closeSync(log);
  child.stdin!.on("error", () => {});
  child.stdin!.end(input);
  return new Promise((resolve, reject) => {
    let out = "";
    const done = (fn: () => void) => {
      child.stdout!.removeAllListeners("data");
      child.removeAllListeners("exit");
      child.stdout!.destroy();
      child.unref();
      fn();
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const end = out.indexOf("\n");
      if (end >= 0) done(() => resolve(out.slice(0, end)));
    });
    child.on("error", (error) => done(() => reject(error)));
    child.on("exit", (code) => done(() => reject(new Error(`the provider's worker exited ${code} without answering (its log: ${logFile})`))));
  });
}

/** `hangar provider serve aws [options] <verb>`: one verb over the CLI transport, or `--serve <port>` for HTTP. */
export async function main(argv: string[], options: { self?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = options.env ?? process.env;
  const { config, positionals, serve } = configFromArgs(argv, env);
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error("set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (the base credentials the role is assumed with)");
  // The owner tag is a keyed hash: without a key it would be a plain hash of the user id, guessed offline.
  if (!env.HANGAR_AWS_TAG_KEY) throw new Error("set HANGAR_AWS_TAG_KEY (a random secret, at least 16 characters, kept the same for this provider): it keys the owner tags");
  if (env.HANGAR_AWS_TAG_KEY.length < 16) throw new Error("HANGAR_AWS_TAG_KEY is too short: use a random secret of at least 16 characters");
  const verb = positionals[0];
  // A verb whose work lasts (a create's provisioning, an EBS snapshot for a fork) runs in a detached worker: this
  // process answers as soon as the worker has written the definition and answered, and exits; later verbs read
  // the work's progress from the definition's heartbeat.
  if (!serve && options.self && verb && LASTING.has(verb) && !env[WORKER]) {
    const input = process.stdin.isTTY ? "" : await new Response(process.stdin as unknown as ReadableStream).text();
    const line = await detached([...options.self, "provider", "serve", "aws", ...argv], input, { ...env, [WORKER]: "1" }, workerLogPath(env));
    await new Promise<void>((resolve) => process.stdout.write(`${line}\n`, () => resolve()));
    return;
  }
  const sessionToken = env.AWS_SESSION_TOKEN;
  const provider = awsProvider(config, { credentials: () => ({ accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }), tagKey: env.HANGAR_AWS_TAG_KEY });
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
